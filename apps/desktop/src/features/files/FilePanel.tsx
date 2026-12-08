import { useMemo, useState } from 'react';
import type { FileEntry } from '@jafari-terminal/shared-types';
import {
  ArrowUp,
  CornerLeftUp,
  Download,
  Eye,
  EyeOff,
  File,
  FilePen,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Loader2,
  Monitor,
  Plug,
  RefreshCw,
  Search,
  Server,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';

import { confirmDestructive } from '../../app/confirm';
import type { CtxItem } from '../../app/contextMenu';
import { Button, IconButton } from '../../components/Button';
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowProps,
} from '../../components/DataTable';
import { cn } from '../../shared/lib/utils';
import { Input } from '../../shared/ui/input';
import { describeError } from '../../ipc/errors';
import {
  isHiddenName,
  parentPath,
  useFiles,
  viewOf,
  type PanelState,
  type Side,
} from '../../stores/files';
import { toast } from '../../stores/toasts';
import { useEditor, type EditTarget } from './editor/store';
import { ChmodDialog, NameDialog } from './FileDialogs';
import { SearchDialog } from './SearchDialog';
import { formatMode, formatSize, formatTime } from './format';

const DRAG_TYPE = 'application/x-jafari-terminal-files';

/** Id of the `..` row: never a real path on either side. */
const UP = '\u0000..';
const UP_ENTRY: FileEntry = {
  name: '..',
  path: UP,
  kind: 'dir',
  size: 0,
  modified: null,
  permissions: null,
  linkTarget: null,
};
const isUp = (e: FileEntry) => e.path === UP;
const pathOf = (e: FileEntry) => e.path;
/** `..` on top, then folders, then files — in either sort direction. */
const rank = (e: FileEntry) => (isUp(e) ? 0 : e.kind === 'dir' ? 1 : 2);
const nameOf = (e: FileEntry) => e.name;
const BY_NAME = { column: 'name', direction: 'asc' } as const;
/** Largest file the editor opens (the core refuses bigger ones too). */
const MAX_EDIT = 5 * 1024 * 1024;

/** What a command acts on: the selection, else the cursor row (never `..`). */
function targetOf(p: PanelState): string[] {
  const paths = p.selected.length ? p.selected : p.cursor ? [p.cursor] : [];
  return paths.filter((x) => x !== UP);
}

function EntryIcon({ entry }: { entry: FileEntry }) {
  if (isUp(entry)) return <CornerLeftUp size={16} className="shrink-0 text-muted-foreground" />;
  if (entry.kind === 'dir')
    return <Folder size={16} className="shrink-0 fill-primary/15 text-primary" />;
  if (entry.kind === 'symlink') return <Link2 size={16} className="shrink-0 text-warning" />;
  return <File size={16} className="shrink-0 text-muted-foreground" />;
}

const COLUMNS: DataTableColumn<FileEntry>[] = [
  {
    id: 'name',
    header: 'Имя',
    width: 200,
    minWidth: 100,
    grow: true,
    selectable: true,
    sortValue: nameOf,
    cellTitle: (e) =>
      isUp(e) ? 'На уровень вверх' : e.linkTarget ? `${e.name} → ${e.linkTarget}` : e.name,
    cell: (e) => (
      <span className="flex min-w-0 items-center gap-2">
        <EntryIcon entry={e} />
        <span className="truncate">
          {e.name}
          {e.linkTarget && <span className="text-muted-foreground/70"> → {e.linkTarget}</span>}
        </span>
      </span>
    ),
  },
  {
    id: 'size',
    header: 'Размер',
    width: 84,
    align: 'end',
    descFirst: true,
    className: 'text-xs text-muted-foreground tabular-nums',
    sortValue: (e) => (e.kind === 'file' ? e.size : null),
    cell: (e) => (e.kind === 'file' ? formatSize(e.size) : ''),
  },
  {
    id: 'modified',
    header: 'Изменён',
    width: 128,
    descFirst: true,
    className: 'text-xs text-muted-foreground tabular-nums',
    sortValue: (e) => e.modified,
    cell: (e) => formatTime(e.modified),
  },
  {
    id: 'perms',
    header: 'Права',
    width: 84,
    optional: true,
    className: 'font-mono text-xs text-muted-foreground/70',
    sortValue: (e) => e.permissions,
    cell: (e) => formatMode(e.permissions),
  },
];

