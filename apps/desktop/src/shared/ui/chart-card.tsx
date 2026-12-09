import type { ReactNode } from 'react';

import { cn } from '../lib/utils';
import { ControlSizeProvider } from './control-size-context';

export interface ChartCardProps {
  title: ReactNode;
  /** Unit of the Y axis («%», «МБ/с»), after the title in the muted tone. */
  unit?: ReactNode;
  /** Current / min / max readout — `ChartStat`s, at the right of the title row. */
  legend?: ReactNode;
  /** Small actions (period switch, «открыть»), after the legend. */
  actions?: ReactNode;
  /** The chart. It gets the whole body: `relative min-h-0 flex-1` — size it `h-full w-full`. */
  children: ReactNode;
  /** Least body height (default 7.5rem ≈ 120 px); the card grows with its grid cell. */
  bodyClassName?: string;
  className?: string;
}

/**
 * A card for one chart: a 24 px title row (title, unit, legend, actions) and a body the
 * chart fills edge to edge — no dead space under a short chart, no fixed height: put
 * cards into a grid row and they stretch together. No chart library here: the charts
 * of features/metrics (TimeChart, Sparkline) go into `children` as they are.
 */
export function ChartCard({
  title,
  unit,
  legend,
  actions,
  children,
  bodyClassName,
  className,
}: ChartCardProps) {
  return (
    <section
      data-slot="chart-card"
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-xl bg-card p-(--panel-pad) ring-1 ring-border',
        className,
      )}
    >
      <header className="flex min-h-(--h-xs) min-w-0 items-center gap-2">
        <h3 className="min-w-0 truncate text-heading">{title}</h3>
        {unit && <span className="shrink-0 text-caption text-muted-foreground">{unit}</span>}
        <div className="ml-auto flex min-w-0 shrink items-center gap-3 overflow-hidden">
          {legend}
        </div>
        {/* A 24 px title row: its controls are row-sized (period switch, «открыть»). */}
        {actions && (
          <div className="flex shrink-0 items-center gap-1">
            <ControlSizeProvider size="sm">{actions}</ControlSizeProvider>
          </div>
        )}
      </header>
      <div className={cn('relative min-h-30 min-w-0 flex-1', bodyClassName)}>{children}</div>
    </section>
  );
}

/** One readout of a chart legend: «тек. 42 %», value «—» when missing. */
export function ChartStat({
  label,
  value,
  unit,
  swatch,
}: {
  label: ReactNode;
  value: ReactNode | null | undefined;
  unit?: ReactNode;
  /** Series colour class (`bg-chart-1`) — the series' mark before the label. */
  swatch?: string;
}) {
  const missing = value === null || value === undefined || value === '';
  return (
    <span className="inline-flex shrink-0 items-baseline gap-1 text-caption">
      {swatch && <span aria-hidden className={cn('size-2 self-center rounded-full', swatch)} />}
      <span className="text-muted-foreground">{label}</span>
      <span className="text-foreground tabular-nums">{missing ? '—' : value}</span>
      {!missing && unit && <span className="text-muted-foreground">{unit}</span>}
    </span>
  );
}
