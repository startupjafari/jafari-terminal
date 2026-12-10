import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Paged } from '@jafari-terminal/shared-types/team';

import type { PageQuery } from '../api/types';
import type { SortState, TablePaginationProps } from '../ui/table';
import { useQuery, type QueryState } from './use-query';

/** The page sizes of every server-paged table (the footer's «per page»). */
export const PAGE_SIZES = [25, 50, 100] as const;

/** How long the search waits after the last key press before it asks the server. */
const SEARCH_DEBOUNCE_MS = 300;

export interface ServerTable<T, F> {
  /** The current page from the server; `refreshing` while the next one loads. */
  query: QueryState<Paged<T>>;
  /** Rows of the current page (empty until the first answer). */
  rows: readonly T[];
  /** What the search box shows (the server gets it after a short pause). */
  search: string;
  setSearch: (search: string) => void;
  filters: F;
  /** Changes some of the filters and goes back to the first page. */
  setFilters: (patch: Partial<F>) => void;
  /** Search and filters back to their start values. */
  reset: () => void;
  /** The search or a filter narrows the list. */
  narrowed: boolean;
  /** For `DataTable`: the sort the server applies. */
  sort: SortState | null;
  onSortChange: (sort: SortState | null) => void;
  /** For `DataTable`: the footer with the page numbers and «per page». */
  pagination: TablePaginationProps | undefined;
  /** Counts over the whole list, by tag (KPI tiles); `undefined` before the first answer. */
  count: (tag: string) => number | undefined;
}

/**
 * A table whose pages the server cuts (`?page=`; crates/jafari-team-proto/src/listing.rs):
 * the page, its size, the sort, the search and the list's own filters live here and go
 * to the server as one query. Any change of the search, a filter, the sort or the page
 * size goes back to the first page. The rows of the previous page stay on screen
 * while the next one loads.
 *
 * `fetch` gets the whole query; `key` names the list (with the `pollMs` re-poll). The
 * filters' start values are also what `reset` returns to.
 */
export function useServerTable<T, F extends object>({
  key,
  fetch,
  initialFilters,
  initialSort = null,
  pollMs,
}: {
  key: string;
  fetch: (query: PageQuery<F>) => Promise<Paged<T>>;
  initialFilters: F;
  initialSort?: SortState | null;
  pollMs?: number;
}): ServerTable<T, F> {
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState<number>(PAGE_SIZES[0]);
  const [sort, setSort] = useState<SortState | null>(initialSort);
  const [search, setSearchNow] = useState('');
  const [q, setQ] = useState('');
  const [filters, setFilterState] = useState<F>(initialFilters);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(search.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const params: PageQuery<F> = useMemo(
    () => ({
      ...filters,
      page,
      limit,
      q: q || null,
      sort: sort?.key ?? null,
      dir: sort?.dir ?? null,
    }),
    [filters, page, limit, q, sort],
  );
  const query = useQuery(() => fetch(params), `${key}:${JSON.stringify(params)}`, pollMs, {
    keepPrevious: true,
  });
  const data = query.data;

  const setFilters = useCallback((patch: Partial<F>) => {
    setFilterState((f) => ({ ...f, ...patch }));
    setPage(1);
  }, []);
  const setSearch = useCallback((value: string) => setSearchNow(value), []);
  const reset = useCallback(() => {
    setFilterState(initialFilters);
    setSearchNow('');
    setQ('');
    setPage(1);
    // The start values are fixed for the table's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onSortChange = useCallback((next: SortState | null) => {
    setSort(next);
    setPage(1);
  }, []);
  const onLimitChange = useCallback((next: number) => {
    setLimit(next);
    setPage(1);
  }, []);

  const narrowed =
    q !== '' || JSON.stringify(filters) !== JSON.stringify(initialFilters) || search.trim() !== '';

  return {
    query,
    rows: data?.items ?? [],
    search,
    setSearch,
    filters,
    setFilters,
    reset,
    narrowed,
    sort,
    onSortChange,
    pagination:
      data && data.total > 0
        ? {
            // The server's page: it moves a page past the end back to the last one.
            page: data.page,
            total: data.total,
            limit: data.limit,
            onPageChange: setPage,
            limitOptions: PAGE_SIZES,
            onLimitChange,
          }
        : undefined,
    count: (tag) => (data ? (data.counts[tag] ?? 0) : undefined),
  };
}