/** One side of an SFTP tab's two-panel manager. */
export function FilePanel({
  tabId,
  side,
  title,
  disabled,
  placeholder,
  compact = false,
  headerExtra,
  onEdit,
  // ── s7a: links ──
  extraMenu,
  // ── end s7a ──
}: {
  /** The SFTP tab whose browser this panel shows. */
  tabId: string;
  side: Side;
  title: string;
  disabled?: boolean;
  /** What a disabled panel shows instead of files (why, and what to do). */
  placeholder?: React.ReactNode;
  /**
   * The narrow panel beside a terminal: fewer buttons in the path bar (the
   * context menu and the keys still have every command).
   */
  compact?: boolean;
  /** Extra buttons at the end of the path bar. */
  headerExtra?: React.ReactNode;
  /** Where a file opens for editing; the modal editor when absent. */
  onEdit?: (target: EditTarget) => void;
  // ── s7a: links ──
  /** More commands (links to the server's sections) for a row or the folder. */
  extraMenu?: (target: { entry: FileEntry | null; dir: string }) => CtxItem[];
  // ── end s7a ──
}) {
  const panel = useFiles((s) => viewOf(s, tabId)[side]);
  const hasBrowser = useFiles((s) => !!viewOf(s, tabId).browser);
  const files = useFiles.getState();
  const now = () => viewOf(useFiles.getState(), tabId)[side];
  const other: Side = side === 'local' ? 'remote' : 'local';
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'mkdir' | 'rename' | 'chmod' | 'search' | null>(null);
  const showHidden = useFiles((s) => s.showHidden);
  const browserId = useFiles((s) => viewOf(s, tabId).browser?.id ?? null);
  const [dropping, setDropping] = useState(false);

  const target = targetOf(panel);
  const current = panel.entries.find((e) => e.path === (panel.cursor ?? target[0]));
  const canCopy = !disabled && hasBrowser && target.length > 0;

  /** Selection and cursor straight into the store (the table keeps the order). */
  const setPanel = (patch: Partial<PanelState>) => files.setPanel(tabId, side, patch);

  const goUp = async () => {
    const from = now().path;
    const to = parentPath(side, from);
    if (!from || to === from) return;
    await files.navigate(tabId, side, to);
    // Land on the folder we came from, as file managers do.
    if (now().entries.some((e) => e.path === from)) setPanel({ cursor: from });
  };

  /** Opens a file of this side in the text editor. */
  const edit = (e: FileEntry) => {
    if (e.kind !== 'file' && e.kind !== 'symlink') return;
    if (side === 'remote' && !browserId) return;
    const target: EditTarget = {
      side,
      browserId: side === 'remote' ? browserId : null,
      path: e.path,
      name: e.name,
      where: title,
    };
    if (onEdit) onEdit(target);
    else useEditor.getState().open(target);
  };

  const openPath = (path: string | null) => {
    if (path === UP) return void goUp();
    const e = now().entries.find((x) => x.path === path);
    if (e?.kind === 'dir') void files.navigate(tabId, side, e.path);
    // A file small enough for the editor opens in it (Enter, double click).
    else if (e?.kind === 'file' && e.size <= MAX_EDIT) edit(e);
  };

  /** Shows a search match: its folder, with the cursor on it. */
  const reveal = async (e: FileEntry) => {
    setDialog(null);
    await files.navigate(tabId, side, parentPath(side, e.path));
    if (now().entries.some((x) => x.path === e.path))
      setPanel({ cursor: e.path, selected: [e.path] });
  };

  // `..` heads a listing that has a parent; an empty folder shows its hint instead.
  const hasParent = !!panel.path && parentPath(side, panel.path) !== panel.path;
  const hidden = !!disabled || !!panel.error;
  const shown = useMemo(
    () => (showHidden ? panel.entries : panel.entries.filter((e) => !isHiddenName(e.name))),
    [panel.entries, showHidden],
  );
  const rows = useMemo(() => {
    if (hidden) return [];
    return panel.entries.length > 0 && hasParent ? [UP_ENTRY, ...shown] : shown;
  }, [hidden, panel.entries.length, shown, hasParent]);

  const removeEntries = async (paths: string[]) => {
    if (paths.length === 0) return;
    const first = now().entries.find((x) => x.path === paths[0]);
    const what =
      paths.length > 1
        ? 'Папки удаляются со всем содержимым, символьные ссылки — без цели.'
        : first?.kind === 'dir'
          ? 'Папка удаляется вместе со всем содержимым.'
          : first?.kind === 'symlink'
            ? 'Удаляется только ссылка, не её цель.'
            : '';
    const ok = await confirmDestructive({
      title:
        paths.length > 1
          ? `Удалить объекты (${paths.length})?`
          : `Удалить «${first?.name ?? paths[0]}»?`,
      message: [
        paths.length === 1 ? paths[0] : '',
        what,
        side === 'remote' ? 'Действие на сервере необратимо.' : 'Файлы удаляются без корзины.',
      ]
        .filter(Boolean)
        .join('\n'),
      action: 'Удалить',
    }).catch((e: unknown) => {
      toast.error(describeError(e));
      return false;
    });
    if (ok) await files.remove(tabId, side, paths);
  };

  /** The menu for the selection (or the row under the cursor), built when it opens. */
  const selectionMenu = (): CtxItem[] => {
    const p = now();
    const paths = targetOf(p);
    const one = paths.length === 1 ? p.entries.find((x) => x.path === paths[0]) : undefined;
    const browser = !!viewOf(useFiles.getState(), tabId).browser;
    // Rename and chmod act on the cursor row.
    const onOne = (d: 'rename' | 'chmod') => () => {
      if (one) files.setCursor(tabId, side, one.path);
      setDialog(d);
    };
    return [
      one?.kind === 'dir' && {
        label: 'Открыть',
        action: () => files.navigate(tabId, side, one.path),
      },
      browser &&
        paths.length > 0 && {
          label: side === 'local' ? 'Загрузить на сервер' : 'Скачать на компьютер',
          action: () => files.copy(tabId, side, paths),
        },
      one &&
        (one.kind === 'file' || one.kind === 'symlink') && {
          label: 'Редактировать… (F4)',
          action: () => edit(one),
        },
      'separator',
      one && { label: 'Переименовать…', action: onOne('rename') },
      { label: 'Новая папка…', action: () => setDialog('mkdir') },
      one?.permissions != null && { label: 'Права…', action: onOne('chmod') },
      // ── s7a: links ──
      ...(extraMenu
        ? ['separator' as const, ...extraMenu({ entry: one ?? null, dir: p.path })]
        : []),
      // ── end s7a ──
      'separator',
      paths.length > 0 && { label: 'Удалить', action: () => removeEntries(paths) },
    ];
  };

  /** The menu for the folder itself (a click on empty space). */
  const folderMenu = (): CtxItem[] => [
    { label: 'Новая папка…', action: () => setDialog('mkdir') },
    { label: 'Обновить', action: () => files.refresh(tabId, side) },
    'separator',
    { label: 'Найти файлы… (Alt+F7)', action: () => setDialog('search') },
    {
      label: useFiles.getState().showHidden ? 'Не показывать скрытые' : 'Показывать скрытые',
      action: () => files.setShowHidden(!useFiles.getState().showHidden),
    },
    // ── s7a: links ──
    ...(extraMenu ? ['separator' as const, ...extraMenu({ entry: null, dir: now().path })] : []),
    // ── end s7a ──
  ];

  /**
   * Norton keys on top of the table's own (arrows, Shift ranges, Ctrl+A,
   * Enter, Delete, Shift+F10): F5 copy to the other side, F7 new folder,
   * F2 rename, F8 delete, Backspace up a level; F4 edits the file, Alt+F7
   * searches, Ctrl+H shows or hides dot files.
   */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'F7') {
      e.preventDefault();
      setDialog('search');
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      files.setShowHidden(!useFiles.getState().showHidden);
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const paths = targetOf(now());
    const keys: Record<string, () => void> = {
      Backspace: () => void goUp(),
      F4: () => current && edit(current),
      F5: () => canCopy && void files.copy(tabId, side, paths),
      F7: () => setDialog('mkdir'),
      F2: () => current && setDialog('rename'),
      F8: () => void removeEntries(paths),
    };
    const f = keys[e.key];
    if (f) {
      e.preventDefault();
      f();
    }
  };

  const rowProps = (e: FileEntry): DataTableRowProps =>
    isUp(e)
      ? {}
      : {
          'data-path': e.path,
          draggable: true,
          onDragStart: (ev) => {
            const sel = now().selected;
            const paths = sel.includes(e.path) ? sel : [e.path];
            ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ from: side, tabId, paths }));
            ev.dataTransfer.effectAllowed = 'copy';
          },
        };

  return (
    <section
      aria-label={title}
      data-panel={side}
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card',
        dropping && 'ring-2 ring-primary ring-inset',
      )}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG_TYPE)) {
          e.preventDefault();
          setDropping(true);
        }
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        setDropping(false);
        const raw = e.dataTransfer.getData(DRAG_TYPE);
        if (!raw) return;
        e.preventDefault();
        const drag = JSON.parse(raw) as { from: Side; tabId?: string; paths: string[] };
        // Rows dragged from another SFTP tab belong to another server.
        if (drag.from !== side && (drag.tabId ?? tabId) === tabId)
          void files.copy(tabId, drag.from, drag.paths);
      }}
    >
      {/* The path bar: one row, aligned with the other panel's. */}
      <header className="flex h-(--bar-height) shrink-0 items-center gap-1 border-b border-border px-2">
        <span
          className="flex size-(--control-sm) shrink-0 items-center justify-center text-primary"
          title={title}
          aria-hidden
        >
          {side === 'local' ? <Monitor size={16} /> : <Server size={16} />}
        </span>
        <IconButton
          label="Вверх (Backspace)"
          icon={<ArrowUp size={16} />}
          disabled={disabled}
          onClick={() => void goUp()}
        />
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (pathDraft !== null) void files.navigate(tabId, side, pathDraft.trim());
            setPathDraft(null);
          }}
        >
          <Input
            size="sm"
            aria-label={`Путь: ${title}`}
            disabled={disabled}
            value={pathDraft ?? panel.path}
            onChange={(e) => setPathDraft(e.target.value)}
            onBlur={() => setPathDraft(null)}
            className="rounded-lg font-mono text-xs"
          />
        </form>
        <IconButton
          label="Обновить"
          icon={<RefreshCw size={16} />}
          disabled={disabled}
          onClick={() => void files.refresh(tabId, side)}
        />
        <IconButton
          label={showHidden ? 'Скрыть скрытые файлы (Ctrl+H)' : 'Показать скрытые файлы (Ctrl+H)'}
          icon={showHidden ? <Eye size={16} /> : <EyeOff size={16} />}
          aria-pressed={showHidden}
          disabled={disabled}
          onClick={() => files.setShowHidden(!showHidden)}
        />
        <IconButton
          label="Найти файлы (Alt+F7)"
          icon={<Search size={16} />}
          disabled={disabled || !panel.path}
          onClick={() => setDialog('search')}
        />
        {!compact && (
          <>
            <span className="mx-1 h-4 w-px bg-border" aria-hidden />
            <IconButton
              label="Редактировать (F4)"
              icon={<FileText size={16} />}
              disabled={disabled || !current || current.kind === 'dir' || current.kind === 'other'}
              onClick={() => current && edit(current)}
            />
            <IconButton
              label="Новая папка (F7)"
              icon={<FolderPlus size={16} />}
              disabled={disabled}
              onClick={() => setDialog('mkdir')}
            />
            <IconButton
              label="Переименовать (F2)"
              icon={<FilePen size={16} />}
              disabled={disabled || !current}
              onClick={() => setDialog('rename')}
            />
            <IconButton
              label="Права"
              icon={<Shield size={16} />}
              disabled={disabled || !current || current.permissions == null}
              onClick={() => setDialog('chmod')}
            />
            <IconButton
              label="Удалить (Del)"
              icon={<Trash2 size={16} />}
              disabled={disabled || target.length === 0}
              className="hover:bg-destructive/10 hover:text-destructive"
              onClick={() => void removeEntries(target)}
            />
          </>
        )}
        {headerExtra}
        <Button
          size="sm"
          variant="primary"
          className={compact ? 'ml-1 px-2' : 'ml-1'}
          disabled={!canCopy}
          title={side === 'local' ? 'Загрузить на сервер (F5)' : 'Скачать на компьютер (F5)'}
          icon={side === 'local' ? <Upload size={16} /> : <Download size={16} />}
          onClick={() => void files.copy(tabId, side, target)}
        >
          {compact ? null : side === 'local' ? 'Загрузить' : 'Скачать'}
        </Button>
      </header>
      <DataTable
        label={`Файлы: ${title}`}
        tableId={`files-${side}`}
        className="flex-1"
        rows={rows}
        columns={COLUMNS}
        getRowId={pathOf}
        defaultSort={BY_NAME}
        sortGroup={rank}
        typeahead={nameOf}
        selected={panel.selected}
        focused={panel.cursor}
        onSelectionChange={(selected, cursor) =>
          setPanel({ selected: selected.filter((x) => x !== UP), cursor })
        }
        onActivate={(rs) => openPath(rs.length === 1 ? rs[0]!.path : now().cursor)}
        onDelete={(rs) => void removeEntries(rs.map(pathOf).filter((x) => x !== UP))}
        onKeyDown={onKeyDown}
        contextMenu={
          disabled
            ? undefined
            : (rs) => (rs.length === 0 || rs.every(isUp) ? folderMenu() : selectionMenu())
        }
        rowProps={rowProps}
        empty={
          disabled ? (
            (placeholder ?? (
              <PanelHint
                icon={<Plug size={20} />}
                title="Сервер не открыт"
                text="SFTP откроется поверх SSH-сессии этой вкладки — без повторного входа."
              />
            ))
          ) : panel.error ? (
            <div
              role="alert"
              className="m-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive"
            >
              {panel.error}
            </div>
          ) : panel.loading ? (
            <PanelHint icon={<Loader2 size={20} className="animate-spin" />} title="Загрузка…" />
          ) : (
            <PanelHint
              icon={<FolderOpen size={20} />}
              title="Папка пуста"
              text={`Перетащите сюда файлы из соседней панели или создайте папку (F7).${hasParent ? ' Backspace — на уровень вверх.' : ''}`}
            />
          )
        }
      />
      <footer className="flex h-(--control-sm) shrink-0 items-center truncate border-t border-border px-3 text-xs text-muted-foreground">
        {shown.length} объектов
        {shown.length < panel.entries.length
          ? ` (+${panel.entries.length - shown.length} скрытых)`
          : ''}
        {panel.selected.length > 1 ? ` · выбрано ${panel.selected.length}` : ''} ·{' '}
        {other === 'remote' ? 'F5 — на сервер' : 'F5 — на компьютер'}
      </footer>

      <NameDialog
        open={dialog === 'mkdir'}
        title="Новая папка"
        submit="Создать"
        onClose={() => setDialog(null)}
        onSubmit={(n) => {
          setDialog(null);
          void files.mkdir(tabId, side, n);
        }}
      />
      <NameDialog
        open={dialog === 'rename' && !!current}
        title="Переименовать"
        initial={current?.name}
        submit="Переименовать"
        onClose={() => setDialog(null)}
        onSubmit={(n) => {
          setDialog(null);
          if (current) void files.rename(tabId, side, current.path, n);
        }}
      />
      <ChmodDialog
        open={dialog === 'chmod' && !!current}
        name={current?.name ?? ''}
        mode={current?.permissions ?? 0o644}
        isDir={current?.kind === 'dir'}
        onClose={() => setDialog(null)}
        onSubmit={(m, scope) => {
          setDialog(null);
          if (current) void files.chmod(tabId, side, current.path, m, scope);
        }}
      />
      <SearchDialog
        open={dialog === 'search'}
        side={side}
        browserId={browserId}
        root={panel.path}
        onClose={() => setDialog(null)}
        onReveal={(e) => void reveal(e)}
        onEdit={(e) => {
          setDialog(null);
          edit(e);
        }}
      />
    </section>
  );
}

/** A centred icon, title, hint and action inside an empty panel. */
export function PanelHint({
  icon,
  title,
  text,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  text?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex h-full min-h-48 flex-col items-center justify-center gap-3 p-4 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </span>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold">{title}</p>
        {text && <p className="max-w-xs text-xs text-muted-foreground">{text}</p>}
      </div>
      {action}
    </div>
  );
}
