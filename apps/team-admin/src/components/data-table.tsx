import { useContext, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';

import { cn } from '../lib/utils';
import { ControlSizeProvider } from '../ui/control-size-context';
import { EmptyState } from '../ui/empty-state';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TablePagination,
  TableRow,
  TableScroll,
  nextSort,
  sortRows,
  type SortState,
  type TablePaginationProps,
} from '../ui/table';
import { CARD_SURFACE, TableEmptyContext } from './page';

export interface Column<T> {
  id: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** Classes of both the header and the body cell (width: `w-40`, `w-[30%]`). */
  className?: string;
  /** Right-aligned action cell: no truncation, clicks do not open the row. */
  actions?: boolean;
  /** A numeric column: right-aligned header and cells, tabular figures. */
  numeric?: boolean;
  /** Alignment of a non-numeric column (default left). Status badges may be `center`. */
  align?: 'left' | 'center' | 'right';
  /** Makes the column sortable: the value rows are compared by. */
  sortValue?: (row: T) => string | number | boolean | null | undefined;
  /** Server mode: the server sorts by this column (its id is the server's sort key). */
  sortable?: boolean;
}

/** Page sizes of a table paged in the browser (the same as the server's). */
const CLIENT_PAGE_SIZES = [25, 50, 100] as const;

const ALIGN = { left: 'text-left', center: 'text-center', right: 'text-right' } as const;

