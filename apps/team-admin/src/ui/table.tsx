import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select';

// The StudentHub table look (studenthub shared/ui/table.tsx), as primitives:
//   1) the header differs by surface (`bg-muted`) — it does not read as the first row;
//   2) header cells stick to the top of the scrolling wrapper (`TableScroll`);
//   3) sorting by a column (`TableHead sortKey` + `useTableSort`);
//   4) numeric columns: right-aligned, tabular figures (`numeric`);
//   5) every row is at least 48 px, so a row of text and a row with buttons are one height.
//
// Screens normally use `components/data-table.tsx` (DataTable), which composes these.
// Stickiness is on `th`, not `thead` (Safari ignores sticky on a row group); the header's
// bottom line is an inset shadow, because with `border-collapse` a border belongs to the
// neighbouring row and scrolls away with it.

/** The scrolling box of a table: sideways on a narrow window, vertically when it has a height. */
export function TableScroll({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="table-scroll"
      // `relative`: visually hidden texts of the rows (`sr-only` is absolute) are placed
      // inside this scrolling box; otherwise they escape it and make the page scroll.
      className={cn('relative min-h-0 min-w-0 overflow-auto overscroll-contain', className)}
      {...props}
    />
  );
}

export function Table({
  className,
  fixed = false,
  ...props
}: ComponentProps<'table'> & {
  /**
   * Fixed layout: column widths come from the header cells' `w-*` classes, not from the
   * content. Needed where values are truncated — with `auto` a long string widens the
   * column instead of being cut.
   */
  fixed?: boolean;
}) {
  return (
    <table
      data-slot="table"
      className={cn('w-full border-collapse text-left text-sm', fixed && 'table-fixed', className)}
      {...props}
    />
  );
}

export function TableHeader({ className, ...props }: ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  return (
    <tbody data-slot="table-body" className={cn('divide-y divide-border', className)} {...props} />
  );
}

export function TableRow({ className, ...props }: ComponentProps<'tr'>) {
  return <tr data-slot="table-row" className={className} {...props} />;
}

export type SortDirection = 'asc' | 'desc';
export interface SortState {
  key: string;
  dir: SortDirection;
}

export interface TableHeadProps extends Omit<ComponentProps<'th'>, 'onClick'> {
  /** A numeric column: the header is pushed right, to the numbers themselves. */
  numeric?: boolean;
  /** The sort key. Set — the header becomes a sort button. */
  sortKey?: string;
  /** The table's current sort (from `useTableSort`). */
  sort?: SortState | null;
  onSort?: (key: string) => void;
}

/** A header cell: sticks to the top of the scroll box, `bg-muted` surface. */
export function TableHead({
  className,
  sortKey,
  sort,
  onSort,
  numeric = false,
  children,
  ...props
}: TableHeadProps) {
  const active = sortKey != null && sort?.key === sortKey;
  const dir = active ? sort!.dir : null;
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;

  return (
    <th
      data-slot="table-head"
      scope="col"
      aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined}
      className={cn(
        'sticky top-0 z-10 h-10 bg-muted px-4 text-left font-semibold whitespace-nowrap shadow-[inset_0_-1px_0_var(--border)]',
        numeric && 'text-right',
        className,
      )}
      {...props}
    >
      {sortKey != null && onSort ? (
        <button
          type="button"
          onClick={() => onSort(sortKey)}
          className={cn(
            // As wide and as tall as the cell: the whole header is the target.
            'flex h-10 w-full cursor-pointer items-center gap-1 rounded-md font-semibold outline-none hover:text-foreground focus-visible:ring-4 focus-visible:ring-ring/20',
            numeric ? 'justify-end text-right' : 'text-left',
            active && 'text-foreground',
          )}
        >
          <span className="truncate">{children}</span>
          <Icon className={cn('size-3.5 shrink-0', !active && 'opacity-40')} aria-hidden />
        </button>
      ) : (
        children
      )}
    </th>
  );
}

export function TableCell({
  className,
  numeric = false,
  ...props
}: ComponentProps<'td'> & { numeric?: boolean }) {
  return (
    <td
      data-slot="table-cell"
      className={cn('h-12 px-4 py-2 align-middle', numeric && 'text-right tabular-nums', className)}
      {...props}
    />
  );
}

/**
 * A missing value in a cell: the word «empty», not a dash. A dash reads both as «no
 * data» and as a real value (a minus, a range), and a screen reader skips it.
 */
export function TableEmpty({ className }: { className?: string }) {
  return <span className={cn('text-subtle-foreground', className)}>{t('ui.table.empty')}</span>;
}

// ── Sorting ──────────────────────────────────────────────────────────────────

/** The next state on a click: asc → desc → no sorting. */
export function nextSort(sort: SortState | null, key: string): SortState | null {
  if (sort?.key !== key) return { key, dir: 'asc' };
  return sort.dir === 'asc' ? { key, dir: 'desc' } : null;
}

