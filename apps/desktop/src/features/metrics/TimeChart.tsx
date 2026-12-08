import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ChartStat } from '../../shared/ui/chart-card';
import {
  areaPath,
  linePath,
  nearestIndex,
  niceAxis,
  segments,
  SERIES_DASH,
  SERIES_TEXT,
  spanLabel,
  timeLabel,
  type AxisScale,
} from './chart';
import { seriesStats, TONE_CLASS, type ChartSpec } from './chips';
import type { Freshness } from './format';

/** «14:03:12 · 23%», «14:03:12 · ↓ приём 1.2 МБ/с · ↑ отдача 80 КБ/с». */
export function readout(spec: ChartSpec, i: number, at: number): string {
  const one = spec.series.length === 1;
  const values = spec.series.map((s) => {
    const v = spec.fmt(s.values[i] ?? null);
    return one ? v : `${s.label} ${v}`;
  });
  return [timeLabel(at, true), ...values].join(' · ');
}

/** «15 мин», «1 ч», «1 ч 30 мин»: how far back a chart reaches. */
export const windowLabel = spanLabel;

/** Size of the plot before it is measured (tests, the first frame). */
const FALLBACK_W = 376;
/** Room above the top tick, px: the top line and its label are not cut. */
const PAD_TOP = 6;

/** The element's size in px, following resizes (no re-render when it did not change). */
function useSize(ref: RefObject<HTMLElement | null>, fallbackH: number) {
  const [size, setSize] = useState({ w: FALLBACK_W, h: fallbackH });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w <= 0 || h <= 0) return;
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** A short line in the series' colour and dash: the legend's and tooltip's key. */
function Swatch({ i }: { i: number }) {
  return (
    <svg aria-hidden viewBox="0 0 16 8" className={cn('h-2 w-4 shrink-0', SERIES_TEXT[i])}>
      <line
        x1={0}
        x2={16}
        y1={4}
        y2={4}
        stroke="currentColor"
        strokeWidth={2}
        strokeDasharray={SERIES_DASH[i]}
      />
    </svg>
  );
}

/**
 * A metric over time (the status bar's popover, the server Overview): one to
 * four series on one value axis, newest at the right edge of `windowMs`.
 *
 * - Axes: value ticks with units at the left (round numbers), times below.
 * - One colour scheme: the n-th series is `--chart-n` with its own dash.
 * - Gaps stay gaps: a missing value or a hole in time breaks the line; a
 *   lone sample is a dot. Nothing is interpolated or invented.
 * - Crosshair and tooltip under the pointer; ←/→ walk the samples from the
 *   keyboard, Esc leaves.
 * - Legend: current, min and max of each series over the window.
 * - Drawn in pixels of the measured box and updated in place (one path per
 *   series, stable keys): no remount, no flicker on a new sample.
 */
