import { useEffect, useRef, useState } from 'react';
import type { CopyProgress, CopyReport, FileEntry } from '@jafari-terminal/shared-types';

import { confirmAction } from '../../app/confirm';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { ProgressBar } from '../../shared/ui/usage-bar';
import { newRequestId, type Side } from '../../stores/files';
import { formatSize } from './format';

export type PlaceMode = 'copy' | 'move';
/** What a taken name in the destination does; replacing is never offered. */
export type PlacePolicy = 'ask' | 'skip' | 'rename';

/** Moving this many items or more asks first. */
export const MOVE_CONFIRM_AT = 5;

/**
 * `report.txt` → `report (1).txt`, … — the first name not taken (the same
 * rule as the core's «keep both»).
 */
export function freeName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 1; i < 10_000; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!taken(n)) return n;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** A name the core would accept as one path component (it checks again). */
export function badName(name: string): boolean {
  return !name.trim() || /[/\\\0]/.test(name) || name === '.' || name === '..';
}

const trimEnd = (p: string) => p.replace(/[\\/]+$/, '');

/** The same folder, a trailing separator aside. */
export function samePath(a: string, b: string): boolean {
  return trimEnd(a) === trimEnd(b);
}

/** A folder among `sources` is `dest` itself or holds it. */
export function intoItself(sources: readonly FileEntry[], dest: string): boolean {
  const d = trimEnd(dest);
  return sources.some((s) => {
    if (s.kind !== 'dir') return false;
    const p = trimEnd(s.path);
    return !!p && (d === p || d.startsWith(`${p}/`) || d.startsWith(`${p}\\`));
  });
}

/** One line for the result of a copy or move. */
export function summarize(mode: PlaceMode, r: CopyReport): string {
  const parts = [
    t(mode === 'copy' ? 'ui3.terminal.place.copied' : 'ui3.terminal.place.moved', {
      files: r.files,
      dirs: r.dirs,
    }),
  ];
  if (r.bytes > 0) parts.push(formatSize(r.bytes));
  if (r.skipped.length > 0) parts.push(t('ui3.terminal.place.skipped', { n: r.skipped.length }));
  return parts.join(' · ');
}

/** The path a failure names: the core says «already exists: /a/b». */
function pathIn(message: string): string {
  const i = message.indexOf(': ');
  return i >= 0 ? message.slice(i + 2) : message;
}

/** Human text for a failed copy or move. */
export function placeError(e: unknown): string {
  const err = toIpcError(e);
  switch (err.code) {
    case 'sftp.exists':
      return t('ui3.terminal.place.taken', { path: pathIn(err.message) });
    case 'sftp.limit':
      return t('ui3.terminal.place.limit', { what: pathIn(err.message) });
    case 'sftp.invalid_path':
      return t('ui3.terminal.place.invalid', { why: err.message });
    default:
      return describeError(e);
  }
}

/**
 * «Копировать в…» / «Переместить в…» inside one side: a destination folder
 * (the panel's own by default), a new name for a single item, and what a taken
 * name does. Runs in the core with progress and a stop; nothing is replaced.
 */
export function CopyMoveDialog({
  open,
  mode,
  side,
  browserId,
  where,
  dir,
  sources,
  siblings,
  onClose,
  onDone,
}: {
  open: boolean;
  mode: PlaceMode;
  side: Side;
  /** The SFTP browser (remote side). */
  browserId: string | null;
  /** Which file system, for the confirmation («Сервер «prod»»). */
  where: string;
  /** The panel's folder: the default destination. */
  dir: string;
  sources: FileEntry[];
  /** Names in `dir`: a copy there gets a free name by default. */
  siblings: readonly string[];
  onClose: () => void;
  /** Finished, stopped or failed after a change: the panel refreshes. */
  onDone: (result: { mode: PlaceMode; report: CopyReport | null; destDir: string }) => void;
}) {
  const title =
    mode === 'copy'
      ? t('ui3.terminal.place.copyTitle', { n: sources.length })
      : t('ui3.terminal.place.moveTitle', { n: sources.length });
  return (
    <Dialog open={open} title={title} onClose={onClose} width={480}>
      {open && sources.length > 0 && (
        <PlaceForm
          mode={mode}
          side={side}
          browserId={browserId}
          where={where}
          dir={dir}
          sources={sources}
          siblings={siblings}
          onClose={onClose}
          onDone={onDone}
        />
      )}
    </Dialog>
  );
}

