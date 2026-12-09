import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertTriangle, ChevronRight, RotateCcw, Save, WrapText } from 'lucide-react';
import type { TextFile } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../../app/confirm';
import { OS } from '../../../app/platform';
import { Button } from '../../../components/Button';
import { Dialog } from '../../../components/Dialog';
import { api } from '../../../ipc/api';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ErrorState } from '../../../shared/ui/error-state';
import { TextSkeleton } from '../../../shared/ui/skeletons';
import { Panel } from '../../../shared/ui/panel';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { formatSize } from '../format';
import { FLAT, PANEL_HEAD_HALF } from '../panelHead';
import type { CodeEditorHandle } from './CodeEditor';
import { LANGUAGE_LABELS, languageOf, lineSeparatorOf } from './languages';
import { docKey, useEditor, type EditTarget } from './store';
// ── s7a: links ──
import { useEditorJump } from './jump';
// ── end s7a ──

const MOD = OS === 'macos' ? '⌘' : 'Ctrl+';
const WRAP_KEY = 'jafari-terminal.editor.wrap';

/** CodeMirror is loaded with the first editor opened, not at start-up. */
const CodeEditor = lazy(() => import('./CodeEditor'));

type Load =
  { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; file: TextFile };

function readWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) === '1';
  } catch {
    return false;
  }
}

/** Asks before unsaved changes are dropped; true when they may go. */
export async function confirmDiscard(name: string): Promise<boolean> {
  return confirmDestructive({
    title: `Закрыть «${name}» без сохранения?`,
    message: 'Изменения будут потеряны.',
    action: 'Не сохранять',
  }).catch(() => false);
}

/**
 * The modal editor over a file of either side (SFTP tab, local files).
 * Closing with unsaved changes asks first.
 */
export function TextEditorHost() {
  const target = useEditor((s) => s.target);
  return target ? (
    <ModalEditor key={`${target.side}:${target.browserId}:${target.path}`} target={target} />
  ) : null;
}

function ModalEditor({ target }: { target: EditTarget }) {
  const [dirty, setDirty] = useState(false);
  const close = async () => {
    if (dirty && !(await confirmDiscard(target.name))) return;
    useEditor.getState().close();
  };
  return (
    <Dialog
      open
      title={`${dirty ? '● ' : ''}${target.name}`}
      description={target.where}
      onClose={() => void close()}
      width={1100}
    >
      <div className="-mx-1 flex h-[70vh] max-h-180 min-h-64 flex-col">
        <EditorDoc target={target} onDirty={setDirty} />
      </div>
    </Dialog>
  );
}

/**
 * One open file: loads it, edits it in CodeMirror, saves it. Saving sends the
 * version read with the text: if the file changed since (someone edited it on
 * the server), nothing is overwritten and the editor offers to overwrite
 * anyway or reload. The core keeps the owner, group and mode, follows links
 * and copies the previous contents to a local backup first.
 */
