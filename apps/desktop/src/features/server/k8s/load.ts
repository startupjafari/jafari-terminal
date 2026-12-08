import { useEffect, useState } from 'react';

import { explain, type Problem } from './format';

/** A value loaded from the server: the last answer stays while reloading. */
export type Load<T> =
  | { status: 'loading'; data?: T }
  | { status: 'ready'; data: T }
  | { status: 'error'; error: Problem; data?: T };

/**
 * Runs `fetch` whenever `key` changes (and when `tick` grows: «Обновить»).
 * An answer that arrives after the key moved on is dropped, so a slow
 * cluster never shows one namespace's list under another's name; the same
 * key reloading keeps its last answer on screen.
 */
export function useLoad<T>(fetch: () => Promise<T>, key: string, tick = 0): Load<T> {
  const [state, setState] = useState<{ key: string; tick: number; load: Load<T> } | null>(null);
  useEffect(() => {
    let alive = true;
    fetch().then(
      (data) => alive && setState({ key, tick, load: { status: 'ready', data } }),
      (e: unknown) =>
        alive &&
        setState((s) => ({
          key,
          tick,
          load: {
            status: 'error',
            error: explain(e),
            data: s?.key === key ? s.load.data : undefined,
          },
        })),
    );
    return () => {
      alive = false;
    };
    // `fetch` is a fresh closure each render; `key` names what it fetches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  if (!state || state.key !== key) return { status: 'loading' };
  if (state.tick !== tick) return { status: 'loading', data: state.load.data };
  return state.load;
}
