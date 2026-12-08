import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RotateCcw, Save, WrapText } from 'lucide-react';
import type { TextFile } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../../app/confirm';
import { OS } from '../../../app/platform';
import { Button, IconButton } from '../../../components/Button';
import { Dialog } from '../../../components/Dialog';
import { api } from '../../../ipc/api';
import { describeError, toIpcError } from '../../../ipc/errors';
import { toast } from '../../../stores/toasts';
import { formatSize } from '../format';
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
      description={`${target.where}: ${target.path}`}
      onClose={() => void close()}
      width={1100}
    >
      <div className="flex h-[min(70vh,720px)] min-h-64 flex-col">
        <EditorDoc target={target} onDirty={setDirty} onClose={() => void close()} />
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
  onClose,
}: {
  target: EditTarget;
  /** Shown now (a hidden tab keeps its text and undo history). */
  active?: boolean;
  onDirty: (dirty: boolean) => void;
  /** Adds a «Закрыть» button (the modal editor). */
  onClose?: () => void;
}) {
  // What was read, for which request (`target` + `generation`): anything
  // else is still loading — no state reset inside the effect.
  const [loaded, setLoaded] = useState<{ req: string; load: Load } | null>(null);
  const [dirty, setDirtyState] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [wrap, setWrap] = useState(readWrap);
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

  return (
    <div className={active ? 'flex min-h-0 flex-1 flex-col gap-2' : 'hidden'} hidden={!active}>
      {conflict && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
        >
          <AlertTriangle size={16} className="shrink-0 text-warning" />
          <span className="min-w-0 flex-1">
            Файл изменился с момента открытия (или был удалён). Ваши правки не сохранены.
          </span>
          <Button size="sm" onClick={() => void reload()}>
            Загрузить заново
          </Button>
          <Button size="sm" variant="danger" onClick={() => void save(true)}>
            Перезаписать
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-border">
        {load.state === 'loading' && (
          <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" /> Загрузка…
          </div>
        )}
        {load.state === 'error' && (
          <div
            role="alert"
            className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm"
          >
            <AlertTriangle size={20} className="text-destructive" />
            <p className="max-w-md">{load.message}</p>
            <Button
              size="sm"
              icon={<RotateCcw size={16} />}
              onClick={() => setGeneration((g) => g + 1)}
            >
              Повторить
            </Button>
          </div>
        )}
        {file && (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                <Loader2 size={16} className="animate-spin" />
              </div>
            }
          >
            <CodeEditor
              key={generation}
              initial={file.content}
              language={language}
              lineSeparator={sep}
              wrap={wrap}
              label={`Содержимое ${target.name}`}
              onChange={() => !dirty && setDirty(true)}
              onSave={() => void save()}
              handleRef={handle}
              // ── s7a: links ──
              jumpTo={jump}
              // ── end s7a ──
            />
          </Suspense>
        )}
      </div>
      <div className="flex h-(--control-md) shrink-0 items-center gap-3 text-xs text-muted-foreground">
        <span>{LANGUAGE_LABELS[language]}</span>
        <span>UTF-8 · {sep === '\r\n' ? 'CRLF' : 'LF'}</span>
        {file && <span>{formatSize(file.size)}</span>}
        <IconButton
          label={wrap ? 'Не переносить строки' : 'Переносить строки'}
          icon={<WrapText size={16} />}
          aria-pressed={wrap}
          onClick={toggleWrap}
        />
        <span className="ml-auto hidden truncate md:inline">
          {MOD}S — сохранить · {MOD}F — поиск и замена · {MOD}
          {OS === 'macos' ? '⌥' : 'Alt+'}G — к строке
        </span>
        {onClose && <Button onClick={onClose}>Закрыть</Button>}
        <Button
          variant="primary"
          icon={<Save size={16} />}
          busy={saving}
          disabled={!file || !dirty}
          onClick={() => void save()}
        >
          Сохранить
        </Button>
      </div>
    </div>
  );
}
