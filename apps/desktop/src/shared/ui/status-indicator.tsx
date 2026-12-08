import type { ReactNode } from 'react';

import { t, type MessageKey } from '../i18n';
import { cn } from '../lib/utils';

export type Status = 'ok' | 'warning' | 'error' | 'unknown' | 'connecting' | 'stopped';

/** Colour AND shape per state: colour is never the only signal (colour blindness, greyscale). */
const MARK: Record<Status, string> = {
  // Filled circle.
  ok: 'rounded-full bg-success',
  // Filled diamond.
  warning: 'rotate-45 scale-90 rounded-[1px] bg-warning',
  // Filled square.
  error: 'rounded-[1px] bg-destructive',
  // Hollow circle.
  unknown: 'rounded-full border-[1.5px] border-subtle-foreground',
  // Hollow circle in the accent, slowly pulsing (a live process, not decoration).
  connecting: 'animate-pulse rounded-full border-[1.5px] border-primary',
  // Hollow square.
  stopped: 'rounded-[1px] border-[1.5px] border-muted-foreground',
};

const TEXT: Record<Status, string> = {
  ok: 'text-success',
  warning: 'text-warning',
  error: 'text-destructive',
  unknown: 'text-muted-foreground',
  connecting: 'text-muted-foreground',
  stopped: 'text-muted-foreground',
};

const DEFAULT_LABEL: Record<Status, MessageKey> = {
  ok: 'ui.status.ok',
  warning: 'ui.status.warning',
  error: 'ui.status.error',
  unknown: 'ui.status.unknown',
  connecting: 'ui.status.connecting',
  stopped: 'ui.status.stopped',
};

/** The state's default wording («В норме», «Нет данных»…), for tooltips and table cells. */
export function statusLabel(status: Status): string {
  return t(DEFAULT_LABEL[status]);
}

export interface StatusIndicatorProps {
  status: Status;
  /**
   * Visible text next to the mark («Работает», «Exited (1) 2 ч назад»). Leave out for a
   * mark alone — it is then named by `title` (or the state's default wording) for
   * screen readers and in a tooltip.
   */
  label?: ReactNode;
  /** Tooltip / accessible name when there is no visible label. */
  title?: string;
  /** Colour the label in the state's tone (default: the label keeps the text colour). */
  tone?: boolean;
  className?: string;
}

/**
 * A status mark (8 px) with an optional label. Shapes differ by state — circle ok,
 * diamond warning, square error, hollow circle unknown, pulsing ring connecting, hollow
 * square stopped — so the state reads without colour. One line, truncates.
 */
export function StatusIndicator({ status, label, title, tone, className }: StatusIndicatorProps) {
  const name = title ?? statusLabel(status);
  return (
    <span
      data-slot="status-indicator"
      data-status={status}
      role={label ? undefined : 'img'}
      aria-label={label ? undefined : name}
      title={label ? title : name}
      className={cn('inline-flex min-w-0 items-center gap-1.5 align-middle', className)}
    >
      <span aria-hidden className={cn('box-border size-2 shrink-0', MARK[status])} />
      {label && <span className={cn('min-w-0 truncate', tone && TEXT[status])}>{label}</span>}
    </span>
  );
}
