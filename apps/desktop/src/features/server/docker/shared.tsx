import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { DockerActionResult } from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { TextSkeleton } from '../../../shared/ui/skeletons';
import { DetailsSplit as SharedDetailsSplit } from '../../../shared/ui/details-split';
import { useSessions } from '../../../stores/sessions';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { SudoControl, useSudo } from '../sudo';

const DOCKER_ERRORS: Record<string, MessageKey> = {
  'docker.permission_denied': 'docker.err.permission',
  'docker.daemon_down': 'docker.err.daemonDown',
  'docker.missing': 'docker.err.missing',
  'docker.compose_missing': 'docker.err.composeMissing',
  'docker.not_running': 'docker.err.notRunning',
  'docker.not_found': 'docker.err.notFound',
  'remote.permission_denied': 'docker.err.permissionDenied',
  'remote.too_many_streams': 'logs.err.tooManyStreams',
  'remote.stream_lost': 'logs.err.lost',
  'remote.exit_failed': 'logs.err.failed',
};

/** Human text for a Docker or Log Viewer error (with the server's own words). */
export function describeServerError(e: unknown): string {
  const err = toIpcError(e);
  const key = DOCKER_ERRORS[err.code];
  if (!key) return describeError(err);
  return err.message ? `${t(key)} ${err.message}` : t(key);
}

export interface Loaded<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
}

/**
 * Loads `fn` when the session is connected and again whenever `key`
 * changes (sudo choice, a selected object) or after a reconnect. The last
 * answer stays on screen during a reload; a late answer to an old request
 * is ignored.
 */
export function useLoad<T>(sessionId: string, key: string, fn: () => Promise<T>): Loaded<T> {
  const connected = useSessions((s) => s.sessions[sessionId]?.state === 'connected');
  const [tick, setTick] = useState(0);
  const want = `${key}#${tick}`;
  const [res, setRes] = useState<{ key: string; data?: T; error?: unknown }>({ key: '' });
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    if (!connected) return;
    let live = true;
    latest.current().then(
      (data) => live && setRes({ key: want, data }),
      (error: unknown) => live && setRes((s) => ({ key: want, data: s.data, error })),
    );
    return () => {
      live = false;
    };
  }, [connected, want]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  const loading = res.key !== want;
  return {
    data: res.data,
    // An error is shown only until the next answer.
    error: loading ? undefined : res.error,
    loading,
    reload,
  };
}

/**
 * Runs a Docker action through the engine's confirmation (ТЗ §26) and says
 * how it went. `notes` — the consequences in words, shown in the confirmation
 * next to the server and the exact command. Resolves true when it ran and
 * succeeded.
 */
export async function runAction(
  run: (confirmed: boolean) => Promise<DockerActionResult>,
  done: string,
  notes?: readonly string[],
): Promise<boolean> {
  try {
    const r = await runConfirmed(run, notes);
    if (!r) return false;
    if (!r.ok) {
      const last = r.output.trim().split('\n').slice(-3).join('\n');
      toast.error(last || t('docker.actionFailed', { code: r.exitCode ?? '?' }));
      return false;
    }
    toast.success(done);
    return true;
  } catch (e) {
    toast.error(describeServerError(e));
    return false;
  }
}

/**
 * What a failed load is, in a heading of its own: Docker missing, the daemon
 * down and no access are different problems with different fixes (ТЗ §14);
 * anything else is «could not get Docker data».
 */
const ERROR_TITLE: Record<string, MessageKey> = {
  'docker.missing': 'ui4.docker.err.missing',
  'docker.daemon_down': 'ui4.docker.err.daemonDown',
  'docker.compose_missing': 'ui4.docker.err.composeMissing',
  'docker.permission_denied': 'ui4.docker.err.permission',
  'remote.permission_denied': 'ui4.docker.err.permission',
};

/** What to do about it (the server's own words go under «details»). */
const ERROR_HINT: Record<string, MessageKey> = {
  'docker.missing': 'ui4.docker.err.missingHint',
  'docker.daemon_down': 'ui4.docker.err.daemonDownHint',
  'docker.compose_missing': 'ui4.docker.err.composeMissingHint',
  'docker.permission_denied': 'docker.err.permission',
  'remote.permission_denied': 'docker.err.permission',
};

