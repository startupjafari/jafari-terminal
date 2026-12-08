import { t } from '../i18n';
import { cn } from '../lib/utils';

export type UsageLevel = 'ok' | 'warning' | 'critical' | 'unknown';

/** Default thresholds, fractions: ≥ 0.7 warning, ≥ 0.9 critical (as metrics/format.ts WARN_PCT/CRIT_PCT). */
export const USAGE_THRESHOLDS: readonly [number, number] = [0.7, 0.9];

/** The level of a 0..1 value; `null`/`undefined`/NaN — unknown (never «0 %»). */
export function usageLevel(
  value: number | null | undefined,
  thresholds: readonly [number, number] = USAGE_THRESHOLDS,
): UsageLevel {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown';
  if (value >= thresholds[1]) return 'critical';
  if (value >= thresholds[0]) return 'warning';
  return 'ok';
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

const FILL: Record<UsageLevel, string> = {
  ok: 'bg-primary',
  warning: 'bg-warning',
  critical: 'bg-destructive',
  unknown: '',
};

/** Percent text: «42 %» (tabular), «—» when unknown. */
export function formatPercent(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${(clamp01(value) * 100).toFixed(digits)} %`;
}

export interface ProgressBarProps {
  /** 0..1; `null` — indeterminate (a sliding segment, «идёт…»). */
  value: number | null;
  /** Accessible name («Загрузка файла»). */
  label: string;
  /** Text for screen readers instead of the percent («3 из 10 файлов»). */
  valueText?: string;
  tone?: 'primary' | 'success' | 'warning' | 'danger';
  className?: string;
}

const TONE: Record<NonNullable<ProgressBarProps['tone']>, string> = {
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
};

/** Progress of an operation (transfer, pull, scan): 4 px track, `role="progressbar"`. */
export function ProgressBar({
  value,
  label,
  valueText,
  tone = 'primary',
  className,
}: ProgressBarProps) {
  const known = value !== null && Number.isFinite(value);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? Math.round(clamp01(value) * 100) : undefined}
      aria-valuetext={valueText}
      data-slot="progress-bar"
      className={cn('relative h-1 w-full min-w-8 overflow-hidden rounded-full bg-muted', className)}
    >
      <div
        className={cn(
          'h-full rounded-full transition-[width] duration-(--motion-control)',
          TONE[tone],
          !known && 'absolute w-1/3 animate-pulse',
        )}
        style={known ? { width: `${clamp01(value) * 100}%` } : undefined}
      />
    </div>
  );
}

export interface UsageBarProps {
  /** Share used, 0..1. `null`/`undefined` — unknown: empty hatched track and «—», never 0 %. */
  value: number | null | undefined;
  /** Accessible name («Диск /», «Память»). */
  label: string;
  /** [warning, critical] as fractions; default [0.7, 0.9]. */
  thresholds?: readonly [number, number];
  /** Show the percent next to the bar (fixed width, tabular figures). */
  showValue?: boolean;
  /** Text after the bar instead of the percent («12 / 32 ГБ»). */
  valueText?: string;
  /**
   * `block` (default) — a 6 px bar on its own line (cards, panels);
   * `inline` — a 4 px bar for a table cell or a sidebar row, value text at its right.
   */
  variant?: 'block' | 'inline';
  className?: string;
}

/**
 * How full a resource is (disk, memory, CPU, quota): `role="meter"`, the fill turns
 * warning at 70 % and critical at 90 % (or `thresholds`). The level is also in
 * `data-level` and in the value text, so colour is not the only signal. Unknown — «—»
 * with «нет данных» for screen readers.
 */
export function UsageBar({
  value,
  label,
  thresholds = USAGE_THRESHOLDS,
  showValue = false,
  valueText,
  variant = 'block',
  className,
}: UsageBarProps) {
  const level = usageLevel(value, thresholds);
  const known = level !== 'unknown';
  const text = valueText ?? formatPercent(value);
  return (
    <div
      data-slot="usage-bar"
      data-level={level}
      className={cn('flex min-w-0 items-center gap-2', className)}
    >
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.round(clamp01(value!) * 100) : undefined}
        aria-valuetext={known ? text : t('ui.value.unknown')}
        className={cn(
          'relative min-w-8 flex-1 overflow-hidden rounded-full bg-muted',
          variant === 'inline' ? 'h-1' : 'h-1.5',
          !known &&
            'bg-[repeating-linear-gradient(135deg,var(--muted)_0_4px,transparent_4px_8px)] ring-1 ring-border ring-inset',
        )}
      >
        {known && (
          <div
            className={cn('h-full rounded-full', FILL[level])}
            style={{ width: `${clamp01(value!) * 100}%` }}
          />
        )}
      </div>
      {(showValue || valueText) && (
        <span
          className={cn(
            'shrink-0 text-right text-caption tabular-nums',
            !valueText && 'w-[5ch]',
            level === 'critical' ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {known ? text : '—'}
        </span>
      )}
    </div>
  );
}