/**
 * The table of the console, in the StudentHub table look (ui/table): a card with a
 * `bg-muted` header strip that sticks while the card scrolls, 48 px rows divided by
 * hairlines, row controls 32 px tall (`ControlSizeProvider sm`), numbers right-aligned
 * in tabular figures. The table always takes the full width of the page column; it
 * scrolls sideways inside its card on a narrow window instead of squeezing columns.
 *
 * Slots: `toolbar` (a strip inside the card, above the header — for a table that owns
 * its search; a page-level search goes into `Toolbar` above the table), `footer`,
 * `empty` (shown under the header when there are no rows — the header stays, so
 * filtering a list down to nothing does not collapse the card). `pageSize` turns on
 * client-side paging (25 rows by default; every table has the page footer). Server mode (`useServerTable`): `sort` + `onSortChange` make the
 * sort controlled (the rows come sorted), `pagination` is the server's page footer, and
 * `busy` dims the rows while the next page loads. `fill` gives the card the free height of the page: the rows scroll
 * inside it under the sticky header row, the page itself does not scroll.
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
  toolbar,
  footer,
  empty,
  fill = false,
  pageSize,
  initialSort = null,
  fixed = false,
  sort: controlledSort,
  onSortChange,
  pagination,
  busy = false,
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
  /** A strip inside the card above the header (search, filters of this table only). */
  toolbar?: ReactNode;
  /** A strip inside the card under the rows (a total, a «load more» button). */
  footer?: ReactNode;
  /** What to show under the header when `rows` is empty (default: the kit's empty state). */
  empty?: ReactNode;
  /** The card takes the free height of the page column; its rows scroll inside it. */
  fill?: boolean;
  /** Rows per page at first (the footer's «per page» changes it); 25 by default. */
  pageSize?: number;
  initialSort?: SortState | null;
  /** Fixed layout: widths come from the columns' `className` (`w-*`), values truncate. */
  fixed?: boolean;
  /** Server mode: the sort the rows already come in (headers still toggle it). */
  sort?: SortState | null;
  onSortChange?: (sort: SortState | null) => void;
  /** Server mode: the page footer; the rows are that page, not sliced here. */
  pagination?: TablePaginationProps;
  /** The next page is loading: the current rows stay, dimmed. */
  busy?: boolean;
}) {
  const server = onSortChange !== undefined || pagination !== undefined;
  // An empty list from `QueryView inTable`: its message takes the place of the rows.
  const listEmpty = useContext(TableEmptyContext);
  const [limit, setLimit] = useState<number>(pageSize ?? CLIENT_PAGE_SIZES[0]);
  const [localSort, setLocalSort] = useState<SortState | null>(initialSort);
  const sort = onSortChange ? (controlledSort ?? null) : localSort;
  const [page, setPage] = useState(1);

  const sorted = useMemo(() => {
    const column = sort && columns.find((c) => c.id === sort.key);
    if (server || !sort || !column?.sortValue) return rows;
    const value = column.sortValue;
    return sortRows(rows, sort, (row) => value(row));
  }, [rows, sort, columns, server]);

  // Every table has a page footer: the server's, or pages cut here.
  const pages = server ? 1 : Math.max(1, Math.ceil(sorted.length / limit));
  const current = Math.min(page, pages);
  const visible = server ? sorted : sorted.slice((current - 1) * limit, current * limit);

  const onKey = (e: KeyboardEvent<HTMLTableRowElement>, row: T) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onRowClick?.(row);
    }
  };
  const toggleSort = (key: string) => {
    if (onSortChange) onSortChange(nextSort(sort, key));
    else setLocalSort((s) => nextSort(s, key));
    setPage(1);
  };

  return (
    <ControlSizeProvider size="sm">
      <div
        data-slot="data-table"
        className={cn(
          CARD_SURFACE,
          'flex min-w-0 shrink-0 flex-col overflow-hidden',
          // The free height of the page, no more: the rows scroll inside the card.
          // `!`: the page column keeps its other blocks from shrinking (`*:shrink-0`).
          fill && 'min-h-48 flex-[1_1_0]!',
          className,
        )}
      >
        {toolbar && (
          // The strip's own controls are toolbar controls again: 40 px.
          <ControlSizeProvider size="lg">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-3">
              {toolbar}
            </div>
          </ControlSizeProvider>
        )}
        <TableScroll
          aria-busy={busy || undefined}
          className={cn(
            visible.length > 0 && fill && 'flex-1',
            // Empty: the header keeps its height, the message below takes the squeeze.
            visible.length === 0 && 'shrink-0',
            'transition-opacity',
            busy && 'opacity-60',
          )}
        >
          <Table fixed={fixed}>
            <caption className="sr-only">{caption}</caption>
            <TableHeader>
              <TableRow>
                {columns.map((c) => (
                  <TableHead
                    key={c.id}
                    numeric={c.numeric}
                    sortKey={c.sortValue || c.sortable ? c.id : undefined}
                    sort={sort}
                    onSort={toggleSort}
                    className={cn(
                      c.align && ALIGN[c.align],
                      c.actions && 'text-right',
                      c.className,
                    )}
                  >
                    {c.header}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((row) => (
                <TableRow
                  key={rowKey(row)}
                  tabIndex={onRowClick ? 0 : undefined}
                  aria-label={onRowClick && rowLabel ? rowLabel(row) : undefined}
                  aria-current={isCurrent?.(row) ? 'true' : undefined}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  onKeyDown={onRowClick ? (e) => onKey(e, row) : undefined}
                  className={cn(
                    'aria-[current=true]:bg-selection',
                    rowClassName?.(row),
                    onRowClick &&
                      'cursor-pointer outline-none hover:bg-muted/50 focus-visible:bg-selection',
                  )}
                >
                  {columns.map((c) => (
                    <TableCell
                      key={c.id}
                      numeric={c.numeric}
                      onClick={c.actions ? (e) => e.stopPropagation() : undefined}
                      className={cn(
                        c.align && ALIGN[c.align],
                        c.actions && 'text-right whitespace-nowrap',
                        c.className,
                      )}
                    >
                      {c.actions ? (
                        <div className="flex items-center justify-end gap-1">{c.cell(row)}</div>
                      ) : (
                        c.cell(row)
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableScroll>
        {visible.length === 0 && (
          // The message sits inside the card, so a dashed frame of its own is dropped.
          <div className="flex min-h-48 flex-1 flex-col *:flex-1 *:rounded-none *:border-0">
            {listEmpty ?? empty ?? <EmptyState kind="filtered" />}
          </div>
        )}
        <ControlSizeProvider size="sm">
          {pagination ? (
            <TablePagination {...pagination} />
          ) : (
            <TablePagination
              page={current}
              total={sorted.length}
              limit={limit}
              onPageChange={setPage}
              limitOptions={CLIENT_PAGE_SIZES}
              onLimitChange={(n) => {
                setLimit(n);
                setPage(1);
              }}
            />
          )}
        </ControlSizeProvider>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm text-muted-foreground">
            {footer}
          </div>
        )}
      </div>
    </ControlSizeProvider>
  );
}
