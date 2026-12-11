import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronRight } from 'lucide-react';

import { Link } from '../app/router';
import { t } from '../i18n';
import { cn, titleIfTruncated } from '../lib/utils';
import { Card } from './card';
import { Progress } from './progress';
import { Skeleton } from './skeleton';

export type MetricTone = 'default' | 'success' | 'warning' | 'danger' | 'info';

/** The chip's colour; the fill is `bg-current/10`. */
const CHIP_TONE: Record<MetricTone, string> = {
  default: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
  info: 'text-info',
};

const VALUE_TONE: Record<MetricTone, string> = {
  default: 'text-foreground',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
  info: 'text-info',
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

export interface MetricTileProps {
  /** A lucide icon in the chip on the left. Optional, but one row of tiles: all or none. */
  icon?: LucideIcon;
  /** Colour of the icon chip only: the number stays a text token. */
  tone?: MetricTone;
  /** What is counted («Servers»), one line. */
  label: ReactNode;
  /** The number or ready text; missing → «—». */
  value: number | string | null | undefined;
  /** Unit after the value, smaller («%», «ms»). */
  unit?: ReactNode;
  /** Colour of the number itself — for a figure that is alarming on its own. */
  valueTone?: MetricTone;
  /** The line under the label: what the number refers to (a total, a period). */
  hint?: ReactNode;
  loading?: boolean;
  /** Set — the whole tile is a link to the section with these data (and shows a chevron). */
  to?: string;
  /** Or a button. */
  onClick?: () => void;
  /** A share 0–100 as a bar under the text. */
  progress?: number | null;
  /** Fill class of the bar (`bg-success`, `bg-warning`). */
  progressTone?: string;
  className?: string;
}

/**
 * A KPI tile (StudentHub metric-tile), compact: the icon in a small chip on the left,
 * the number and its label on one line, the hint under them — 64 px, so a row of
 * tiles does not push the table down. One scale for every summary of the console.
 *
 * Always inside a `StatGrid`: the tile is `h-full`, so tiles of a row are equally wide
 * AND equally tall, whatever their hints. Every tile reserves the hint line (so a row
 * where only some tiles have a hint keeps the numbers on one baseline).
 *
 * A tile with `to` / `onClick` must look pressable: a chevron on the right, a hover
 * fill, a focus ring. A tile without them gets none — it must not promise a transition.
 */
export function MetricTile({
  icon: Icon,
  tone = 'default',
  label,
  value,
  unit,
  valueTone,
  hint,
  loading,
  to,
  onClick,
  progress,
  progressTone,
  className,
}: MetricTileProps) {
  const missing = isMissing(value);
  const interactive = Boolean(to || onClick);
  const tile = (
    <Card
      size="sm"
      data-slot="metric-tile"
      data-missing={missing || undefined}
      className={cn(
        'h-full justify-center gap-2 px-4 py-2.5',
        interactive && 'transition-colors group-hover/tile:bg-muted/50',
        !interactive && className,
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        {Icon && (
          <span
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-lg bg-current/10',
              CHIP_TONE[tone],
            )}
          >
            <Icon className="size-4" aria-hidden />
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          {/* The number and what it counts on one line: the tile stays one compact row. */}
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                'block shrink-0 text-xl leading-7 font-semibold tabular-nums',
                missing ? 'text-subtle-foreground' : VALUE_TONE[valueTone ?? 'default'],
              )}
              aria-label={missing && !loading ? t('ui.value.unknown') : undefined}
            >
              {loading ? <Skeleton className="my-1 h-5 w-10" /> : missing ? '—' : value}
            </span>
            {!missing && !loading && unit && (
              <span className="shrink-0 text-xs text-muted-foreground">{unit}</span>
            )}
            <span
              className="block min-w-0 truncate text-sm leading-5 font-medium text-muted-foreground"
              onMouseEnter={titleIfTruncated}
            >
              {label}
            </span>
          </span>
          {hint !== undefined && (
            <span
              className="block min-h-4 truncate text-xs leading-4 text-subtle-foreground"
              onMouseEnter={titleIfTruncated}
            >
              {hint}
            </span>
          )}
        </span>
        {interactive && (
          // The chevron is the only static sign of «you can go there».
          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground transition-transform group-hover/tile:translate-x-0.5"
            aria-hidden
          />
        )}
      </div>
      {typeof progress === 'number' && !loading && (
        <Progress value={progress} className="h-1.5" indicatorClassName={progressTone} />
      )}
    </Card>
  );
  const wrapper = cn(
    'group/tile block h-full min-w-0 rounded-xl text-left outline-none focus-visible:ring-4 focus-visible:ring-ring/25',
    className,
  );
  if (to) {
    return (
      <Link to={to} className={wrapper}>
        {tile}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={wrapper}>
        {tile}
      </button>
    );
  }
  return tile;
}