export function EditorDoc({
  target,
  active = true,
  onDirty,
  actions,
  onOpenDir,
  flat = false,
}: {
  target: EditTarget;
  /** Shown now (a hidden tab keeps its text and undo history). */
  active?: boolean;
  onDirty: (dirty: boolean) => void;
  /** More commands for the file's toolbar (show in files, Git changes…). */
  actions?: readonly ToolbarAction[];
  /** A folder of the path bar was clicked (shown as links only with it). */
  onOpenDir?: (dir: string) => void;
  /** Already on a card (the hybrid column): the same layout, no card of its own. */
  flat?: boolean;
}) {
  // What was read, for which request (`target` + `generation`): anything
  // else is still loading — no state reset inside the effect.
  const [loaded, setLoaded] = useState<{ req: string; load: Load } | null>(null);
  const [dirty, setDirtyState] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [wrap, setWrap] = useState(readWrap);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const handle = useRef<CodeEditorHandle | null>(null);
  // ── s7a: links ── «open at line N» from another section
  const jump = useEditorJump((s) => s.byKey[docKey(target)] ?? null);
  // ── end s7a ──
  const language = languageOf(target.name, target.path);
  const onDirtyRef = useRef(onDirty);
  useLayoutEffect(() => {
    onDirtyRef.current = onDirty;
  });
  const req = `${target.side}:${target.browserId}:${target.path}#${generation}`;
  const load: Load = loaded?.req === req ? loaded.load : { state: 'loading' };
  const setLoad = (l: Load) => setLoaded({ req, load: l });

  const setDirty = (v: boolean) => {
    setDirtyState(v);
    onDirtyRef.current(v);
  };

  useEffect(() => {
    let alive = true;
    api.filesReadText(target.side, target.browserId, target.path).then(
      (file) => alive && setLoaded({ req, load: { state: 'ready', file } }),
      (e: unknown) => {
        if (!alive) return;
        const code = toIpcError(e).code;
        setLoaded({
          req,
          load: {
            state: 'error',
            message:
              code === 'sftp.too_large'
                ? 'Файл больше 5 МиБ — редактор открывает файлы до 5 МиБ. Скачайте его, чтобы открыть локально.'
                : code === 'sftp.not_text'
                  ? 'Это не текстовый файл (двоичные данные или кодировка не UTF-8).'
                  : describeError(e),
          },
        });
      },
    );
    return () => {
      alive = false;
    };
  }, [target, req]);

  // The shown tab takes the keyboard.
  useEffect(() => {
    if (active) handle.current?.focus();
  }, [active]);

  const save = async (force = false) => {
    if (load.state !== 'ready' || !handle.current || saving) return;
    setSaving(true);
    try {
      const file = await api.filesWriteText(
        target.side,
        target.browserId,
        target.path,
        handle.current.getText(),
        force ? null : load.file.version,
      );
      // The editor keeps its text; only the version moves on.
      setLoad({ state: 'ready', file: { ...file, content: load.file.content } });
      setDirty(false);
      setConflict(false);
      toast.success(
        file.backup
          ? `Сохранено: ${target.name}. Прежняя версия: ${file.backup}`
          : `Сохранено: ${target.name}`,
      );
    } catch (e) {
      if (toIpcError(e).code === 'sftp.changed') setConflict(true);
      else toast.error(describeError(e));
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    if (dirty) {
      const ok = await confirmDestructive({
        title: 'Загрузить файл заново?',
        message: 'Ваши несохранённые изменения будут потеряны.',
        action: 'Загрузить заново',
      }).catch(() => false);
      if (!ok) return;
    }
    setDirty(false);
    setConflict(false);
    setGeneration((g) => g + 1);
  };

  const toggleWrap = () => {
    const next = !wrap;
    setWrap(next);
    try {
      localStorage.setItem(WRAP_KEY, next ? '1' : '0');
    } catch {
      // Storage unavailable: the choice lasts for this editor.
    }
  };

  const file = load.state === 'ready' ? load.file : null;
  const sep = file ? lineSeparatorOf(file.content) : '\n';
  const saveState = saving
    ? t('ui3.terminal.editor.saving')
    : dirty
      ? t('ui3.terminal.editor.unsaved')
      : t('ui3.terminal.editor.saved');

  const toolbar: ToolbarAction[] = [
    {
      id: 'save',
      label: t('ui3.terminal.editor.save'),
      icon: <Save size={16} />,
      shortcut: `${MOD}S`,
      variant: 'primary',
      pinned: true,
      busy: saving,
      disabled: !file || !dirty,
      onSelect: () => void save(),
    },
    ...(actions ?? []),
    {
      id: 'reload',
      label: t('ui3.terminal.editor.reload'),
      icon: <RotateCcw size={16} />,
      iconOnly: true,
      separatorBefore: true,
      disabled: load.state === 'loading',
      onSelect: () => void reload(),
    },
    {
      id: 'wrap',
      label: t('ui3.terminal.editor.wrap'),
      icon: <WrapText size={16} />,
      iconOnly: true,
      pressed: wrap,
      onSelect: toggleWrap,
    },
  ];

  // The editor surface is a card (ADR-0035 §8): the file's path heads it, its
  // commands on the right — «Сохранить» the one primary action, never folded.
  return (
    <Panel
      aria-label={target.name}
      className={cn('flex-1', PANEL_HEAD_HALF, flat && FLAT, !active && 'hidden')}
      hidden={!active}
      title={<Breadcrumbs path={target.path} onOpenDir={onOpenDir} />}
      actions={
        <Toolbar
          label={t('ui3.terminal.editor.toolbar', { name: target.name })}
          bordered={false}
          className="h-auto min-w-0 flex-1 shrink px-0"
        >
          <ToolbarActions align="end" actions={toolbar} />
        </Toolbar>
      }
      footer={
        // The editor's own status bar (ТЗ §13), apart from the connection's.
        <div
          aria-label={t('ui3.terminal.editor.status')}
          className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden whitespace-nowrap tabular-nums"
        >
          <span>{LANGUAGE_LABELS[language]}</span>
          <span>UTF-8</span>
          <span>{sep === '\r\n' ? 'CRLF' : 'LF'}</span>
          <span>{file ? formatSize(file.size) : '—'}</span>
          <span>{t('ui3.terminal.editor.cursor', { line: cursor.line, col: cursor.col })}</span>
          <span className={cn(dirty && !saving && 'text-warning')}>{saveState}</span>
          <span className="ml-auto hidden truncate lg:inline">
            {MOD}F — поиск и замена · {MOD}
            {OS === 'macos' ? '⌥' : 'Alt+'}G — к строке
          </span>
        </div>
      }
    >
      {conflict && (
        <div
          role="alert"
          className="flex min-h-(--h-toolbar) shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning/10 px-(--pad-x) py-1 text-body"
        >
          <AlertTriangle size={16} className="shrink-0 text-warning" />
          <span className="min-w-0 flex-1">
            Файл изменился с момента открытия (или был удалён). Ваши правки не сохранены.
          </span>
          <Button onClick={() => void reload()}>Загрузить заново</Button>
          <Button variant="danger" onClick={() => void save(true)}>
            Перезаписать
          </Button>
        </div>
      )}
      {/* The editor scrolls inside (CodeMirror's scroller): one scrollbar, no page scroll. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {load.state === 'loading' && <TextSkeleton />}
        {load.state === 'error' && (
          <ErrorState
            className="h-full"
            title={t('ui3.terminal.editor.openFailed')}
            message={load.message}
            onRetry={() => setGeneration((g) => g + 1)}
          />
        )}
        {file && (
          <Suspense fallback={<TextSkeleton />}>
            <CodeEditor
              key={generation}
              initial={file.content}
              language={language}
              lineSeparator={sep}
              wrap={wrap}
              label={`Содержимое ${target.name}`}
              onChange={() => !dirty && setDirty(true)}
              onSave={() => void save()}
              onCursor={(line, col) => setCursor({ line, col })}
              handleRef={handle}
              // ── s7a: links ──
              jumpTo={jump}
              // ── end s7a ──
            />
          </Suspense>
        )}
      </div>
    </Panel>
  );
}

/**
 * The file's path as breadcrumbs: the folders (links to them when `onOpenDir`
 * is given), then the name. A long path gives way from the start; the full
 * path is in the tooltip.
 */
function Breadcrumbs({ path, onOpenDir }: { path: string; onOpenDir?: (dir: string) => void }) {
  const sep = path.includes('/') || !path.includes('\\') ? '/' : '\\';
  const parts = path.split(sep);
  const name = parts.pop() ?? path;
  const crumbs: ReactNode[] = parts.map((part, i) => {
    const dir = parts.slice(0, i + 1).join(sep) || sep;
    const text = part || sep;
    return (
      <span key={dir} className="flex min-w-0 shrink items-center">
        {onOpenDir ? (
          <button
            type="button"
            onClick={() => onOpenDir(dir)}
            className="min-w-0 truncate rounded-sm px-0.5 hover:bg-accent hover:text-foreground"
          >
            {text}
          </button>
        ) : (
          <span className="min-w-0 truncate px-0.5">{text}</span>
        )}
        {i > 0 || part ? (
          <ChevronRight aria-hidden className="size-(--icon-sm) shrink-0 opacity-60" />
        ) : null}
      </span>
    );
  });
  return (
    <nav
      aria-label={t('ui3.terminal.editor.path')}
      title={path}
      className="flex min-w-0 flex-1 items-center overflow-hidden font-mono text-caption text-muted-foreground"
    >
      {crumbs}
      <span className="shrink-0 truncate px-0.5 font-medium text-foreground">{name}</span>
    </nav>
  );
}
