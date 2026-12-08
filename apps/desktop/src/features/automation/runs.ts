import { create } from 'zustand';
import type { AutoRun } from '@jafari-terminal/shared-types';

import { automationApi } from './api';

/**
 * Runbook runs as the UI knows them: the history plus live progress from
 * `automationRunChanged` events (App.tsx feeds them in even while the
 * automation page is closed, so a run keeps its state across views).
 * Small and eager; the pages themselves are lazy chunks.
 */
interface RunsState {
  byId: Record<string, AutoRun>;
  loaded: boolean;
  load: () => Promise<void>;
  apply: (run: AutoRun) => void;
  clear: () => Promise<void>;
}

export const useAutomationRuns = create<RunsState>((set) => ({
  byId: {},
  loaded: false,
  load: async () => {
    const list = await automationApi.runs();
    set((s) => {
      const byId: Record<string, AutoRun> = {};
      for (const r of list) byId[r.id] = r;
      // A live event newer than the list (crossed in flight) wins.
      for (const r of Object.values(s.byId)) {
        if (r.status === 'running' && byId[r.id]?.status === 'running') byId[r.id] = r;
      }
      return { byId, loaded: true };
    });
  },
  apply: (run) => set((s) => ({ byId: { ...s.byId, [run.id]: run } })),
  clear: async () => {
    await automationApi.clearRuns();
    set((s) => {
      // Runs still going stay: they are not history yet.
      const byId: Record<string, AutoRun> = {};
      for (const r of Object.values(s.byId)) if (r.status === 'running') byId[r.id] = r;
      return { byId };
    });
  },
}));

/** Newest first. */
export function sortedRuns(byId: Record<string, AutoRun>): AutoRun[] {
  return Object.values(byId).sort((a, b) => b.startedAt - a.startedAt);
}
