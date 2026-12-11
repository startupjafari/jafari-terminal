import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Paged } from '@jafari-terminal/shared-types/team';

import type { PageQuery } from '../api/types';
import { useServerTable } from './use-server-table';

interface Filters {
  kind: string;
}

const page = (q: PageQuery<Filters>): Paged<number> => ({
  items: [q.page ?? 1],
  total: 100,
  unfiltered: 100,
  page: q.page ?? 1,
  limit: q.limit ?? 25,
  counts: {},
});

describe('useServerTable', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const mount = () => {
    const fetch = vi.fn((q: PageQuery<Filters>) => Promise.resolve(page(q)));
    const hook = renderHook(() =>
      useServerTable<number, Filters>({ key: 't', fetch, initialFilters: { kind: '' } }),
    );
    return { fetch, hook };
  };
  const lastPage = (fetch: ReturnType<typeof mount>['fetch']) => fetch.mock.lastCall?.[0].page;

  // Regression: the search debounce (and a screen's own debounced filter fields)
  // fire once after mount with nothing changed; they sent page 2 back to page 1
  // (audit.test.tsx «pages and sorts the log on the server» failed on loaded CI runners).
  it('keeps the page when the search or filters are set to what they already are', async () => {
    const { fetch, hook } = mount();
    act(() => hook.result.current.pagination.onPageChange(2));
    expect(lastPage(fetch)).toBe(2);

    act(() => hook.result.current.setFilters({ kind: '' }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(hook.result.current.pagination.page).toBe(2);
    expect(lastPage(fetch)).toBe(2);

    act(() => hook.result.current.setSearch('  '));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(lastPage(fetch)).toBe(2);
  });

  it('goes back to the first page when the search, a filter, the sort or the size changes', async () => {
    const { fetch, hook } = mount();
    const toPage2 = () => act(() => hook.result.current.pagination.onPageChange(2));

    toPage2();
    act(() => hook.result.current.setFilters({ kind: 'ca.rotate' }));
    expect(fetch.mock.lastCall?.[0]).toMatchObject({ page: 1, kind: 'ca.rotate' });

    toPage2();
    act(() => hook.result.current.setSearch('bob'));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fetch.mock.lastCall?.[0]).toMatchObject({ page: 1, q: 'bob' });

    toPage2();
    act(() => hook.result.current.onSortChange({ key: 'at', dir: 'asc' }));
    expect(fetch.mock.lastCall?.[0]).toMatchObject({ page: 1, sort: 'at', dir: 'asc' });

    toPage2();
    act(() => hook.result.current.pagination.onLimitChange?.(50));
    expect(fetch.mock.lastCall?.[0]).toMatchObject({ page: 1, limit: 50 });

    toPage2();
    act(() => hook.result.current.reset());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fetch.mock.lastCall?.[0]).toMatchObject({ page: 1, q: null, kind: '' });
  });
});
