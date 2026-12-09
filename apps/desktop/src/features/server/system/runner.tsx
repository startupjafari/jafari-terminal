import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';
import type {
  ServerCapabilities,
  SudoChoice,
  SystemActionOutcome,
} from '@jafari-terminal/shared-types';

import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import { runConfirmed } from '../ConfirmOperation';
import { useOperations, isActive } from '../operations';
import { useSessions } from '../../../stores/sessions';
// ── s7d ──
import { useServerPoll } from '../perf/useServerPoll';
// ── end s7d ──
import { SudoControl, toChoice, useSudo, useSudoStore } from '../sudo';

const NO_SUDO: SudoChoice = { mode: 'none' };

/** Error codes of the system tools (ADR-0024) in the UI language. */
const CODES: Record<string, MessageKey> = {
  'services.no_manager': 'sys.err.noManager',
  'services.unsupported': 'sys.err.unsupported',
  'processes.init': 'sys.err.init',
  'storage.protected': 'sys.err.protected',
  'archive.unsupported': 'sys.err.archiveType',
  'archive.unreadable': 'sys.err.archiveUnreadable',
  'archive.unsafe': 'sys.err.archiveUnsafe',
  'archive.too_large': 'sys.err.archiveTooLarge',
  'storage.usage_failed': 'sys.err.usageFailed',
  'storage.docker_denied': 'sys.err.dockerDenied',
  'storage.docker_failed': 'sys.err.dockerFailed',
};

export function describeSystemError(e: unknown): string {
  const err = toIpcError(e);
  const key = CODES[err.code];
  return key ? `${t(key)} (${err.message})` : describeError(e);
}

/** The server's capabilities when known (the section opens only after detection). */
export function useCaps(sessionId: string): ServerCapabilities | undefined {
  return useCapabilities((s) => {
    const e = s.bySession[sessionId];
    return e && 'caps' in e ? e.caps : undefined;
  });
}

export function useConnected(sessionId: string): boolean {
  return useSessions((s) => s.sessions[sessionId]?.state === 'connected');
}

/**
 * The sudo control in a section's toolbar: the connection's one choice
 * (ADR-0034), shared with every other section.
 */
export function SudoSwitch({
  sessionId,
}: {
  sessionId: string;
  caps?: ServerCapabilities | undefined;
}) {
  return <SudoControl sudo={useSudo(sessionId)} />;
}

interface Prompt {
  /** Ask for the password (sudo with a password); otherwise only yes/no. */
  password: boolean;
  /** Shown after the server refused for lack of rights. */
  retry: boolean;
  resolve: (sudo: SudoChoice | null) => void;
}

export interface SystemRunner {
  /** The sudo to use now (asks for the password when needed); null — declined. */
  sudo: (force?: boolean) => Promise<SudoChoice | null>;
  /**
   * Runs an action the ТЗ §26 way: sudo as chosen, the engine's
   * confirmation, a retry with sudo when the server refused for rights,
   * then a toast. True when it succeeded.
   */
  act: (
    run: (sudo: SudoChoice, confirmed: boolean) => Promise<SystemActionOutcome>,
    success: string,
  ) => Promise<boolean>;
  /** Render it once in the section: the sudo password dialog. */
  dialog: React.ReactNode;
}

export function useSystemRunner(sessionId: string): SystemRunner {
  const caps = useCaps(sessionId);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const capsRef = useRef(caps);
  useEffect(() => {
    capsRef.current = caps;
  }, [caps]);
  // A section closed with the dialog open: the caller gets «declined».
  const promptRef = useRef<Prompt | null>(null);
  useEffect(() => {
    promptRef.current = prompt;
  }, [prompt]);
  useEffect(() => () => promptRef.current?.resolve(null), []);

  const ask = useCallback(
    (password: boolean, retry: boolean) =>
      new Promise<SudoChoice | null>((resolve) => setPrompt({ password, retry, resolve })),
    [],
  );

  // The connection's choice first; a password picked but not typed yet, an
  // explicit request (`force`) or a refusal for rights asks for it in the
  // dialog — and the answer becomes the connection's choice (ADR-0034).
  const sudoOf = useCallback(
    async (force: boolean, retry: boolean): Promise<SudoChoice | null> => {
      const c = capsRef.current;
      if (!c || c.sudo === 'root' || c.sudo === 'unavailable') return NO_SUDO;
      const entry = useSudoStore.getState().bySession[sessionId];
      const current = toChoice(c.sudo, entry);
      if (current.mode !== 'none') return current;
      if (!force && !retry && entry?.mode !== 'password') return NO_SUDO;
      const answer =
        c.sudo === 'passwordless'
          ? retry
            ? await ask(false, true)
            : ({ mode: 'nonInteractive' } as const)
          : await ask(true, retry);
      if (answer) useSudoStore.getState().set(sessionId, answer);
      return answer;
    },
    [ask, sessionId],
  );

  const sudo = useCallback((force = false) => sudoOf(force, false), [sudoOf]);

  const act = useCallback<SystemRunner['act']>(
    async (run, success) => {
      try {
        const first = await sudo();
        if (!first) return false;
        let out = await runConfirmed((confirmed) => run(first, confirmed));
        if (!out) return false;
        const c = capsRef.current;
        const canRetry = c && c.sudo !== 'unavailable' && c.sudo !== 'root';
        if (!out.ok && out.needsRoot && first.mode === 'none' && canRetry) {
          const again = await sudoOf(true, true);
          if (!again) {
            toast.error(t('sys.needsRoot'));
            return false;
          }
          out = await runConfirmed((confirmed) => run(again, confirmed));
          if (!out) return false;
        }
        if (out.ok) {
          toast.success(success);
          return true;
        }
        toast.error(
          out.message
            ? t('sys.actionFailed', { message: out.message })
            : t('sys.actionFailedCode', { code: out.exitCode ?? '?' }),
        );
        return false;
      } catch (e) {
        toast.error(describeSystemError(e));
        return false;
      }
    },
    [sudo, sudoOf],
  );

  const answer = (v: SudoChoice | null) => {
    prompt?.resolve(v);
    setPrompt(null);
  };
  const dialog = prompt ? (
    <SudoDialog
      password={prompt.password}
      retry={prompt.retry}
      onAnswer={answer}
      user={caps?.user ?? ''}
    />
  ) : null;
  return { sudo, act, dialog };
}

