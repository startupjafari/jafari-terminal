import { useCallback, useEffect, useState } from 'react';

import { describeError } from '../../../ipc/errors';

export interface Load<T> {
  /** The last answer, kept while a newer request runs. */
  data: T | undefined;
  /** The error of the current request. */
  error: string | null;
  /** A request for the current `fetch` is still running. */
  loading: boolean;
  reload: () => void;
}

interface Answer<T> {
  fetch?: () => Promise<T>;
  nonce: number;
  data?: T;
  error: string | null;
}

/**
 * Loads `fetch()` whenever it changes (memoize it with `useCallback`) or on
 * `reload()`. An answer to a superseded request or after unmount is
 * dropped; state is only set from the answer, never inside the effect body.
 */
export function useLoad<T>(fetch: () => Promise<T>): Load<T> {
  const [nonce, setNonce] = useState(0);
  const [answer, setAnswer] = useState<Answer<T>>({ nonce: -1, error: null });
  useEffect(() => {
    let live = true;
    fetch().then(
      (data) => {
        if (live) setAnswer({ fetch, nonce, data, error: null });
      },
      (e: unknown) => {
        if (live) setAnswer((a) => ({ fetch, nonce, data: a.data, error: describeError(e) }));
      },
    );
    return () => {
      live = false;
    };
  }, [fetch, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const loading = answer.fetch !== fetch || answer.nonce !== nonce;
  return { data: answer.data, error: loading ? null : answer.error, loading, reload };
}
