import { getLocale, t } from '../../shared/i18n';

/**
 * Geometry and scales of the time charts (`TimeChart`): pure, so it is
 * unit-tested. No chart library — a few lines of arithmetic.
 */

/** Series colours, in order: the `--chart-*` tokens (one scheme for every chart). */
export const SERIES_TEXT = ['text-chart-1', 'text-chart-2', 'text-chart-3', 'text-chart-4'];
export const SERIES_BG = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4'];

/** Dash pattern of the n-th series: colour is never the only difference (ТЗ §35). */
export const SERIES_DASH: (string | undefined)[] = [undefined, '5 3', '1 3', '8 3 1 3'];

/**
 * Two samples further apart than this are not joined: the line breaks (the
 * probe paused — hidden window, another view, a host that did not answer)
 * instead of drawing a straight line over minutes nobody measured.
 */
export const MIN_GAP_MS = 10_000;

/** Three median steps, at least `MIN_GAP_MS`: what counts as a hole in `times`. */
export function gapLimit(times: readonly number[]): number {
  const steps: number[] = [];
  for (let i = 1; i < times.length; i += 1) {
    const d = times[i]! - times[i - 1]!;
    if (d > 0) steps.push(d);
  }
  if (steps.length === 0) return MIN_GAP_MS;
  steps.sort((a, b) => a - b);
  const median = steps[Math.floor(steps.length / 2)]!;
  return Math.max(MIN_GAP_MS, 3 * median);
}

/**
 * Index runs of a series that are drawn as one line: a missing value
 * (null) or a hole in time ends a run. A run of one sample is kept — it is
 * drawn as a dot, not dropped.
 */
export function segments(
  values: readonly (number | null | undefined)[],
  times: readonly number[],
  limit = gapLimit(times),
): number[][] {
  const out: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const v = values[i];
    const known = v !== null && v !== undefined && Number.isFinite(v);
    const joined = run.length > 0 && times[i]! - times[run[run.length - 1]!]! <= limit;
    if (!known || !joined) {
      if (run.length) out.push(run);
      run = [];
    }
    if (known) run.push(i);
  }
  if (run.length) out.push(run);
  return out;
}

/** SVG path of the runs: one `M … L …` subpath per run (a single element, updated in place). */
export function linePath(runs: readonly (readonly [number, number])[][]): string {
  return runs
    .filter((r) => r.length >= 2)
    .map((r) => r.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(''))
    .join('');
}

/** The area under each run, down to `base` (the zero line). */
export function areaPath(runs: readonly (readonly [number, number])[][], base: number): string {
  return runs
    .filter((r) => r.length >= 2)
    .map((r) => {
      const first = r[0]!;
      const last = r[r.length - 1]!;
      const line = r.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
      return `${line}L${last[0].toFixed(1)} ${base.toFixed(1)}L${first[0].toFixed(1)} ${base.toFixed(1)}Z`;
    })
    .join('');
}

/**
 * How the value axis scales:
 * - `fixed` — 0…`max` as given (percent: 0…100);
 * - `bytes` — 0…a round number of binary units (bytes per second);
 * - `number` — 0…a round decimal (load average).
 */
export type AxisScale = 'fixed' | 'bytes' | 'number';

/** The smallest of 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10ⁿ that is ≥ `v`: round, little headroom. */
export function niceStep(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v * (1 - 1e-9)) return m * p;
  return 10 * p;
}

/**
 * The axis: its top and the tick values from 0 up, `intervals` equal steps.
 * A round top keeps the labels readable («0 · 512 КБ/с · 1 МБ/с»), never
 * «0 · 37.4 КБ/с».
 */
export function niceAxis(
  max: number,
  intervals: number,
  scale: AxisScale,
): { max: number; ticks: number[] } {
  const n = Math.max(1, Math.round(intervals));
  const top = max > 0 && Number.isFinite(max) ? max : 1;
  let axisMax = top;
  if (scale !== 'fixed') {
    let unit = 1;
    if (scale === 'bytes') {
      while (top / unit >= 1024 && unit < 1024 ** 4) unit *= 1024;
    }
    axisMax = niceStep(top / unit / n) * n * unit;
  }
  return { max: axisMax, ticks: Array.from({ length: n + 1 }, (_, i) => (axisMax * i) / n) };
}

/** «14:05» (or «14:05:12» with seconds) in the interface language. */
export function timeLabel(at: number, seconds = false): string {
  return new Date(at).toLocaleTimeString(getLocale() === 'en' ? 'en-GB' : 'ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: seconds ? '2-digit' : undefined,
  });
}

/** «15 мин», «1 ч», «1 ч 30 мин»: how far back a chart reaches. */
export function spanLabel(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return t('ui3.monitoring.span.min', { n: min });
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? t('ui3.monitoring.span.hm', { h, m }) : t('ui3.monitoring.span.h', { h });
}

/** The index of `times` nearest to `at` (times ascending), or -1 when empty. */
export function nearestIndex(times: readonly number[], at: number): number {
  if (times.length === 0) return -1;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(times[lo - 1]! - at) <= Math.abs(times[lo]! - at)) return lo - 1;
  return lo;
}
