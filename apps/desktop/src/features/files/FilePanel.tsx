import { useMemo, useState } from 'react';
import type { CopyReport, FileEntry } from '@jafari-terminal/shared-types';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Copy,
  CornerLeftUp,
  Download,
  Eye,
  EyeOff,
  File,
  FilePen,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Link2,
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
import { api } from '../../ipc/api';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { Input } from '../../shared/ui/input';
import { Panel } from '../../shared/ui/panel';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../shared/ui/toolbar';
import { describeError, toIpcError } from '../../ipc/errors';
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
import { CopyMoveDialog, summarize, type PlaceMode } from './CopyMoveDialog';
import { ChmodDialog, NameDialog } from './FileDialogs';
import { emptyHistory, stepBack, stepForward, visit, type PathHistory } from './history';
import { SearchDialog } from './SearchDialog';
import { formatMode, formatSize, formatTime } from './format';
import { PANEL_HEAD_FIT } from './panelHead';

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

/** A value the listing did not report: «—», but nothing on the `..` row. */
const orDash = (e: FileEntry, text: string) => (isUp(e) ? '' : text || '—');

/**
 * Name grows (up to 420 px) and stays pinned; size and date sit right at
 * their natural width (numbers never grow); the mode keeps its width. The owner is not shown: neither side's
 * listing reports it (FileEntry has no owner).
 */
