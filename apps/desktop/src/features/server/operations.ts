import { create } from 'zustand';
import type { OperationInfo } from '@jafari-terminal/shared-types';

import { describeError } from '../../ipc/errors';
import { serverApi } from '../../ipc/server';
import { toast } from '../../stores/toasts';

/** Finished operations kept in the UI (the core keeps its own 50). */
const KEEP_FINISHED = 50;

interface OperationsState {
  byId: Record<string, OperationInfo>;
  load: () => Promise<void>;
  apply: (op: OperationInfo) => void;
  cancel: (id: string) => Promise<void>;
}

export function isActive(op: OperationInfo): boolean {
  return op.state === 'queued' || op.state === 'running';
}

/**
 * Operation Queue's UI side (ТЗ §24): fed by `operationChanged` events, it
 * drives the tab spinner, the status bar counter and the Overview list.
 */
export const useOperations = create<OperationsState>((set) => ({
  byId: {},
  load: async () => {
    const list = await serverApi.operations();
    set({ byId: Object.fromEntries(list.map((o) => [o.id, o])) });
  },
  apply: (op) =>
    set((s) => {
      const byId = { ...s.byId, [op.id]: op };
      const finished = Object.values(byId)
        .filter((o) => !isActive(o))
        .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
      for (const old of finished.slice(KEEP_FINISHED)) delete byId[old.id];
      return { byId };
    }),
  cancel: async (id) => {
    try {
      await serverApi.cancelOperation(id);
    } catch (e) {
      // Too late: it finished on its own; the event already says how.
      toast.error(describeError(e));
    }
  },
}));

/**
 * Queued or running operations on any of `sessionIds` (everything the engine
 * runs: the metrics poll is not one of them, so this is what the user and
 * the modules started).
 */
export function activeOn(
  byId: Record<string, OperationInfo>,
  sessionIds: readonly string[],
): number {
  const ids = new Set(sessionIds);
  return Object.values(byId).filter((o) => isActive(o) && ids.has(o.sessionId)).length;
}

/** Queued or running operations on every server. */
export function activeCount(byId: Record<string, OperationInfo>): number {
  return Object.values(byId).filter(isActive).length;
}

/** All of one server's operations, newest first. */
export function forSession(
  byId: Record<string, OperationInfo>,
  sessionId: string,
): OperationInfo[] {
  return Object.values(byId)
    .filter((o) => o.sessionId === sessionId)
    .sort((a, b) => b.startedAt - a.startedAt);
}
