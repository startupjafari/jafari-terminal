import type { KeyboardEvent, ReactNode } from 'react';

import { cn } from '../lib/utils';
import { ControlSizeProvider } from '../ui/control-size-context';

export interface Column<T> {
  id: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** Classes of both the header and the body cell (width, alignment). */
  className?: string;
  /** Right-aligned action cell: no truncation, clicks do not open the row. */
  actions?: boolean;
}

/**
 * A plain semantic table in the desktop app's table look: caption-size muted
 * header on the card surface, rows of `--table-row-height` + 8 px separated
 * by hairlines, row controls at the row control height. The wrapper scrolls
 * sideways on narrow windows instead of squeezing columns.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  rowLabel,
  caption,
  className,
  rowClassName,
  isCurrent,
}: {
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  /** Makes rows focusable and activatable (Enter / Space). */
  onRowClick?: (row: T) => void;
  rowLabel?: (row: T) => string;
  /** Accessible name of the table. */
  caption: string;
  className?: string;
  /** Extra classes of one row (a row that must stand out). */
  rowClassName?: (row: T) => string | undefined;
  /** The row a deep link points at (`aria-current`). */
  isCurrent?: (row: T) => boolean;
}) {
  const onKey = (e: KeyboardEvent<HTMLTableRowElement>, row: T) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onRowClick?.(row);
    }
  };
  return (
    <ControlSizeProvider size="sm">
      <div
        className={cn('min-w-0 overflow-x-auto rounded-xl border border-border bg-card', className)}
      >
        <table className="w-full border-collapse text-body">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr className="border-b border-border text-caption text-muted-foreground">
              {columns.map((c) => (
                <th
                  key={c.id}
                  scope="col"
                  className={cn(
                    'h-(--h-table-header) px-3 text-left font-medium whitespace-nowrap',
                    c.actions && 'text-right',
                    c.className,
                  )}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={rowKey(row)}
                tabIndex={onRowClick ? 0 : undefined}
                aria-label={onRowClick && rowLabel ? rowLabel(row) : undefined}
                aria-current={isCurrent?.(row) ? 'true' : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onKeyDown={onRowClick ? (e) => onKey(e, row) : undefined}
                className={cn(
                  'border-b border-border last:border-b-0',
                  rowClassName?.(row),
                  onRowClick &&
                    'cursor-pointer outline-none hover:bg-muted/60 focus-visible:bg-selection',
                )}
              >
                {columns.map((c) => (
                  <td
                    key={c.id}
                    onClick={c.actions ? (e) => e.stopPropagation() : undefined}
                    className={cn(
                      'h-10 px-3 py-1 align-middle',
                      c.actions && 'text-right whitespace-nowrap',
                      c.className,
                    )}
                  >
                    {c.actions ? (
                      <div className="flex items-center justify-end gap-1">{c.cell(row)}</div>
                    ) : (
                      c.cell(row)
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ControlSizeProvider>
  );
}