const COLUMNS: DataTableColumn<FileEntry>[] = [
  {
    id: 'name',
    header: 'Имя',
    width: 220,
    minWidth: 120,
    maxWidth: 420,
    grow: true,
    pinned: true,
    selectable: true,
    sortValue: nameOf,
    cellTitle: (e) =>
      isUp(e) ? 'На уровень вверх' : e.linkTarget ? `${e.name} → ${e.linkTarget}` : e.name,
    cell: (e) => (
      <span className="flex min-w-0 items-center gap-2">
        <EntryIcon entry={e} />
        <span className="truncate">
          {e.name}
          {e.linkTarget && <span className="text-muted-foreground"> → {e.linkTarget}</span>}
        </span>
      </span>
    ),
  },
  {
    id: 'size',
    header: 'Размер',
    width: 88,
    align: 'end',
    descFirst: true,
    className: 'text-caption text-muted-foreground tabular-nums',
    sortValue: (e) => (e.kind === 'file' ? e.size : null),
    cell: (e) => (e.kind === 'file' ? formatSize(e.size) : ''),
  },
  {
    id: 'modified',
    header: 'Изменён',
    width: 136,
    align: 'end',
    descFirst: true,
    className: 'text-caption text-muted-foreground tabular-nums',
    sortValue: (e) => e.modified,
    cell: (e) => orDash(e, formatTime(e.modified)),
  },
  {
    id: 'perms',
    header: 'Права',
    width: 96,
    optional: true,
    className: 'font-mono text-caption text-muted-foreground',
    sortValue: (e) => e.permissions,
    cell: (e) => orDash(e, formatMode(e.permissions)),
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
  loading = false,
  footerExtra,
  headerExtra,
  extraActions,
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
   * The narrow panel beside a terminal: one row (no title row — its pane
   * header names it); the commands fold into «…» sooner.
   */
  compact?: boolean;
  /**
   * The panel's listing is on its way though the panel is not usable yet (the
   * SFTP channel is opening): the table shows its structural skeleton.
   */
  loading?: boolean;
  /** More in the panel's status line, after the counts (where downloads go…). */
  footerExtra?: React.ReactNode;
  /** Extra controls (menus) at the end of the path bar. */
  headerExtra?: React.ReactNode;
  /** More commands for the panel's action row (folded into «…» when narrow). */
  extraActions?: readonly ToolbarAction[];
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
  const [dialog, setDialog] = useState<'mkdir' | 'mkfile' | 'rename' | 'chmod' | 'search' | null>(
    null,
  );
  const showHidden = useFiles((s) => s.showHidden);
  const browserId = useFiles((s) => viewOf(s, tabId).browser?.id ?? null);
  const [dropping, setDropping] = useState(false);
  // «Копировать в…» / «Переместить в…»: what was selected when it opened.
  const [place, setPlace] = useState<{ mode: PlaceMode; items: FileEntry[] } | null>(null);

  const target = targetOf(panel);
  const current = panel.entries.find((e) => e.path === (panel.cursor ?? target[0]));
  const canCopy = !disabled && hasBrowser && target.length > 0;

  /** Selection and cursor straight into the store (the table keeps the order). */
  const setPanel = (patch: Partial<PanelState>) => files.setPanel(tabId, side, patch);

  // Back/forward: every folder the panel shows is a visit (`history.ts`). A step
  // waits in `pending` until the panel gets there: the path changes only when
  // the listing arrives, and that arrival must not count as a new visit.
  const [history, setHistory] = useState(() => emptyHistory(panel.path));
  const [pending, setPending] = useState<PathHistory | null>(null);
  if (panel.path && history.at !== panel.path) {
    if (pending?.at === panel.path) {
      setHistory(pending);
      setPending(null);
    } else setHistory(visit(history, panel.path));
  }
  const step = async (dir: 'back' | 'forward') => {
    const next = dir === 'back' ? stepBack(history) : stepForward(history);
    if (next === history) return;
    setPending(next);
    await files.navigate(tabId, side, next.at);
    // The folder did not open (gone, no access): the history stays where it was.
    if (now().path !== next.at) setPending(null);
  };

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

  // `..` heads a listing that has a parent; an empty folder (or one whose every
  // entry is hidden by the dot-file filter) shows its hint instead.
  const hasParent = !!panel.path && parentPath(side, panel.path) !== panel.path;
  const hidden = !!disabled || !!panel.error;
  const shown = useMemo(
    () => (showHidden ? panel.entries : panel.entries.filter((e) => !isHiddenName(e.name))),
    [panel.entries, showHidden],
  );
  const rows = useMemo(() => {
    if (hidden) return [];
    return shown.length > 0 && hasParent ? [UP_ENTRY, ...shown] : shown;
  }, [hidden, shown, hasParent]);
  /** Not empty: every entry is a dot file and those are not shown. */
  const onlyHidden = !hidden && shown.length === 0 && panel.entries.length > 0;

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

  /**
   * Creates an empty file in the panel's folder. The core creates it only if
   * the name is free (exclusively, no check-then-write race): a file that
   * appeared meanwhile is never overwritten.
   */
  const createFile = async (name: string) => {
    const dir = now().path;
    const browser = viewOf(useFiles.getState(), tabId).browser?.id ?? null;
    if (!dir || (side === 'remote' && !browser)) return;
    try {
      const made = await api.filesCreateFile(side, side === 'remote' ? browser : null, dir, name);
      await files.refresh(tabId, side);
      if (now().entries.some((x) => x.path === made)) setPanel({ cursor: made, selected: [made] });
    } catch (e) {
      if (toIpcError(e).code === 'sftp.exists') {
        toast.error(t('ui3.terminal.files.exists', { name }));
        await files.refresh(tabId, side);
      } else toast.error(describeError(e));
    }
  };

  /** Opens «Копировать в…» / «Переместить в…» for the given paths. */
  const openPlace = (mode: PlaceMode, paths: string[]) => {
    const items = paths
      .map((x) => now().entries.find((e) => e.path === x))
      .filter((e): e is FileEntry => !!e);
    if (items.length > 0) setPlace({ mode, items });
  };

  /** After a copy or move: the panel shows the result, a toast sums it up. */
  const placed = async (mode: PlaceMode, report: CopyReport | null, destDir: string) => {
    setPlace(null);
    await files.refresh(tabId, side);
    if (!report) {
      toast.info(t('ui3.terminal.place.stopped'));
      return;
    }
    if (now().path === destDir) {
      const shown = report.placed.filter((x) => now().entries.some((e) => e.path === x));
      if (shown.length > 0) setPanel({ selected: shown, cursor: shown[0]! });
    }
    if (report.failedCount > 0)
      toast.error(
        [
          summarize(mode, report),
          t('ui3.terminal.place.failed', { n: report.failedCount }),
          ...report.failed.slice(0, 3),
        ].join('\n'),
      );
    else toast.success(summarize(mode, report));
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
      paths.length > 0 && {
        label: t('ui3.terminal.place.copyTo'),
        action: () => openPlace('copy', paths),
      },
      paths.length > 0 && {
        label: t('ui3.terminal.place.moveTo'),
        action: () => openPlace('move', paths),
      },
      one && { label: 'Переименовать…', action: onOne('rename') },
      { label: 'Новая папка…', action: () => setDialog('mkdir') },
      { label: t('ui3.terminal.files.newFileMenu'), action: () => setDialog('mkfile') },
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
    { label: t('ui3.terminal.files.newFileMenu'), action: () => setDialog('mkfile') },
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
   * searches, Ctrl+H shows or hides dot files, Alt+←/→ go back and forward.
   * Shift+F5 / Shift+F6 copy or move within this side (as in Far Manager).
   */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'F7') {
      e.preventDefault();
      setDialog('search');
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      void step(e.key === 'ArrowLeft' ? 'back' : 'forward');
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      files.setShowHidden(!useFiles.getState().showHidden);
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const paths = targetOf(now());
    if (e.shiftKey && (e.key === 'F5' || e.key === 'F6')) {
      e.preventDefault();
      if (paths.length > 0) openPlace(e.key === 'F5' ? 'copy' : 'move', paths);
      return;
    }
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

  const editable = !!current && (current.kind === 'file' || current.kind === 'symlink');
  const actions: ToolbarAction[] = [
    {
      id: 'transfer',
      label: side === 'local' ? 'Загрузить' : 'Скачать',
      icon: side === 'local' ? <Upload size={16} /> : <Download size={16} />,
      shortcut: 'F5',
      variant: 'primary',
      pinned: true,
      iconOnly: compact,
      disabled: !canCopy,
      onSelect: () => void files.copy(tabId, side, target),
    },
    {
      id: 'search',
      label: 'Найти файлы',
      icon: <Search size={16} />,
      shortcut: 'Alt+F7',
      iconOnly: true,
      separatorBefore: true,
      disabled: disabled || !panel.path,
      onSelect: () => setDialog('search'),
    },
    {
      id: 'hidden',
      label: 'Показывать скрытые файлы',
      icon: <Eye size={16} />,
      shortcut: 'Ctrl+H',
      iconOnly: true,
      pressed: showHidden,
      disabled,
      onSelect: () => files.setShowHidden(!showHidden),
    },
    {
      id: 'mkfile',
      label: t('ui3.terminal.files.newFile'),
      icon: <FilePlus size={16} />,
      iconOnly: true,
      separatorBefore: true,
      disabled: disabled || !panel.path,
      onSelect: () => setDialog('mkfile'),
    },
    {
      id: 'mkdir',
      label: 'Новая папка',
      icon: <FolderPlus size={16} />,
      shortcut: 'F7',
      iconOnly: true,
      disabled: disabled || !panel.path,
      onSelect: () => setDialog('mkdir'),
    },
    {
      id: 'edit',
      label: 'Редактировать',
      icon: <FileText size={16} />,
      shortcut: 'F4',
      iconOnly: true,
      disabled: disabled || !editable,
      onSelect: () => current && edit(current),
    },
    {
      id: 'rename',
      label: 'Переименовать',
      icon: <FilePen size={16} />,
      shortcut: 'F2',
      iconOnly: true,
      disabled: disabled || !current || isUp(current),
      onSelect: () => setDialog('rename'),
    },
    {
      id: 'copyTo',
      label: t('ui3.terminal.place.copyTo'),
      icon: <Copy size={16} />,
      shortcut: 'Shift+F5',
      iconOnly: true,
      disabled: disabled || target.length === 0,
      onSelect: () => openPlace('copy', target),
    },
    {
      id: 'moveTo',
      label: t('ui3.terminal.place.moveTo'),
      icon: <FolderInput size={16} />,
      shortcut: 'Shift+F6',
      iconOnly: true,
      disabled: disabled || target.length === 0,
      onSelect: () => openPlace('move', target),
    },
    {
      id: 'chmod',
      label: 'Права',
      icon: <Shield size={16} />,
      iconOnly: true,
      disabled: disabled || !current || current.permissions == null,
      onSelect: () => setDialog('chmod'),
    },
    ...(extraActions ?? []),
    {
      id: 'delete',
      label: 'Удалить',
      icon: <Trash2 size={16} />,
      shortcut: 'Del',
      iconOnly: true,
      separatorBefore: true,
      disabled: disabled || target.length === 0,
      onSelect: () => void removeEntries(target),
    },
  ];

  // What drops onto the panel: rows dragged from the other side of this tab.
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes(DRAG_TYPE)) {
        e.preventDefault();
        setDropping(true);
      }
    },
    onDragLeave: () => setDropping(false),
    onDrop: (e: React.DragEvent) => {
      setDropping(false);
      const raw = e.dataTransfer.getData(DRAG_TYPE);
      if (!raw) return;
      e.preventDefault();
      const drag = JSON.parse(raw) as { from: Side; tabId?: string; paths: string[] };
      // Rows dragged from another SFTP tab belong to another server.
      if (drag.from !== side && (drag.tabId ?? tabId) === tabId)
        void files.copy(tabId, drag.from, drag.paths);
    },
  };

  // Where the panel is: back, forward, up, the path, refresh (+ the host's menus).
  // The narrow panel beside a terminal has only this row: its commands fold
  // into «…» at its end.
  const navBar = (
    <Toolbar label={t('ui3.terminal.files.nav', { title })} bordered={compact} className="gap-1">
      <IconButton
        label={t('ui3.terminal.files.back')}
        shortcut="Alt+←"
        icon={<ArrowLeft size={16} />}
        disabled={disabled || history.back.length === 0}
        onClick={() => void step('back')}
      />
      <IconButton
        label={t('ui3.terminal.files.forward')}
        shortcut="Alt+→"
        icon={<ArrowRight size={16} />}
        disabled={disabled || history.forward.length === 0}
        onClick={() => void step('forward')}
      />
      <IconButton
        label={t('ui3.terminal.files.up')}
        shortcut="Backspace"
        icon={<ArrowUp size={16} />}
        disabled={disabled || !hasParent}
        onClick={() => void goUp()}
      />
      <form
        className={cn('min-w-0 flex-1', compact && 'min-w-24')}
        onSubmit={(e) => {
          e.preventDefault();
          if (pathDraft !== null) void files.navigate(tabId, side, pathDraft.trim());
          setPathDraft(null);
        }}
      >
        <Input
          aria-label={`Путь: ${title}`}
          title={panel.path}
          disabled={disabled}
          value={pathDraft ?? panel.path}
          onChange={(e) => setPathDraft(e.target.value)}
          onBlur={() => setPathDraft(null)}
          className="font-mono text-caption"
        />
      </form>
      <IconButton
        label={t('ui3.terminal.files.refresh')}
        icon={<RefreshCw size={16} />}
        disabled={disabled}
        onClick={() => void files.refresh(tabId, side)}
      />
      {headerExtra}
      {compact && <ToolbarActions align="end" actions={actions} className="max-w-[50%]" />}
    </Toolbar>
  );

  const table = (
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
      // First load (or the channel opening): the table's own skeleton under its
      // header; a refresh keeps the rows and runs a thin bar along the header.
      loading={loading || (!disabled && !panel.error && panel.loading)}
      empty={
        disabled ? (
          (placeholder ?? (
            <EmptyState
              icon={<Plug />}
              title="Сервер не открыт"
              description="SFTP откроется поверх SSH-сессии этой вкладки — без повторного входа."
            />
          ))
        ) : panel.error ? (
          <ErrorState
            title={t('ui3.terminal.files.listFailed')}
            message={panel.error}
            onRetry={() => void files.refresh(tabId, side)}
          />
        ) : onlyHidden ? (
          <EmptyState
            icon={<EyeOff />}
            title={t('ui4.files.onlyHidden')}
            description={t('ui4.files.onlyHiddenHint', { n: panel.entries.length })}
            action={
              <Button icon={<Eye size={16} />} onClick={() => files.setShowHidden(true)}>
                {t('ui4.files.showHidden')}
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={<FolderOpen />}
            title="Папка пуста"
            description={`Перетащите сюда файлы из соседней панели или создайте папку (F7).${hasParent ? ' Backspace — на уровень вверх.' : ''}`}
          />
        )
      }
    />
  );

  const counts = (
    <span
      className={cn(
        'min-w-0 truncate tabular-nums',
        footerExtra !== undefined && 'shrink-0 max-w-1/2',
      )}
    >
      {shown.length} объектов
      {shown.length < panel.entries.length
        ? ` (+${panel.entries.length - shown.length} скрытых)`
        : ''}
      {panel.selected.length > 1 ? ` · выбрано ${panel.selected.length}` : ''} ·{' '}
      {other === 'remote' ? 'F5 — на сервер' : 'F5 — на компьютер'}
    </span>
  );

  const dialogs = (
    <>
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
        open={dialog === 'mkfile'}
        title={t('ui3.terminal.files.newFile')}
        submit="Создать"
        onClose={() => setDialog(null)}
        onSubmit={(n) => {
          setDialog(null);
          void createFile(n);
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
      <CopyMoveDialog
        open={!!place}
        mode={place?.mode ?? 'copy'}
        side={side}
        browserId={browserId}
        where={title}
        dir={panel.path}
        sources={place?.items ?? []}
        siblings={panel.entries.map(nameOf)}
        onClose={() => setPlace(null)}
        onDone={({ mode, report, destDir }) => void placed(mode, report, destDir)}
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
    </>
  );

  // The narrow panel beside a terminal sits in the hybrid pane's own card: no
  // card of its own, one row (the pane header names it).
  if (compact)
    return (
      <section
        aria-label={title}
        data-panel={side}
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
          dropping && 'ring-2 ring-primary ring-inset',
        )}
        {...dropProps}
      >
        {navBar}
        {table}
        {/* The status line of a `Panel` footer: the same height and type. */}
        <footer className="flex h-(--h-md) shrink-0 items-center gap-3 border-t border-border px-3 text-caption text-muted-foreground">
          {counts}
          {footerExtra}
        </footer>
        {dialogs}
      </section>
    );

  // A card (ADR-0035 §8): its title says which side it is, the commands sit on
  // the right of the title — the transfer to the other side is the one primary
  // action and never folds; the rest fold into «…» when the panel is narrow.
  return (
    <Panel
      aria-label={title}
      data-panel={side}
      className={cn('flex-1', PANEL_HEAD_FIT, dropping && 'ring-2 ring-primary')}
      title={
        <span className="flex min-w-0 items-center gap-2" title={title}>
          <span className="shrink-0 text-primary" aria-hidden>
            {side === 'local' ? <Monitor size={16} /> : <Server size={16} />}
          </span>
          <span className="truncate">{title}</span>
        </span>
      }
      actions={
        <Toolbar
          label={t('ui3.terminal.files.actions', { title })}
          bordered={false}
          className="h-auto min-w-0 flex-1 shrink px-0"
        >
          <ToolbarActions align="end" actions={actions} />
        </Toolbar>
      }
      toolbar={navBar}
      footer={
        <>
          {counts}
          {footerExtra}
        </>
      }
      {...dropProps}
    >
      {table}
      {dialogs}
    </Panel>
  );
}
