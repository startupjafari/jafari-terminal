import type { ReactNode } from 'react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { ControlSizeProvider } from './control-size-context';

export type MetricTone = 'default' | 'success' | 'warning' | 'danger';

const VALUE_TONE: Record<MetricTone, string> = {
  default: 'text-foreground',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
};

/** `null`, `undefined`, NaN and '' are «no data» — shown as «—», never as 0. */
export function isMissing(value: unknown): value is null | undefined {
  return (
    value === null ||
    value === undefined ||
    value === '' ||
    (typeof value === 'number' && !Number.isFinite(value))
  );
}

export interface MetricCardProps {
  /** What is measured («Загрузка CPU»), one line. */
  label: ReactNode;
  /** The number (formatted by `format`) or ready text; missing → «—». */
  value: number | string | null | undefined;
  /** Unit after the value, smaller («%», «ГБ», «мс»); hidden when the value is missing. */
  unit?: ReactNode;
  /** Formats a number value (default: as is). */
  format?: (n: number) => string;
  /** Second line: context or the reason of «—» («нет доступа к /proc»). */
  secondary?: ReactNode;
  /** Icon before the label (16 px). */
  icon?: ReactNode;
  /** Value colour; pair it with words in `secondary` — colour alone is not a signal. */
  tone?: MetricTone;
  /** A small chart under the value (Sparkline), fills the card's width, ≤ 24 px tall. */
  sparkline?: ReactNode;
  /** Right side of the label row (a small IconButton, a StatusIndicator). */
  action?: ReactNode;
  /** Value width in characters, so live numbers do not jump (default 6). */
  valueChars?: number;
  /** Makes the whole card a button (opens details). */
  onClick?: () => void;
  className?: string;
}

/**
 * A compact KPI tile: label row, value with unit (tabular figures, fixed width),
 * an optional secondary line and sparkline. Surface: `bg-card`, 1 px border, `--r-lg`,
 * padding 12 px — a tile, not a marketing card. Put tiles into a grid
 * (`grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2`).
 */
export function MetricCard({
  label,
  value,
  unit,
  format,
  secondary,
  icon,
  tone = 'default',
  sparkline,
  action,
  valueChars = 6,
  onClick,
  className,
}: MetricCardProps) {
  const missing = isMissing(value);
  const shown = missing ? '—' : typeof value === 'number' && format ? format(value) : value;
  const Root = onClick ? 'button' : 'div';
  return (
    <Root
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      data-slot="metric-card"
      data-missing={missing || undefined}
      className={cn(
        // The surface of every card (Panel, Card, ChartCard): `bg-card`, a 1 px ring (no
        // room taken), `--r-lg`; 12 px padding (`--panel-pad`).
        'flex min-w-0 flex-col gap-1 rounded-xl bg-card p-(--panel-pad) text-left ring-1 ring-border',
        onClick && 'hover:bg-accent',
        className,
      )}
    >
      <div className="flex min-h-(--h-xs) min-w-0 items-center gap-2 text-caption text-muted-foreground">
        {icon && <span className="flex shrink-0 [&_svg]:size-(--icon)">{icon}</span>}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {action !== undefined && <ControlSizeProvider size="sm">{action}</ControlSizeProvider>}
      </div>
      <div className="flex min-w-0 items-baseline gap-1">
        <span
          className={cn(
            'truncate text-title tabular-nums',
            missing ? 'text-subtle-foreground' : VALUE_TONE[tone],
          )}
          style={{ minWidth: `${valueChars}ch` }}
          aria-label={missing ? t('ui.value.unknown') : undefined}
        >
          {shown}
        </span>
        {!missing && unit && (
          <span className="shrink-0 text-caption text-muted-foreground">{unit}</span>
        )}
      </div>
      {secondary && (
        <div className="min-w-0 truncate text-caption text-muted-foreground">{secondary}</div>
      )}
      {sparkline && <div className="h-6 min-w-0">{sparkline}</div>}
    </Root>
  );
}
