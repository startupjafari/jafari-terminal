import { useCallback, useEffect, useState } from 'react';

interface Loaded<T> {
  /** The load (function and reload count) this answer is for. */
  load: () => Promise<T>;
  nonce: number;
  data: T | null;
  error: unknown;
}

/**
 * Loads `load()` (a stable callback: a new one loads again) and keeps the
 * last answer while the next one comes. `busy` while the current load is
 * not answered; `reload` asks again. An answer for an older load is dropped.
 */
export function useLoader<T>(load: () => Promise<T>) {
  const [nonce, setNonce] = useState(0);
  const [done, setDone] = useState<Loaded<T> | null>(null);
  useEffect(() => {
    let live = true;
    load().then(
      (data) => live && setDone({ load, nonce, data, error: null }),
      (error: unknown) =>
        live && setDone((d) => ({ load, nonce, data: d?.data ?? null, error: error ?? 'error' })),
    );
    return () => {
      live = false;
    };
  }, [load, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return {
    data: done?.data ?? null,
    error: done?.error ?? null,
    busy: !done || done.load !== load || done.nonce !== nonce,
    reload,
  };
}