/** A failed load, with the reason and a retry; sudo is offered for a permission problem. */
export function LoadError({
  error,
  onRetry,
  sessionId,
  variant,
}: {
  error: unknown;
  onRetry: () => void;
  sessionId: string;
  variant?: 'block' | 'inline';
}) {
  const err = toIpcError(error);
  const permission =
    err.code === 'docker.permission_denied' || err.code === 'remote.permission_denied';
  const title = ERROR_TITLE[err.code];
  const hint = ERROR_HINT[err.code];
  return (
    <ErrorState
      variant={variant}
      title={title ? t(title) : t('docker.loadFailed')}
      message={hint ? t(hint) : describeServerError(error)}
      details={hint && err.message ? err.message : undefined}
      onRetry={onRetry}
      retryLabel={t('caps.retry')}
      actions={permission ? <SudoPicker sessionId={sessionId} /> : undefined}
    />
  );
}

/**
 * The empty body of a list: «nothing here» and «nothing matches the filter»
 * are different states — the latter offers to reset the filter.
 */
export function ListEmpty({
  icon,
  title,
  filtered,
  onReset,
}: {
  icon: ReactNode;
  /** «No containers» — the list itself is empty. */
  title: string;
  /** A search or a filter hides every row. */
  filtered: boolean;
  onReset: () => void;
}) {
  return filtered ? (
    <EmptyState
      icon={icon}
      title={t('ui3.docker.noMatch')}
      description={t('ui4.docker.noMatchHint')}
      action={<Button onClick={onReset}>{t('ui4.docker.resetFilter')}</Button>}
    />
  ) : (
    <EmptyState icon={icon} title={title} />
  );
}

/** One «label: value» line of a details panel; a missing value reads «—». */
export function Fact({
  label,
  children,
  mono,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  const empty = children === null || children === undefined || children === '';
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd
        data-selectable=""
        className={cn(
          'min-w-0 text-body break-words',
          mono && 'font-mono text-mono',
          empty && 'text-subtle-foreground',
        )}
      >
        {empty ? '—' : children}
      </dd>
    </>
  );
}

/** The facts grid of a details panel: labels left, values right. */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5">
      {children}
    </dl>
  );
}

/**
 * The details panel of a tab (a container, an image, a volume, a network): a
 * card (ADR-0035 §8) with the name and its actions in the header, then
 * scrolling facts. Shown only while one object is selected (`DetailsSplit`).
 */
export function DetailsPanel({
  title,
  status,
  actions,
  children,
}: {
  title: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Panel
      aria-label={typeof title === 'string' ? title : undefined}
      title={title}
      actions={actions}
      padded
      scroll
      className="flex-1"
      bodyClassName="gap-3"
    >
      {status}
      {children}
    </Panel>
  );
}

/**
 * A tab's table card with the details card beside it (`SplitPane gap`, the
 * width remembered under `id`) — the details only while `details` is given:
 * no toggle, no «select something» placeholder (ADR-0035 §8). The table stays
 * in the same place either way, so picking a row never remounts it (scroll,
 * focus and the virtualised window survive); without details the second pane
 * and the divider are simply not displayed.
 */
export function DetailsSplit({
  id,
  details,
  children,
}: {
  id: string;
  details: ReactNode;
  children: ReactNode;
}) {
  return (
    <SharedDetailsSplit
      direction="horizontal"
      id={id}
      defaultSize={320}
      minSize={240}
      minOtherSize={360}
      label={t('ui3.docker.detailsWidth')}
      details={details}
    >
      {children}
    </SharedDetailsSplit>
  );
}

/** A tab whose list could not be read: the reason on a card, with a retry. */
export function TabLoadError(props: { error: unknown; onRetry: () => void; sessionId: string }) {
  return (
    <PanelLayout>
      <Panel className="flex-1">
        <LoadError {...props} />
      </Panel>
    </PanelLayout>
  );
}

/** A small heading inside a details panel. */
export function DetailsHeading({ children }: { children: ReactNode }) {
  return <h4 className="text-caption font-medium text-muted-foreground">{children}</h4>;
}

