import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { Me, Meta } from '@jafari-terminal/shared-types/team';

import { isApiError } from '../api/errors';
import { useApi } from './api-context';

export type SessionState =
  | { status: 'loading' }
  | { status: 'error'; error: unknown }
  | { status: 'anonymous'; meta: Meta }
  | { status: 'signedIn'; meta: Meta; me: Me };

interface SessionContextValue {
  state: SessionState;
  /** Re-reads `/meta` and `/me` (after sign-in, or «retry» on an error). */
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** Listeners of «the server said 401»: the API client calls `notifyUnauthorized`. */
const unauthorizedListeners = new Set<() => void>();
export function notifyUnauthorized() {
  unauthorizedListeners.forEach((fn) => fn());
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const [state, setState] = useState<SessionState>({ status: 'loading' });

  const refresh = useCallback(async () => {
    try {
      const meta = await api.meta();
      try {
        const me = await api.me();
        setState({ status: 'signedIn', meta, me });
      } catch (e) {
        if (isApiError(e, 'unauthorized')) setState({ status: 'anonymous', meta });
        else throw e;
      }
    } catch (error) {
      setState({ status: 'error', error });
    }
  }, [api]);

  useEffect(() => {
    // Loading the session on mount: state is set when the requests settle.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  // Any later 401 (expired or revoked session) drops back to the sign-in screen.
  useEffect(() => {
    const onUnauthorized = () =>
      setState((s) => (s.status === 'signedIn' ? { status: 'anonymous', meta: s.meta } : s));
    unauthorizedListeners.add(onUnauthorized);
    return () => {
      unauthorizedListeners.delete(onUnauthorized);
    };
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Whatever the server said, this browser stops acting as signed in.
    }
    setState((s) => ('meta' in s ? { status: 'anonymous', meta: s.meta } : s));
  }, [api]);

  const value = useMemo(() => ({ state, refresh, signOut }), [state, refresh, signOut]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession outside <SessionProvider>');
  return ctx;
}

/** The signed-in member; only for screens rendered inside the shell. */
export function useMe(): Me {
  const { state } = useSession();
  if (state.status !== 'signedIn') throw new Error('useMe while not signed in');
  return state.me;
}

export function useMeta(): Meta {
  const { state } = useSession();
  if (state.status !== 'signedIn' && state.status !== 'anonymous') {
    throw new Error('useMeta before the session is known');
  }
  return state.meta;
}