const isEmpty = (v: unknown): boolean => v == null || v === '';

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  // numeric: 'grp-2' < 'grp-10', not the other way round by character codes.
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/** Rows sorted by a column's value. The source array is not changed. */
export function sortRows<T>(
  rows: readonly T[],
  sort: SortState | null,
  value: (row: T, key: string) => unknown,
): readonly T[] {
  if (!sort) return rows;
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = value(a, sort.key);
    const bv = value(b, sort.key);
    // Empty values always last, in both directions.
    if (isEmpty(av) || isEmpty(bv)) {
      return isEmpty(av) && isEmpty(bv) ? 0 : isEmpty(av) ? 1 : -1;
    }
    return sign * compare(av, bv);
  });
}

/** Sort state plus client-side sorting, for lists that are wholly on the client. */
export function useTableSort<T>(
  rows: readonly T[],
  value: (row: T, key: string) => unknown,
  initial: SortState | null = null,
): { rows: readonly T[]; sort: SortState | null; toggle: (key: string) => void } {
  const [sort, setSort] = useState<SortState | null>(initial);
  const sorted = useMemo(() => sortRows(rows, sort, value), [rows, sort, value]);
  return { rows: sorted, sort, toggle: (key) => setSort((s) => nextSort(s, key)) };
}

// ── Pagination ───────────────────────────────────────────────────────────────

/** Page numbers for the switch: first, last, a window around the current, gaps between. */
export function pageItems(current: number, pages: number, span = 1): (number | 'gap')[] {
  const shown = new Set<number>([1, pages]);
  for (let p = current - span; p <= current + span; p += 1) {
    if (p >= 1 && p <= pages) shown.add(p);
  }
  const sorted = [...shown].sort((a, b) => a - b);
  const out: (number | 'gap')[] = [];
  let prev = 0;
  for (const p of sorted) {
    if (p - prev > 1) out.push('gap');
    out.push(p);
    prev = p;
  }
  return out;
}

export interface TablePaginationProps {
  /** The current page, from 1. */
  page: number;
  /** Rows in the whole list. */
  total: number;
  /** Rows on a page. */
  limit: number;
  onPageChange: (page: number) => void;
  /** With `onLimitChange`: a «per page» select in the footer. */
  limitOptions?: readonly number[];
  onLimitChange?: (limit: number) => void;
  className?: string;
}

/** A table's footer: how many rows, the page size, page numbers. */
export function TablePagination({
  page,
  total,
  limit,
  onPageChange,
  limitOptions,
  onLimitChange,
  className,
}: TablePaginationProps) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const current = Math.min(Math.max(page, 1), pages);
  // An empty list keeps the footer (the table does not change shape), but nothing in it
  // can be chosen.
  const none = total === 0;

  // A page beyond the list (the last row of the last page was removed): go to the last one.
  useEffect(() => {
    if (total > 0 && page > pages) onPageChange(pages);
  }, [total, page, pages, onPageChange]);

  return (
    <div
      data-slot="table-pagination"
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2 text-sm text-muted-foreground',
        className,
      )}
    >
      <div className="flex items-center gap-3">
        <span className="tabular-nums">
          {t('ui.table.rows', { n: total })} · {t('ui.table.page', { page: current, pages })}
        </span>
        {limitOptions && onLimitChange && (
          <label className="flex items-center gap-2">
            <span className="whitespace-nowrap">{t('ui.table.perPage')}</span>
            <Select
              value={String(limit)}
              onValueChange={(v) => onLimitChange(Number(v))}
              disabled={none}
            >
              <SelectTrigger size="sm" className="w-[4.75rem]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {limitOptions.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        )}
      </div>
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          icon
          aria-label={t('ui.table.prev')}
          disabled={current <= 1}
          onClick={() => onPageChange(current - 1)}
        >
          <ChevronLeft aria-hidden />
        </Button>
        {pageItems(current, pages).map((item, i) =>
          item === 'gap' ? (
            <span key={`gap-${i}`} className="px-1 opacity-60" aria-hidden>
              …
            </span>
          ) : (
            <Button
              key={item}
              type="button"
              variant={item === current ? 'default' : 'ghost'}
              size="sm"
              icon
              aria-label={t('ui.table.goToPage', { page: item })}
              aria-current={item === current ? 'page' : undefined}
              className="tabular-nums"
              disabled={none}
              onClick={() => onPageChange(item)}
            >
              {item}
            </Button>
          ),
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          icon
          aria-label={t('ui.table.next')}
          disabled={current >= pages}
          onClick={() => onPageChange(current + 1)}
        >
          <ChevronRight aria-hidden />
        </Button>
      </div>
    </div>
  );
}
