import type { ReactNode } from 'react';
import { AlertTriangle, PlugZap } from 'lucide-react';

import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';

/**
 * Shared pieces of the system tools' screens (one look across Services, Processes and
 * Disks). Bars, toolbars, splitters, status marks and empty/error/loading states come
 * from the design system (`shared/ui/*`, docs/design/COMPONENTS.md); only what has no
 * primitive lives here.
 */

export function NotConnected() {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <EmptyState
        icon={<PlugZap />}
        title={t('caps.notConnected')}
        description={t('caps.notConnectedHint')}
      />
    </div>
  );
}

/**
 * A failed load or poll as one inline row (the last data stays on screen under it):
 * the design system's `ErrorState` in its inline variant.
 */
export function ErrorLine({
  text,
  action,
  className,
}: {
  text: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <ErrorState
      variant="inline"
      title={text}
      actions={action}
      className={cn('shrink-0 rounded-none border-x-0 border-t-0', className)}
    />
  );
}

/**
 * A short explanation next to data (what a number means, why something is missing).
 * Not an empty or error state: those are `EmptyState` / `ErrorState`.
 */
export function Note({
  tone = 'muted',
  children,
}: {
  tone?: 'muted' | 'warn';
  children: ReactNode;
}) {
  return (
    <p
      className={cn(
        'flex items-start gap-2 rounded-lg px-3 py-2 text-caption',
        tone === 'warn' ? 'bg-warning/15' : 'bg-muted text-muted-foreground',
      )}
    >
      {tone === 'warn' && (
        <AlertTriangle className="mt-0.5 size-(--icon-sm) shrink-0 text-warning" aria-hidden />
      )}
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/** The system tools' four tones as the design system's status shapes. */
export type Tone = 'ok' | 'warn' | 'crit' | 'none';
const STATUS: Record<Tone, Status> = {
  ok: 'ok',
  warn: 'warning',
  crit: 'error',
  none: 'stopped',
};

/** A state word with its status mark (shape + colour, never colour alone). */
export function StateText({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <StatusIndicator
      status={STATUS[tone]}
      tone={tone === 'crit'}
      label={children}
      className="min-w-0"
    />
  );
}

/** Label/value rows of a details panel. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-caption">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A row of counters under a toolbar (`N процессов · M работает`), caption size. */
export function SummaryBar({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-(--h-xs) shrink-0 items-center gap-4 overflow-hidden border-b border-border px-(--pad-x) text-caption whitespace-nowrap text-muted-foreground tabular-nums">
      {children}
    </div>
  );
}

/** Seconds of the server's clock as a local date and time. */
export function dateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString();
}
