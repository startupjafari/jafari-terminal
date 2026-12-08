import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useLoad } from './useLoad';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('useLoad', () => {
  it('drops the answer of a superseded request', async () => {
    const slow = deferred<string>();
    const fast = deferred<string>();
    const fetchSlow = () => slow.promise;
    const fetchFast = () => fast.promise;
    const { result, rerender } = renderHook(({ f }) => useLoad(f), {
      initialProps: { f: fetchSlow },
    });
    expect(result.current.loading).toBe(true);
    rerender({ f: fetchFast });
    await act(async () => fast.resolve('new'));
    expect(result.current).toMatchObject({ data: 'new', loading: false });
    await act(async () => slow.resolve('old'));
    expect(result.current.data).toBe('new');
  });

  it('keeps the last answer while reloading and reports errors', async () => {
    let n = 0;
    const fetch = () => (++n === 1 ? Promise.resolve('one') : Promise.reject(new Error('down')));
    const { result } = renderHook(() => useLoad(fetch));
    await waitFor(() => expect(result.current.data).toBe('one'));
    act(() => result.current.reload());
    expect(result.current).toMatchObject({ data: 'one', loading: true, error: null });
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.data).toBe('one');
  });
});