function PlaceForm({
  mode,
  side,
  browserId,
  where,
  dir,
  sources,
  siblings,
  onClose,
  onDone,
}: {
  mode: PlaceMode;
  side: Side;
  browserId: string | null;
  where: string;
  dir: string;
  sources: FileEntry[];
  siblings: readonly string[];
  onClose: () => void;
  onDone: (result: { mode: PlaceMode; report: CopyReport | null; destDir: string }) => void;
}) {
  const single = sources.length === 1 ? sources[0]! : null;
  const [dest, setDest] = useState(dir);
  const [name, setName] = useState(() =>
    single
      ? mode === 'copy'
        ? freeName(single.name, (n) => siblings.includes(n))
        : single.name
      : '',
  );
  const [policy, setPolicy] = useState<PlacePolicy>('ask');
  const [running, setRunning] = useState<string | null>(null);
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runningRef = useRef<string | null>(null);

  // Closing the dialog while it runs stops the operation.
  useEffect(
    () => () => {
      const id = runningRef.current;
      if (id) void api.filesCancel(id).catch(() => {});
    },
    [],
  );

  const target = dest.trim();
  const nameBad = !!single && badName(name);
  // The core refuses these too; here they get a clear word before a request.
  const destError = intoItself(sources, target)
    ? t('ui3.terminal.place.intoItself')
    : mode === 'move' && samePath(target, dir) && (!single || name.trim() === single.name)
      ? t('ui3.terminal.place.alreadyThere')
      : null;
  const invalid = !target || nameBad || !!destError;

  const start = async () => {
    if (invalid || running) return;
    if (mode === 'move' && sources.length >= MOVE_CONFIRM_AT) {
      const ok = await confirmAction({
        title: t('ui3.terminal.place.moveConfirm', { n: sources.length }),
        message: t('ui3.terminal.place.moveConfirmText', { where, dest: target }),
        action: t('ui3.terminal.place.move'),
      }).catch(() => false);
      if (!ok) return;
    }
    const id = newRequestId();
    runningRef.current = id;
    setRunning(id);
    setError(null);
    setProgress(null);
    const newName = single && name.trim() !== single.name ? name.trim() : null;
    try {
      const report = await api.filesPlace(
        mode,
        id,
        side,
        side === 'remote' ? browserId : null,
        sources.map((s) => s.path),
        target,
        newName,
        policy,
        (p) => {
          if (runningRef.current === id) setProgress(p);
        },
      );
      runningRef.current = null;
      onDone({ mode, report, destDir: target });
    } catch (e) {
      const stopped = toIpcError(e).code === 'sftp.cancelled';
      const mine = runningRef.current === id;
      runningRef.current = null;
      if (stopped) {
        // What was finished stays: the panel shows it.
        onDone({ mode, report: null, destDir: target });
        return;
      }
      if (mine) {
        setRunning(null);
        setError(placeError(e));
      }
    }
  };

  const stop = () => {
    if (running) void api.filesCancel(running).catch(() => {});
  };

  const pct = progress && progress.bytesTotal > 0 ? progress.bytesDone / progress.bytesTotal : null;

  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <p className="truncate text-caption text-muted-foreground" title={where}>
        {single
          ? t('ui3.terminal.place.what', { name: single.name, where })
          : t('ui3.terminal.place.whatMany', { n: sources.length, where })}
      </p>
      <Field label={t('ui3.terminal.place.dest')} error={destError}>
        {(id) => (
          <TextInput
            id={id}
            className="font-mono"
            value={dest}
            disabled={!!running}
            spellCheck={false}
            onChange={(e) => setDest(e.target.value)}
          />
        )}
      </Field>
      {single && (
        <Field
          label={t('ui3.terminal.place.name')}
          error={name && nameBad ? t('ui3.terminal.place.badName') : null}
        >
          {(id) => (
            <TextInput
              id={id}
              value={name}
              maxLength={255}
              disabled={!!running}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
      )}
      <Field label={t('ui3.terminal.place.policy')}>
        {(id) => (
          <Choice<PlacePolicy>
            id={id}
            value={policy}
            disabled={!!running}
            onChange={setPolicy}
            options={[
              { value: 'ask', label: t('ui3.terminal.place.policyAsk') },
              { value: 'skip', label: t('ui3.terminal.place.policySkip') },
              { value: 'rename', label: t('ui3.terminal.place.policyRename') },
            ]}
          />
        )}
      </Field>
      <p className="text-caption text-muted-foreground">
        {mode === 'copy' ? t('ui3.terminal.place.copyNote') : t('ui3.terminal.place.moveNote')}
      </p>
      {running && (
        <div className="flex flex-col gap-1" aria-live="polite">
          <ProgressBar
            value={pct}
            label={t('ui3.terminal.place.progress')}
            valueText={
              progress
                ? t('ui3.terminal.place.progressText', {
                    done: progress.filesDone,
                    total: progress.filesTotal,
                    bytes: formatSize(progress.bytesDone),
                    totalBytes: formatSize(progress.bytesTotal),
                  })
                : undefined
            }
          />
          <p className="truncate text-caption text-muted-foreground tabular-nums">
            {progress
              ? t('ui3.terminal.place.progressText', {
                  done: progress.filesDone,
                  total: progress.filesTotal,
                  bytes: formatSize(progress.bytesDone),
                  totalBytes: formatSize(progress.bytesTotal),
                })
              : t('ui3.terminal.place.preparing')}
          </p>
          {progress?.current && (
            <p
              className="truncate font-mono text-caption text-subtle-foreground"
              title={progress.current}
            >
              {progress.current}
            </p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-caption whitespace-pre-line text-destructive">
          {error}
        </p>
      )}
      <DialogActions
        primary={{
          label: mode === 'copy' ? t('ui3.terminal.place.copy') : t('ui3.terminal.place.move'),
          submit: true,
          disabled: invalid || !!running,
          busy: !!running,
        }}
        cancel={
          running
            ? { label: t('ui3.terminal.place.stop'), onClick: stop }
            : { label: t('ui3.terminal.place.cancel'), onClick: onClose }
        }
      />
    </form>
  );
}
