import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { Member } from '@jafari-terminal/shared-types/team';

import { readAdminCounts } from '../lib/counts';
import { unreadCritical } from '../lib/notifications';
import { useQuery } from '../lib/use-query';
import { useApi } from './api-context';

const POLL_MS = 30_000;

/** What waits for somebody: the numbers next to the navigation entries and on the bell. */
export interface Counts {
  /** Pending changes (four-eyes), all of them. */
  changes: number;
  /** Of those, the ones the signed-in person may decide (not their own). */
  changesAwaitingMe: number;
  /** Access requests the signed-in person may decide (never their own). */
  toDecide: number;
  notifications: number;
  criticalNotifications: number;
}

interface CountsValue {
  counts: Counts | undefined;
  /** Re-read the numbers (after a decision, read-all …). */
  refresh: () => void;
}

const CountsContext = createContext<CountsValue>({ counts: undefined, refresh: () => {} });

/**
 * Polls the counters the signed-in role may read.
 * - admin, owner, auditor: `GET /admin/counts` in one call (`readAdminCounts`
 *   falls back to the lists on a server without the route). The contract has
 *   no counter of unread *critical* notifications, so the bell's colour still
 *   comes from the unread list.
 * - member: the server answers `403` for all of that; only the requests they
 *   were named to decide (`GET /access/requests?scope=approve`).
 * Re-read every 30 s while the tab is visible, and at once when it becomes
 * visible again.
 */
export function CountsProvider({
  me,
  children,
}: {
  me: Pick<Member, 'id' | 'role'>;
  children: ReactNode;
}) {
  const api = useApi();
  const { id, role } = me;
  const query = useQuery(
    async (): Promise<Counts> => {
      if (role === 'member') {
        const toDecide = await api.accessRequestsToDecide();
        return {
          changes: 0,
          changesAwaitingMe: 0,
          toDecide: toDecide.length,
          notifications: 0,
          criticalNotifications: 0,
        };
      }
      const [counts, unread] = await Promise.all([
        readAdminCounts(api, { id, role }),
        api.listNotifications({ unread: true }),
      ]);
      return {
        changes: counts.pendingChanges,
        changesAwaitingMe: counts.changesAwaitingMe,
        toDecide: counts.approvalInbox,
        notifications: counts.unreadNotifications,
        criticalNotifications: unreadCritical(unread).length,
      };
    },
    `counts:${id}:${role}`,
    POLL_MS,
  );
  const { reload } = query;
  const refresh = useCallback(() => reload(), [reload]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reload]);

  const value = useMemo(() => ({ counts: query.data, refresh }), [query.data, refresh]);
  return <CountsContext.Provider value={value}>{children}</CountsContext.Provider>;
}

export function useCounts(): CountsValue {
  return useContext(CountsContext);
}
