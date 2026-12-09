import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import type { Role } from '@jafari-terminal/shared-types/team';

import { unreadCount, unreadCritical } from '../lib/notifications';
import { useQuery } from '../lib/use-query';
import { useApi } from './api-context';

const POLL_MS = 30_000;

/** What waits for somebody: the numbers next to the navigation entries and on the bell. */
export interface Counts {
  /** Pending changes (four-eyes). */
  changes: number;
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
 * Polls the counters the signed-in role may read: the server answers `403`
 * for the others, so they are not asked (pending changes and notifications:
 * admin, owner, auditor; requests to decide: anybody).
 */
export function CountsProvider({ role, children }: { role: Role; children: ReactNode }) {
  const api = useApi();
  const reads = role !== 'member';
  const query = useQuery(
    async (): Promise<Counts> => {
      const [changes, toDecide, notes] = await Promise.all([
        reads ? api.listPendingChanges('pending') : Promise.resolve([]),
        api.accessRequestsToDecide(),
        reads ? api.listNotifications({ unread: true }) : Promise.resolve([]),
      ]);
      return {
        changes: changes.length,
        toDecide: toDecide.length,
        notifications: unreadCount(notes),
        criticalNotifications: unreadCritical(notes).length,
      };
    },
    `counts:${role}`,
    POLL_MS,
  );
  const { reload } = query;
  const refresh = useCallback(() => reload(), [reload]);
  const value = useMemo(() => ({ counts: query.data, refresh }), [query.data, refresh]);
  return <CountsContext.Provider value={value}>{children}</CountsContext.Provider>;
}

export function useCounts(): CountsValue {
  return useContext(CountsContext);
}