function SudoDialog({
  password,
  retry,
  user,
  onAnswer,
}: {
  password: boolean;
  retry: boolean;
  user: string;
  onAnswer: (sudo: SudoChoice | null) => void;
}) {
  const [value, setValue] = useState('');
  const submit = () => {
    if (!password) return onAnswer({ mode: 'nonInteractive' });
    if (!value) return;
    onAnswer({ mode: 'password', password: value });
  };
  return (
    <Dialog
      open
      width={440}
      title={retry ? t('sys.retryTitle') : t('sys.sudoTitle')}
      description={retry ? t('sys.retryText') : t('sys.sudoText')}
      onClose={() => onAnswer(null)}
      footer={
        <DialogActions
          primary={{
            label: retry ? t('sys.retryRun') : t('confirm.run'),
            disabled: password && !value,
            submit: true,
            form: 'sys-sudo-form',
          }}
          cancel={() => onAnswer(null)}
        />
      }
    >
      <form
        id="sys-sudo-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col gap-3"
      >
        {password ? (
          <Field label={t('sys.sudoPassword', { user })} hint={t('sys.sudoNotStored')}>
            {(id) => (
              <TextInput
                id={id}
                data-autofocus
                type="password"
                autoComplete="off"
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            )}
          </Field>
        ) : (
          <p className="flex items-center gap-2 text-body text-muted-foreground">
            <KeyRound size={16} aria-hidden />
            {t('sys.sudoPasswordless')}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/**
 * A server poll while the view is shown: runs at once, then `intervalMs`
 * after each answer (never two at a time), only while connected. `null`
 * interval — paused (manual refresh only).
 */
// ── s7d: on the shared scheduler (paused while nobody can see it) ──
export function usePoll<T>(
  sessionId: string,
  load: () => Promise<T>,
  intervalMs: number | null,
  key = 'system',
): {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
} {
  return useServerPoll(sessionId, key, load, intervalMs, describeSystemError);
}
// ── end s7d ──

/** The running operation of `command` on this server, to cancel it (ТЗ §13). */
export function useRunningOp(sessionId: string, command: string): string | null {
  return useOperations(
    (s) =>
      Object.values(s.byId).find(
        (o) => o.sessionId === sessionId && o.command === command && isActive(o),
      )?.id ?? null,
  );
}

/**
 * A one-off read that runs when `key` changes and on `reload()`; the
 * previous data stays while it reloads. `load` gets the reload's argument
 * (e.g. «with sudo»); null from it — declined, nothing changes.
 */
export function useLoad<T, A = undefined>(
  key: string,
  load: (arg: A | undefined) => Promise<T | null>,
): {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: (arg?: A) => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [req, setReq] = useState<{ n: number; arg: A | undefined }>({ n: 0, arg: undefined });
  const [done, setDone] = useState(-1);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    let alive = true;
    const once = async () => {
      try {
        const v = await loadRef.current(req.arg);
        if (!alive) return;
        if (v !== null) {
          setData(v);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(describeSystemError(e));
      } finally {
        if (alive) setDone(req.n);
      }
    };
    void once();
    return () => {
      alive = false;
    };
  }, [key, req]);

  return {
    data,
    error,
    loading: done !== req.n,
    reload: (arg?: A) => setReq((r) => ({ n: r.n + 1, arg })),
  };
}