export function TimeChart({
  spec,
  times,
  windowMs,
  fresh,
  hover,
  onHover,
  height = 96,
  fill = false,
  scale = 'fixed',
  axes = true,
  legend = true,
}: {
  spec: ChartSpec;
  /** Time of each value (ms), oldest first; the series' values align with it. */
  times: readonly number[];
  windowMs: number;
  fresh: Freshness | null;
  hover: number | null;
  onHover: (i: number | null) => void;
  /** Plot height, px (ignored with `fill`). */
  height?: number;
  /** Fill the parent's height (a ChartCard body): the plot takes what the legend leaves. */
  fill?: boolean;
  /** How the value axis is rounded: `fixed` keeps `spec.max` (percent). */
  scale?: AxisScale;
  /** Value and time labels. */
  axes?: boolean;
  /** Current / min / max per series under the plot. */
  legend?: boolean;
}) {
  const plotRef = useRef<HTMLDivElement>(null);
  const { w: W, h: measuredH } = useSize(plotRef, height);
  const H = fill ? measuredH : height;
  const end = times[times.length - 1] ?? 0;
  const start = end - windowMs;
  const span = spanLabel(windowMs);
  const ticksWanted = H >= 140 ? 4 : 2;
  const axis = niceAxis(spec.max, ticksWanted, scale);
  const top = axis.max;
  const x = (at: number) => ((at - start) / windowMs) * W;
  const y = (v: number) => PAD_TOP + (1 - Math.min(Math.max(v, 0), top) / top) * (H - PAD_TOP - 1);
  const enough = times.length >= 2;
  const single = spec.series.length === 1;
  const inWindow = (i: number) => times[i]! >= start;

  const runsOf = (values: readonly (number | null)[]) =>
    segments(
      values.map((v, i) => (inWindow(i) ? v : null)),
      times,
    ).map((run) => run.map((i): [number, number] => [x(times[i]!), y(values[i]!)]));

  const tickLabels = axis.ticks.map((v) => spec.fmt(v));
  const gutterCh = Math.max(3, ...tickLabels.map((l) => l.length)) + 0.5;

  const hovered = hover !== null && times[hover] !== undefined && inWindow(hover) ? hover : null;
  const hx = hovered === null ? 0 : x(times[hovered]!);

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!enough) return;
    const r = e.currentTarget.getBoundingClientRect();
    const at = start + ((e.clientX - r.left) / Math.max(1, r.width)) * windowMs;
    const i = nearestIndex(times, at);
    onHover(i >= 0 && inWindow(i) ? i : null);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!enough) return;
    const first = times.findIndex((at) => at >= start);
    const last = times.length - 1;
    let next: number;
    if (e.key === 'ArrowLeft') next = Math.max(first, (hovered ?? last + 1) - 1);
    else if (e.key === 'ArrowRight') next = Math.min(last, (hovered ?? last - 1) + 1);
    else if (e.key === 'Home') next = first;
    else if (e.key === 'End') next = last;
    else if (e.key === 'Escape' && hovered !== null) {
      e.preventDefault();
      onHover(null);
      return;
    } else return;
    e.preventDefault();
    onHover(next);
  };

  const label = t('ui3.monitoring.chart.aria', {
    series: spec.series.map((s) => s.label).join(', '),
    span,
  });

  return (
    <div
      data-slot="time-chart"
      className={cn('flex min-w-0 flex-col gap-1', fill && 'absolute inset-0')}
    >
      <div className={cn('flex min-w-0 gap-1', fill && 'min-h-0 flex-1')}>
        {axes && (
          <div
            aria-hidden
            className="relative shrink-0 text-caption text-muted-foreground tabular-nums"
            style={{ width: `${gutterCh}ch`, height: fill ? undefined : H }}
          >
            {axis.ticks.map((v, i) => (
              <span
                key={i}
                className="absolute right-0 -translate-y-1/2 leading-none whitespace-nowrap"
                style={{ top: y(v) }}
              >
                {tickLabels[i]}
              </span>
            ))}
          </div>
        )}
        <div
          ref={plotRef}
          role="img"
          tabIndex={enough ? 0 : -1}
          aria-label={`${label}. ${t('ui3.monitoring.chart.keys')}`}
          className="relative min-w-0 flex-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          style={fill ? undefined : { height: H }}
          onPointerMove={onMove}
          onPointerLeave={() => onHover(null)}
          onKeyDown={onKey}
          onBlur={() => onHover(null)}
        >
          <svg
            aria-hidden
            width={W}
            height={H}
            viewBox={`0 0 ${W} ${H}`}
            className="absolute inset-0 block overflow-visible"
          >
            {axis.ticks.map((v, i) => (
              <line
                key={`g${i}`}
                x1={0}
                x2={W}
                y1={Math.round(y(v)) + 0.5}
                y2={Math.round(y(v)) + 0.5}
                className={i === 0 ? 'stroke-border' : 'stroke-border/50'}
              />
            ))}
            {spec.thresholds
              .filter((th) => th > 0 && th < top)
              .map((th, i) => (
                <line
                  key={`t${i}`}
                  x1={0}
                  x2={W}
                  y1={y(th)}
                  y2={y(th)}
                  className="stroke-muted-foreground/40"
                  strokeDasharray="2 4"
                />
              ))}
            {enough &&
              spec.series.map((s, si) => {
                const runs = runsOf(s.values);
                return (
                  <g key={si} className={SERIES_TEXT[si]}>
                    {single && (
                      <path
                        d={areaPath(runs, H - 1)}
                        fill="currentColor"
                        fillOpacity={0.12}
                        stroke="none"
                      />
                    )}
                    <path
                      d={linePath(runs)}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      strokeDasharray={SERIES_DASH[si]}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                    {runs
                      .filter((r) => r.length === 1)
                      .map((r, i) => (
                        <circle key={i} cx={r[0]![0]} cy={r[0]![1]} r={2} fill="currentColor" />
                      ))}
                  </g>
                );
              })}
            {hovered !== null && (
              <g>
                <line
                  x1={hx}
                  x2={hx}
                  y1={0}
                  y2={H}
                  className="stroke-muted-foreground/70"
                  strokeDasharray="3 3"
                />
                {spec.series.map((s, si) => {
                  const v = s.values[hovered];
                  return v === null || v === undefined ? null : (
                    <circle
                      key={si}
                      cx={hx}
                      cy={y(v)}
                      r={3.5}
                      className={cn(SERIES_TEXT[si], 'stroke-card')}
                      fill="currentColor"
                      strokeWidth={1.5}
                    />
                  );
                })}
              </g>
            )}
          </svg>
          {hovered !== null && (
            <div
              aria-live="polite"
              className={cn(
                'pointer-events-none absolute top-1 z-10 flex flex-col gap-0.5 rounded-lg border border-border bg-popover px-2 py-1 text-caption whitespace-nowrap',
              )}
              style={hx > W / 2 ? { right: W - hx + 8 } : { left: hx + 8 }}
            >
              <span className="text-muted-foreground tabular-nums">
                {timeLabel(times[hovered]!, true)}
              </span>
              {spec.series.map((s, si) => {
                const v = s.values[hovered] ?? null;
                return (
                  <span key={si} className="flex items-center gap-2">
                    <Swatch i={si} />
                    <span className="text-muted-foreground">{s.label}</span>
                    <span className="ml-auto pl-2 text-foreground tabular-nums">
                      {v === null ? t('ui3.monitoring.chart.noValue') : spec.fmt(v)}
                    </span>
                  </span>
                );
              })}
            </div>
          )}
          {!enough && (
            <div className="absolute inset-0 grid place-items-center text-caption text-muted-foreground">
              {t('ui3.monitoring.chart.collecting')}
            </div>
          )}
        </div>
      </div>
      {axes && (
        <div
          aria-hidden
          className="flex min-w-0 items-center justify-between gap-2 text-caption text-muted-foreground tabular-nums"
          style={{ paddingLeft: `calc(${gutterCh}ch + var(--s-1))` }}
        >
          <span>{enough ? timeLabel(start) : `−${span}`}</span>
          {enough && <span className="truncate">{timeLabel(start + windowMs / 2)}</span>}
          <span className={cn('truncate', fresh?.stale && TONE_CLASS.warn)}>
            {fresh ? fresh.text : enough ? timeLabel(end) : t('ui3.monitoring.chart.now')}
          </span>
        </div>
      )}
      {legend && (
        <ul
          aria-label={t('ui3.monitoring.chart.legend', { span })}
          className="flex min-w-0 flex-col gap-0.5"
        >
          {spec.series.map((s, si) => {
            const st = seriesStats(
              s.values.map((v, i) => (times[i] !== undefined && inWindow(i) ? v : null)),
            );
            const show = (v: number | null) => (v === null ? null : spec.fmt(v));
            // «Now» is the newest sample's value: a failed last probe reads «—», not an older value.
            const now = enough || times.length === 1 ? (s.values[times.length - 1] ?? null) : null;
            return (
              <li key={si} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                <span className="flex min-w-0 flex-1 items-center gap-2 text-caption text-muted-foreground">
                  <Swatch i={si} />
                  <span className="truncate">{s.label}</span>
                </span>
                <ChartStat label={t('ui3.monitoring.chart.now')} value={show(now)} />
                <ChartStat label={t('ui3.monitoring.chart.min')} value={show(st.min)} />
                <ChartStat label={t('ui3.monitoring.chart.max')} value={show(st.max)} />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
