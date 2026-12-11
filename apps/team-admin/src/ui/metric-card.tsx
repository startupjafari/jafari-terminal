import type { ReactNode } from 'react';

import { MetricTile, isMissing, type MetricTone } from './metric-tile';

export { isMissing };
export type { MetricTone };

export interface MetricCardProps {
  /** What is measured, one line. */
  label: ReactNode;
  /** The number (formatted by `format`) or ready text; missing → «—». */
  value: number | string | null | undefined;
  /** Unit after the value, smaller. */
  unit?: ReactNode;
  /** Formats a number value (default: as is). */
  format?: (n: number) => string;
  /** Second line: context or the reason of «—». */
  secondary?: ReactNode;
  /** Value colour; pair it with words in `secondary` — colour alone is not a signal. */
  tone?: Exclude<MetricTone, 'info'>;
  /** Makes the whole card a button (opens details). */
  onClick?: () => void;
  className?: string;
}

/**
 * The earlier KPI card API, kept so screens written against it compile: it renders a
 * `MetricTile` (no icon chip, the tone on the number). New code uses `MetricTile` with
 * an icon inside a `StatGrid`.
 */
export function MetricCard({
  label,
  value,
  unit,
  format,
  secondary,
  tone = 'default',
  onClick,
  className,
}: MetricCardProps) {
  const shown = typeof value === 'number' && format && !isMissing(value) ? format(value) : value;
  return (
    <MetricTile
      label={label}
      value={shown}
      unit={unit}
      valueTone={tone}
      hint={secondary ?? ''}
      onClick={onClick}
      className={className}
    />
  );
}
