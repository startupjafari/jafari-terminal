import type { ReactNode } from 'react';
import { AlertTriangle, PlugZap } from 'lucide-react';

import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { TONE_BG, TONE_CLASS } from '../../metrics/chips';
import { level } from '../../metrics/format';

/** Shared pieces of the system tools' screens (one look across §8, §9, §13). */

export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
      {children}
    </div>
  );
}

export function NotConnected() {
  return (
    <div className="flex h-full p-4">
      <EmptyState
        icon={<PlugZap size={24} />}
        title={t('caps.notConnected')}
        description={t('caps.notConnectedHint')}
      />
    </div>
  );
}

/** A failed poll: the last data stays on screen under it. */
export function ErrorLine({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-sm text-destructive"
    >
      <AlertTriangle size={16} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{text}</span>
      {action}
    </div>
  );
}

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
        'flex items-start gap-2 rounded-md px-3 py-2 text-xs',
        tone === 'warn' ? 'bg-warning/15' : 'bg-muted text-muted-foreground',
      )}
    >
      {tone === 'warn' && <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />}
      <span className="min-w-0">{children}</span>
    </p>
  );
}

const DOT: Record<'ok' | 'warn' | 'crit' | 'none', string> = {
  ok: TONE_BG.ok,
  warn: TONE_BG.warn,
  crit: TONE_BG.crit,
  none: 'bg-muted-foreground/40',
};

/** A state word with a coloured dot. */
export function StateText({
  tone,
  children,
}: {
  tone: 'ok' | 'warn' | 'crit' | 'none';
  children: ReactNode;
}) {
  return (
    <span
      className={cn('inline-flex min-w-0 items-center gap-1.5', tone === 'crit' && TONE_CLASS.crit)}
    >
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[tone])} />
      <span className="truncate">{children}</span>
    </span>
  );
}

/** A horizontal usage bar (ТЗ §13 «горизонтальные индикаторы»). */
export function Meter({
  pct,
  label,
  className,
}: {
  pct: number | null;
  label: string;
  className?: string;
}) {
  const v = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const tone = level(pct);
  return (
    <div
      className={cn('h-2 overflow-hidden rounded-full bg-muted', className)}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v)}
    >
      <div
        className={cn(
          'h-full rounded-full',
          tone === 'ok' || tone === 'none' ? 'bg-chart-1' : TONE_BG[tone],
        )}
        style={{ width: `${v}%` }}
      />
    </div>
  );
}

/** Label/value rows of a details panel. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Panel({
  title,
  actions,
  children,
  className,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 text-sm',
        className,
      )}
    >
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h4>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Seconds of the server's clock as a local date and time. */
export function dateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString();
}
