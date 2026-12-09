import { Loader2 } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { TableSkeleton, type SkeletonColumn } from './skeletons';

export interface LoadingStateProps {
  /** Text next to the spinner; default «Загрузка…». Also the screen-reader text. */
  label?: string;
  /**
   * `inline` (default) — a 16 px spinner and the label in one line (a toolbar, a cell,
   * the line above a list, a refresh of data already shown);
   * `block` — the same, centred in the free height of a panel — only where the shape of
   * what loads is truly unknown (prefer a structural skeleton, docs/design/STATES.md);
   * `rows` — skeleton rows of a table body (`TableSkeleton` without a header):
   * `--table-row-height`, DataTable's cell paddings.
   */
  variant?: 'inline' | 'block' | 'rows';
  /** Skeleton rows for `rows` (default 6). */
  rows?: number;
  /** Columns of the `rows` skeleton (default one full-width column). */
  columns?: number | SkeletonColumn[];
  className?: string;
}

/** Loading indicator: spinner or skeleton rows, `role="status"` + `aria-busy`. */
export function LoadingState({
  label = t('ui.loading'),
  variant = 'inline',
  rows = 6,
  columns = 1,
  className,
}: LoadingStateProps) {
  if (variant === 'rows') {
    return (
      <TableSkeleton
        header={false}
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
        'flex min-w-0 items-center gap-2 text-body text-muted-foreground',
        variant === 'block' && 'min-h-0 flex-1 justify-center px-4 py-6',
        className,
      )}
    >
      <Loader2 aria-hidden className="size-(--icon) shrink-0 animate-spin" />
      <span className="truncate">{label}</span>
    </div>
  );
}
