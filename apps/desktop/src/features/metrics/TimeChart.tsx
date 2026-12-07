import type { PointerEvent as ReactPointerEvent } from 'react';

import { cn } from '../../shared/lib/utils';
import { seriesStats, splitRuns, svgPoints, TONE_CLASS, type ChartSpec } from './chips';
import type { Freshness } from './format';

/** «14:03:12 · 23%», «14:03:12 · ↓ приём 1.2 МБ/с · ↑ отдача 80 КБ/с». */
export function readout(spec: ChartSpec, i: number, at: number): string {
  const one = spec.series.length === 1;
  const values = spec.series.map((s) => {
    const v = spec.fmt(s.values[i] ?? null);
    return one ? v : `${s.label} ${v}`;
  });
  return [new Date(at).toLocaleTimeString('ru-RU'), ...values].join(' · ');
}

/** Chart box, in SVG units (stretched to the width; strokes do not scale). */
const CW = 376;

/** «15 мин», «1 ч», «1 ч 30 мин»: how far back a chart reaches. */
export function windowLabel(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

/**
 * A metric over time (the status bar's popover, the server Overview): one
 * or two series on one axis, newest at the right edge of `windowMs`, the
 * levels as faint dashed lines, a crosshair with the values under the
 * pointer (`hover` is the index into `times`).
 */
export function TimeChart({
  spec,
  times,
  windowMs,
  fresh,
  hover,
  onHover,
  height = 96,
}: {
  spec: ChartSpec;
  /** Time of each value (ms), oldest first; the series' values align with it. */
  times: readonly number[];
  windowMs: number;
  fresh: Freshness | null;
  hover: number | null;
  onHover: (i: number | null) => void;
  /** Plot height, px. */
  height?: number;
}) {
  const CH = height;
  const end = times[times.length - 1] ?? 0;
  const start = end - windowMs;
  const span = windowLabel(windowMs);
  const x = (at: number) => ((at - start) / windowMs) * CW;
  const y = (v: number) => CH - 1 - (Math.min(v, spec.max) / spec.max) * (CH - 2);
  const enough = times.length >= 2;
  const single = spec.series.length === 1;

  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!enough) return;
    const r = e.currentTarget.getBoundingClientRect();
    const at = start + ((e.clientX - r.left) / Math.max(1, r.width)) * windowMs;
    let best = 0;
    for (let i = 1; i < times.length; i += 1) {
      if (Math.abs(times[i]! - at) < Math.abs(times[best]! - at)) best = i;
    }
    onHover(best);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <svg
          role="img"
          aria-label={`${spec.series.map((s) => s.label).join(', ')} за ${span}`}
          viewBox={`0 0 ${CW} ${CH}`}
          preserveAspectRatio="none"
          className="block w-full overflow-visible"
          style={{ height: CH }}
          onPointerMove={onMove}
          onPointerLeave={() => onHover(null)}
        >
          <line
            x1={0}
            x2={CW}
            y1={CH - 0.5}
            y2={CH - 0.5}
            className="stroke-border"
            vectorEffect="non-scaling-stroke"
          />
          {spec.thresholds
            .filter((t) => t < spec.max)
            .map((t) => (
              <line
                key={t}
                x1={0}
                x2={CW}
                y1={y(t)}
                y2={y(t)}
                className="stroke-muted-foreground/40"
                strokeDasharray="2 4"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          {enough &&
            spec.series.map((s) => {
              const parts = splitRuns(
                s.values.map((v, i) =>
                  v === null || times[i] === undefined ? null : [x(times[i]), y(v)],
                ),
              );
              return (
                <g key={s.label} className={s.cls}>
                  {single &&
                    parts.map((run) => (
                      <polygon
                        key={`a${run[0]![0]}`}
                        points={`${svgPoints(run)} ${run[run.length - 1]![0].toFixed(1)},${CH} ${run[0]![0].toFixed(1)},${CH}`}
                        fill="currentColor"
                        fillOpacity={0.12}
                      />
                    ))}
                  {parts.map((run) => (
                    <polyline
                      key={`l${run[0]![0]}`}
                      points={svgPoints(run)}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2}
                      strokeDasharray={s.dashed ? '4 4' : undefined}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </g>
              );
            })}
          {hover !== null && times[hover] !== undefined && (
            <g>
              <line
                x1={x(times[hover]!)}
                x2={x(times[hover]!)}
                y1={0}
                y2={CH}
                className="stroke-muted-foreground/60"
                vectorEffect="non-scaling-stroke"
              />
              {spec.series.map((s) => {
                const v = s.values[hover];
                return v === null || v === undefined ? null : (
                  <circle
                    key={s.label}
                    cx={x(times[hover]!)}
                    cy={y(v)}
                    r={4}
                    className={cn(s.cls, 'stroke-popover')}
                    fill="currentColor"
                    strokeWidth={2}
                  />
                );
              })}
            </g>
          )}
        </svg>
        {!enough && (
          <div className="absolute inset-0 grid place-items-center text-muted-foreground">
            Собираем данные…
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span>−{span}</span>
        <span className={cn('truncate', fresh?.stale && TONE_CLASS.warn)}>
          {fresh ? fresh.text : 'сейчас'}
        </span>
      </div>
      <div className="flex flex-col gap-1">
        {spec.series.map((s) => {
          const st = seriesStats(s.values);
          return (
            <div key={s.label} className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                {!single && (
                  <svg aria-hidden viewBox="0 0 16 8" className={cn('h-2 w-4 shrink-0', s.cls)}>
                    <line
                      x1={0}
                      x2={16}
                      y1={4}
                      y2={4}
                      stroke="currentColor"
                      strokeWidth={2}
                      strokeDasharray={s.dashed ? '4 4' : undefined}
                    />
                  </svg>
                )}
                {single ? `за ${span}` : s.label}
              </span>
              <span className="text-right text-foreground tabular-nums">
                <span className="text-muted-foreground">мин</span> {spec.fmt(st.min)}
                {' · '}
                <span className="text-muted-foreground">макс</span> {spec.fmt(st.max)}
                {' · '}
                <span className="text-muted-foreground">сейчас</span> {spec.fmt(st.now)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
