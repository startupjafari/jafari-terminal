import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Info, TriangleAlert } from 'lucide-react';

import { describeError, toIpcError, type IpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ErrorState } from '../../../shared/ui/error-state';
import { Toolbar as KitToolbar } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import { runConfirmed } from '../ConfirmOperation';
import { SudoControl as SharedSudoControl, useSudo } from '../sudo';

// ---- sudo ------------------------------------------------------------------------

/**
 * The capabilities and the current sudo choice of a section's server: the
 * connection's one choice (ADR-0034), shared with every other section.
 */
export function useServer(sessionId: string) {
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  const ensure = useCapabilities((s) => s.ensure);
  useEffect(() => {
    if (!entry) void ensure(sessionId);
  }, [entry, ensure, sessionId]);
  const caps = entry && 'caps' in entry ? entry.caps : undefined;
  const state = useSudo(sessionId);
  return {
    caps,
    sudo: state.choice,
    // A stable key so loaders re-run when the choice changes, not on every render.
    sudoKey: state.key,
    asRoot: state.choice.mode !== 'none' || caps?.sudo === 'root',
  };
}

/** The toolbar control: the shared one (ADR-0034). */
export function SudoControl({ sessionId }: { sessionId: string }) {
  return <SharedSudoControl sudo={useSudo(sessionId)} />;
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

/**
 * The error split for `ErrorState`: what to do (when the code is known) as the
 * message, the server's own words as the technical details.
 */
export function sysErrorParts(e: unknown): { message: string; details?: string } {
  const err = toIpcError(e);
  const hint = HINTS[err.code];
  const said = err.message.trim();
  if (!hint) return { message: describeError(err) };
  return { message: t(hint), details: said && said !== t(hint) ? said : undefined };
}

/** A failed load of a whole view (or an inline one over a list): the kit `ErrorState`. */
export function ErrorPanel({
  error,
  onRetry,
  variant = 'block',
  title = t('sa.loadFailed'),
}: {
  error: unknown;
  onRetry?: () => void;
  variant?: 'block' | 'inline';
  title?: string;
}) {
  const { message, details } = sysErrorParts(error);
  return (
    <ErrorState
      variant={variant}
      title={title}
      message={message}
      details={details}
      onRetry={onRetry}
      retryLabel={t('sa.retry')}
      className={variant === 'inline' ? 'shrink-0' : undefined}
    />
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

/**
 * The section's secondary bar: the kit `Toolbar` (one height and padding everywhere).
 * `bordered={false}` inside a `Panel`'s toolbar slot (the panel draws the rule).
 */
export function Toolbar({
  label,
  children,
  className,
  bordered,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  bordered?: boolean;
}) {
  return (
    <KitToolbar label={label} className={className} bordered={bordered}>
      {children}
    </KitToolbar>
  );
}

export function Detail({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 text-body">
      <dt className="w-32 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="min-w-0 flex-1 break-words select-text">{children}</dd>
    </div>
  );
}

/** A one-line note over a view: why something is missing, or a warning (icon + text). */
export function Notice({
  children,
  tone = 'muted',
  className,
}: {
  children: ReactNode;
  tone?: 'muted' | 'warn';
  className?: string;
}) {
  const Icon = tone === 'warn' ? TriangleAlert : Info;
  return (
    <p
      role={tone === 'warn' ? 'note' : undefined}
      className={cn(
        'flex items-start gap-2 rounded-lg border px-3 py-2 text-body',
        tone === 'warn'
          ? 'border-warning/30 bg-warning/10'
          : 'border-border bg-card text-muted-foreground',
        className,
      )}
    >
      <Icon
        aria-hidden
        className={cn(
          'mt-0.5 size-(--icon) shrink-0',
          tone === 'warn' ? 'text-warning' : 'text-muted-foreground',
        )}
      />
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

/** Groups whose members may usually administer the system (sudo/wheel/admin). */
export const ADMIN_GROUPS: readonly string[] = ['sudo', 'wheel', 'admin'];

/** The admin groups a user is in (primary or supplementary) — a fact, not a verdict on rights. */
export function adminGroupsOf(u: { group: string | null; groups: readonly string[] }): string[] {
  const all = new Set([...(u.group ? [u.group] : []), ...u.groups]);
  return ADMIN_GROUPS.filter((g) => all.has(g));
}

/** KiB → «1.2 МБ». */
export function formatSize(kib: number | null | undefined): string {
  if (kib === null || kib === undefined) return '';
  if (kib < 1024) return `${kib} KiB`;
  if (kib < 1024 * 1024) return `${(kib / 1024).toFixed(1)} MiB`;
  return `${(kib / 1024 / 1024).toFixed(2)} GiB`;
}
