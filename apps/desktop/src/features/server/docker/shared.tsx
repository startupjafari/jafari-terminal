import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CircleSlash, KeyRound, RefreshCw } from 'lucide-react';
import type { DockerActionResult } from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { useSessions } from '../../../stores/sessions';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { useSudo, useSudoInput, type SudoMode } from '../sudo';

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
 * how it went. Resolves true when it ran and succeeded.
 */
export async function runAction(
  run: (confirmed: boolean) => Promise<DockerActionResult>,
  done: string,
): Promise<boolean> {
  try {
    const r = await runConfirmed(run);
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

/** A failed load, with the reason and a retry; sudo is offered for a permission problem. */
export function LoadError({
  error,
  onRetry,
  sessionId,
}: {
  error: unknown;
  onRetry: () => void;
  sessionId: string;
}) {
  const code = toIpcError(error).code;
  const permission = code === 'docker.permission_denied' || code === 'remote.permission_denied';
  return (
    <EmptyState
      className="m-4"
      icon={<CircleSlash size={24} />}
      title={t('docker.loadFailed')}
      description={describeServerError(error)}
      action={
        <div className="flex flex-wrap justify-center gap-2">
          {permission && <SudoPicker sessionId={sessionId} />}
          <Button icon={<RefreshCw size={16} />} onClick={onRetry}>
            {t('caps.retry')}
          </Button>
        </div>
      }
    />
  );
}

/** As whom the module runs its commands: the login user, `sudo -n` or sudo with a password. */
export function SudoPicker({ sessionId }: { sessionId: string }) {
  const sudo = useSudoInput(sessionId);
  const setSudo = useSudo((s) => s.set);
  const [asking, setAsking] = useState(false);
  const onChange = (mode: SudoMode) => {
    if (mode === 'password') setAsking(true);
    else setSudo(sessionId, { mode });
  };
  return (
    <>
      <Choice<SudoMode>
        size="sm"
        label={t('docker.sudo')}
        value={sudo.mode}
        onChange={onChange}
        className="w-44"
        options={[
          { value: 'none', label: t('docker.sudo.none') },
          { value: 'nonInteractive', label: t('docker.sudo.nonInteractive') },
          { value: 'password', label: t('docker.sudo.password') },
        ]}
      />
      {asking && (
        <SudoPasswordDialog
          onDone={(password) => {
            setAsking(false);
            if (password) setSudo(sessionId, { mode: 'password', password });
          }}
        />
      )}
    </>
  );
}

function SudoPasswordDialog({ onDone }: { onDone: (password: string | null) => void }) {
  const [password, setPassword] = useState('');
  return (
    <Dialog
      open
      title={t('docker.sudo.passwordTitle')}
      description={t('docker.sudo.passwordHint')}
      onClose={() => onDone(null)}
      footer={
        <DialogActions
          primary={{
            label: t('docker.sudo.use'),
            disabled: !password,
            onClick: () => onDone(password),
          }}
          cancel={() => onDone(null)}
        />
      }
    >
      <Field label={t('docker.sudo.passwordField')}>
        {(id) => (
          <TextInput
            id={id}
            type="password"
            data-autofocus
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        )}
      </Field>
      <p className="mt-2 flex items-center gap-1 text-caption text-muted-foreground">
        <KeyRound size={14} aria-hidden />
        {t('docker.sudo.memoryOnly')}
      </p>
    </Dialog>
  );
}

/** A read-only text (inspect JSON, a file of the container) in a dialog. */
export function TextDialog({
  title,
  description,
  text,
  loading,
  error,
  onClose,
}: {
  title: string;
  description?: ReactNode;
  text: string | undefined;
  loading?: boolean;
  error?: unknown;
  onClose: () => void;
}) {
  return (
    <Dialog open width={900} title={title} description={description} onClose={onClose}>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {describeServerError(error)}
        </p>
      ) : (
        <pre
          aria-busy={loading}
          className="max-h-[65vh] min-h-32 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre"
        >
          {loading && text === undefined ? t('live.loading') : text}
        </pre>
      )}
    </Dialog>
  );
}

/** A labelled one-line question («Новый тег», «Имя тома»). */
export function PromptDialog({
  title,
  description,
  fields,
  submit,
  onSubmit,
  onClose,
}: {
  title: string;
  description?: ReactNode;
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
