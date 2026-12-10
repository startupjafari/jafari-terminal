import { useCallback, useEffect, useRef, useState } from 'react';

export interface QueryState<T> {
  data: T | undefined;
  error: unknown;
  /** First load (no data yet). */
  loading: boolean;
  /** A reload is running while older data stays on screen. */
  refreshing: boolean;
  reload: () => void;
}

export interface QueryOptions {
  /**
   * A new `key` keeps the previous data on screen until the answer comes
   * (`refreshing`, not `loading`): the next page of a table, a new sort or search.
   */
  keepPrevious?: boolean;
}

/**
 * Loads `fn()` on mount and whenever `key` changes; `reload()` re-runs it and
 * keeps the previous data visible meanwhile. Answers of superseded calls are
 * dropped. `intervalMs` re-polls while the tab is visible.
 */
export function useQuery<T>(
  fn: () => Promise<T>,
  key: string = '',
  intervalMs?: number,
  { keepPrevious = false }: QueryOptions = {},
): QueryState<T> {
  const [state, setState] = useState<{ data: T | undefined; error: unknown; pending: boolean }>({
    data: undefined,
    error: undefined,
    pending: true,
  });
  const fnRef = useRef(fn);
  const seq = useRef(0);
  useEffect(() => {
    fnRef.current = fn;
  });

  const run = useCallback((keepData: boolean) => {
    const id = (seq.current += 1);
    setState((s) => ({
      data: keepData ? s.data : undefined,
      error: keepData ? s.error : undefined,
      pending: true,
    }));
    fnRef.current().then(
      (data) => {
        if (seq.current === id) setState({ data, error: undefined, pending: false });
      },
      (error: unknown) => {
        if (seq.current === id) setState((s) => ({ data: s.data, error, pending: false }));
      },
    );
  }, []);

  useEffect(() => {
    // Starting the request for a new key; marking it pending here is the point.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    run(keepPrevious);
    return () => {
      // Drop the answer of a call that outlives its key or the component.
      seq.current += 1;
    };
  }, [key, run, keepPrevious]);

  useEffect(() => {
    if (!intervalMs) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') run(true);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, run]);

  const reload = useCallback(() => run(true), [run]);
  return {
    data: state.data,
    error: state.error,
    loading: state.pending && state.data === undefined,
    refreshing: state.pending && state.data !== undefined,
    reload,
  };
}