/** As whom the module runs its commands: the connection's one sudo choice (ADR-0034). */
export function SudoPicker({ sessionId }: { sessionId: string }) {
  return <SudoControl sudo={useSudo(sessionId)} />;
}

/**
 * A read-only text (inspect JSON, a file of the container) in a dialog. The
 * first load draws lines of text in the same box (no «Загрузка…» in a void);
 * a failure says why, with a retry.
 */
export function TextDialog({
  title,
  description,
  text,
  loading,
  error,
  onRetry,
  onClose,
}: {
  title: string;
  description?: ReactNode;
  text: string | undefined;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const first = loading && text === undefined;
  return (
    <Dialog open width={900} title={title} description={description} onClose={onClose}>
      {/* One box for every state: the dialog keeps its size from the first frame. */}
      <div className="flex h-[min(65vh,36rem)] min-h-32 flex-col overflow-hidden rounded-md bg-muted">
        {error ? (
          <ErrorState
            message={describeServerError(error)}
            onRetry={onRetry}
            retryLabel={t('caps.retry')}
          />
        ) : first ? (
          <TextSkeleton lines={24} />
        ) : (
          <pre
            aria-busy={loading}
            data-selectable=""
            className="min-h-0 flex-1 overflow-auto p-3 font-mono text-mono whitespace-pre"
          >
            {text}
          </pre>
        )}
      </div>
    </Dialog>
  );
}

/** A labelled one-line question («Новый тег», «Имя тома»). */
export function PromptDialog({
  title,
  description,
  fields,
  submit,
  extra,
  onSubmit,
  onClose,
}: {
  title: string;
  description?: ReactNode;
  /** Options under the fields (a checkbox), part of the form, not the description. */
  extra?: ReactNode;
  fields: {
    id: string;
    label: string;
    hint?: string;
    initial?: string;
    placeholder?: string;
    optional?: boolean;
    check?: (v: string) => boolean;
  }[];
  submit: string;
  onSubmit: (values: Record<string, string>) => Promise<boolean> | boolean;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.id, f.initial ?? ''])),
  );
  const [busy, setBusy] = useState(false);
  const bad = (f: (typeof fields)[number]) => {
    const v = (values[f.id] ?? '').trim();
    if (!v) return !f.optional;
    return f.check ? !f.check(v) : false;
  };
  const invalid = fields.some(bad);
  const go = async () => {
    if (invalid) return;
    setBusy(true);
    try {
      const trimmed = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
      if (await onSubmit(trimmed)) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={title}
      description={description}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{ label: submit, disabled: invalid, busy, onClick: () => void go() }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        {fields.map((f, i) => {
          const v = values[f.id] ?? '';
          return (
            <Field
              key={f.id}
              label={f.label}
              hint={f.hint}
              error={v.trim() && bad(f) ? t('docker.invalidValue') : null}
            >
              {(id) => (
                <TextInput
                  id={id}
                  data-autofocus={i === 0 ? '' : undefined}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={f.placeholder}
                  value={v}
                  onChange={(e) => setValues((s) => ({ ...s, [f.id]: e.target.value }))}
                />
              )}
            </Field>
          );
        })}
        {extra}
      </div>
    </Dialog>
  );
}

/** «Скопировано» after a copy to the clipboard. */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.info(t('docker.copied'));
  } catch (e) {
    toast.error(describeError(e));
  }
}

/** A view toggle of a Docker tab (grouping, a filter) remembered across restarts. */
export function useViewFlag(id: string, initial: boolean): [boolean, (v: boolean) => void] {
  const key = `jafari-terminal.docker.${id}`;
  const [value, setValue] = useState(() => {
    try {
      const v = localStorage.getItem(key);
      return v === null ? initial : v === '1';
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: boolean) => {
      setValue(v);
      try {
        localStorage.setItem(key, v ? '1' : '0');
      } catch {
        // Storage full or off: the toggle still works for this session.
      }
    },
    [key],
  );
  return [value, set];
}

/** «a, b, c и ещё 4» for a confirmation (names, not ids). */
export function nameList(names: readonly string[], max = 5): string {
  const shown = names.slice(0, max).join(', ');
  return names.length > max
    ? `${shown} ${t('ui3.docker.andMore', { n: names.length - max })}`
    : shown;
}
