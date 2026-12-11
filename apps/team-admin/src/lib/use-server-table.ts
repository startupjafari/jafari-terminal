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
  pagination: TablePaginationProps;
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
  // The page lives with what it is a page of: a search or filters set to what they
  // already are keep it. The debounced setters (the search here, the screens'
  // filter fields) fire once after mount with nothing changed; that used to send a
  // page opened in the first moment back to the first one.
  const [view, setView] = useState<{ filters: F; q: string; page: number }>({
    filters: initialFilters,
    q: '',
    page: 1,
  });
  const { filters, q, page } = view;
  const [limit, setLimit] = useState<number>(PAGE_SIZES[0]);
  const [sort, setSort] = useState<SortState | null>(initialSort);
  const [search, setSearchNow] = useState('');

  const setPage = useCallback(
    (next: number) => setView((v) => (v.page === next ? v : { ...v, page: next })),
    [],
  );

  useEffect(() => {
    const next = search.trim();
    const timer = setTimeout(
      () => setView((v) => (v.q === next ? v : { ...v, q: next, page: 1 })),
      SEARCH_DEBOUNCE_MS,
    );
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
    setView((v) => {
      const next = { ...v.filters, ...patch };
      return JSON.stringify(next) === JSON.stringify(v.filters)
        ? v
        : { ...v, filters: next, page: 1 };
    });
  }, []);
  const setSearch = useCallback((value: string) => setSearchNow(value), []);
  const reset = useCallback(() => {
    setView({ filters: initialFilters, q: '', page: 1 });
    setSearchNow('');
    // The start values are fixed for the table's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onSortChange = useCallback(
    (next: SortState | null) => {
      setSort(next);
      setPage(1);
    },
    [setPage],
  );
  const onLimitChange = useCallback(
    (next: number) => {
      setLimit(next);
      setPage(1);
    },
    [setPage],
  );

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
    // Always there (an empty list shows it disabled). The server's page: it moves a
    // page past the end back to the last one.
    pagination: {
      page: data?.page ?? page,
      total: data?.total ?? 0,
      limit: data?.limit ?? limit,
      onPageChange: setPage,
      limitOptions: PAGE_SIZES,
      onLimitChange,
    },
    count: (tag) => (data ? (data.counts[tag] ?? 0) : undefined),
  };
}
