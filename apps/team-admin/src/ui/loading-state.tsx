import { Loader2 } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { STATE_BOX, STATE_FILL } from './empty-state';
import { TableSkeleton, type SkeletonColumn } from './skeletons';

export interface LoadingStateProps {
  /** Text next to the spinner; default «Loading…». Also the screen-reader text. */
  label?: string;
  /**
   * `inline` (default) — a 16 px spinner and the label in one line (a toolbar, a cell,
   * a refresh of data already shown);
   * `block` — the same, centred in the box the content would take — only where the
   * shape of what loads is truly unknown (prefer a structural skeleton);
   * `rows` — skeleton rows of a table (`TableSkeleton`): the table's row height and
   * cell paddings, so nothing moves when the rows arrive.
   */
  variant?: 'inline' | 'block' | 'rows';
  /** Skeleton rows for `rows` (default 6). */
  rows?: number;
  /** Columns of the `rows` skeleton (default one full-width column). */
  columns?: number | SkeletonColumn[];
  /** `rows`: draw the header strip too (a table that is not on screen yet). */
  header?: boolean;
  className?: string;
}

/** Loading indicator: spinner or skeleton rows, `role="status"` + `aria-busy`. */
export function LoadingState({
  label = t('ui.loading'),
  variant = 'inline',
  rows = 6,
  columns = 1,
  header = false,
  className,
}: LoadingStateProps) {
  if (variant === 'rows') {
    return (
      <TableSkeleton
        header={header}
        rows={rows}
        columns={columns}
        label={label}
        className={cn('flex-none', className)}
      />
    );
  }
  return (
    <div
      role="status"
      aria-busy="true"
      data-slot="loading-state"
      className={cn(
        'text-sm text-muted-foreground',
        variant === 'block'
          ? [STATE_BOX, STATE_FILL, 'flex-row gap-2']
          : 'flex min-w-0 items-center gap-2',
        className,
      )}
    >
      <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
      <span className="truncate">{label}</span>
    </div>
  );
}
