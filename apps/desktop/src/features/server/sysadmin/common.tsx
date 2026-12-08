import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { CircleSlash, RefreshCw, ShieldCheck } from 'lucide-react';
import type {
  ServerCapabilities,
  SysadminSudoInput as SudoInput,
} from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { describeError, toIpcError, type IpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import { runConfirmed } from '../ConfirmOperation';

// ---- sudo ------------------------------------------------------------------------

interface SudoChoice {
  enabled: boolean;
  /** Typed for this connection, kept in memory only (never stored). */
  password: string;
}

interface SudoState {
  bySession: Record<string, SudoChoice>;
  set: (sessionId: string, choice: Partial<SudoChoice>) => void;
}

/**
 * The sections' «run as root» choice, per connection: off by default (ТЗ
 * §26 — sudo only when asked for). Shared by Users, Scheduler and Packages.
 */
export const useSudo = create<SudoState>((set) => ({
  bySession: {},
  set: (sessionId, choice) =>
    set((s) => ({
      bySession: {
        ...s.bySession,
        [sessionId]: { enabled: false, password: '', ...s.bySession[sessionId], ...choice },
      },
    })),
}));

/** What one call sends: none, `sudo -n`, or `sudo -S` with the password. */
export function sudoInput(caps: ServerCapabilities | undefined, choice?: SudoChoice): SudoInput {
  if (!caps || !choice?.enabled || caps.sudo === 'root' || caps.sudo === 'unavailable') {
    return { mode: 'none', password: null };
  }
  if (caps.sudo === 'passwordless') return { mode: 'nonInteractive', password: null };
  return { mode: 'password', password: choice.password };
}

/** The capabilities and the current sudo input of a section's server. */
export function useServer(sessionId: string) {
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  const ensure = useCapabilities((s) => s.ensure);
  useEffect(() => {
    if (!entry) void ensure(sessionId);
  }, [entry, ensure, sessionId]);
  const caps = entry && 'caps' in entry ? entry.caps : undefined;
  const choice = useSudo((s) => s.bySession[sessionId]);
  const sudo = sudoInput(caps, choice);
  // A stable key so loaders re-run when the choice changes, not on every render.
  const sudoKey = `${sudo.mode}:${sudo.password ? 'p' : ''}`;
  return { caps, sudo, sudoKey, asRoot: sudo.mode !== 'none' || caps?.sudo === 'root' };
}

/** The toolbar switch: «через sudo», with the password field when needed. */
export function SudoControl({ sessionId }: { sessionId: string }) {
  const { caps } = useServer(sessionId);
  const choice = useSudo((s) => s.bySession[sessionId]);
  const set = useSudo((s) => s.set);
  if (!caps || caps.sudo === 'unavailable') return null;
  if (caps.sudo === 'root') {
    return (
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <ShieldCheck size={16} aria-hidden />
        {t('sa.isRoot')}
      </span>
    );
  }
  const enabled = choice?.enabled ?? false;
  return (
    <div className="flex items-center gap-2">
      <label className="flex items-center gap-2 text-sm" title={t('sa.sudoHint')}>
        <ToggleSwitch
          checked={enabled}
          onChange={(v) => set(sessionId, { enabled: v })}
          label={t('sa.sudo')}
        />
        {t('sa.sudo')}
      </label>
      {enabled && caps.sudo === 'password' && (
        <Input
          type="password"
          size="sm"
          className="w-40"
          autoComplete="off"
          aria-label={t('sa.sudoPassword')}
          placeholder={t('sa.sudoPassword')}
          value={choice?.password ?? ''}
          onChange={(e) => set(sessionId, { password: e.target.value })}
        />
      )}
    </div>
  );
}

// ---- loading -----------------------------------------------------------------------

export type Loaded<T> =
  | { status: 'loading'; data?: T }
  | { status: 'ready'; data: T }
  | { status: 'error'; data?: T; error: IpcError };

/**
 * Loads `load()` whenever `key` changes (and on `reload`); an answer that
 * comes after a newer request, or after unmount, is dropped. The previous
 * data stays while reloading so lists do not blink.
 */
export function useRemote<T>(key: string | null, load: () => Promise<T>) {
  const [state, setState] = useState<Loaded<T>>({ status: 'loading' });
  const gen = useRef(0);
  const loader = useRef(load);
  loader.current = load;
  const reload = useCallback(async () => {
    const g = ++gen.current;
    setState((s) => ({ status: 'loading', data: s.data }));
    try {
      const data = await loader.current();
      if (g === gen.current) setState({ status: 'ready', data });
    } catch (e) {
      if (g === gen.current)
        setState((s) => ({ status: 'error', data: s.data, error: toIpcError(e) }));
    }
  }, []);
  useEffect(() => {
    if (key === null) return;
    void reload();
    const generation = gen;
    return () => {
      generation.current++;
    };
  }, [key, reload]);
  return { ...state, reload };
}

// ---- errors and actions ------------------------------------------------------------------

const HINTS: Record<string, MessageKey> = {
  'sysadmin.permission_denied': 'sa.err.permission',
  'sysadmin.missing_tool': 'sa.err.missingTool',
  'remote.sudo_denied': 'sa.err.sudoDenied',
  'remote.timeout': 'sa.err.timeout',
  'remote.cancelled': 'sa.err.cancelled',
  'remote.not_ssh': 'sa.err.notSsh',
  not_found: 'sa.err.disconnected',
  'pkg.partial_upgrade': 'sa.err.partialUpgrade',
  'sysadmin.cron_stdin': 'sa.err.cronStdin',
};

/** The error in the UI language, with what to do about it when we know. */
export function describeSysError(e: unknown): string {
  const err = toIpcError(e);
  const hint = HINTS[err.code];
  if (!hint) return describeError(err);
  const said = err.message.trim();
  return said && err.code.startsWith('sysadmin.') ? `${t(hint)}\n${said}` : t(hint);
}

export function ErrorPanel({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="flex p-4">
      <EmptyState
        // whitespace is inherited: the code hint and the server's words on separate lines
        className="whitespace-pre-wrap"
        icon={<CircleSlash size={24} />}
        title={t('sa.loadFailed')}
        description={describeSysError(error)}
        action={
          onRetry && (
            <Button icon={<RefreshCw size={16} />} onClick={onRetry}>
              {t('sa.retry')}
            </Button>
          )
        }
      />
    </div>
  );
}

/**
 * Runs a server action through the confirmation (ТЗ §26) and reports the
 * outcome: `null` when the user declined or it failed (a toast says why).
 */
export async function runAction<T>(
  run: (confirmed: boolean) => Promise<T>,
  done?: string,
): Promise<T | null> {
  try {
    const r = await runConfirmed(run);
    if (r !== null && done) toast.success(done);
    return r;
  } catch (e) {
    toast.error(describeSysError(e));
    return null;
  }
}

// ---- layout bits ---------------------------------------------------------------------------

export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2 border-b border-border px-4 py-2',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Detail({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 text-sm">
      <dt className="w-36 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="min-w-0 flex-1 break-words">{children}</dd>
    </div>
  );
}

export function Notice({
  children,
  tone = 'muted',
}: {
  children: ReactNode;
  tone?: 'muted' | 'warn';
}) {
  return (
    <p
      className={cn(
        'rounded-md p-2 text-sm',
        tone === 'warn' ? 'bg-warning/15' : 'bg-muted text-muted-foreground',
      )}
    >
      {children}
    </p>
  );
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

/** KiB → «1.2 МБ». */
export function formatSize(kib: number | null | undefined): string {
  if (kib === null || kib === undefined) return '';
  if (kib < 1024) return `${kib} KiB`;
  if (kib < 1024 * 1024) return `${(kib / 1024).toFixed(1)} MiB`;
  return `${(kib / 1024 / 1024).toFixed(2)} GiB`;
}
