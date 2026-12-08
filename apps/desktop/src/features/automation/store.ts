import { create } from 'zustand';
import type { AutoCommand, AutoRunbook, AutoRunbookInput } from '@jafari-terminal/shared-types';

import { automationApi } from './api';

/** The step catalog (from Rust) and the saved runbooks. */
interface AutomationState {
  catalog: AutoCommand[];
  runbooks: AutoRunbook[];
  loaded: boolean;
  error: unknown;
  load: () => Promise<void>;
  save: (id: string | null, input: AutoRunbookInput) => Promise<AutoRunbook>;
  remove: (id: string) => Promise<void>;
}

export const useAutomation = create<AutomationState>((set, get) => ({
  catalog: [],
  runbooks: [],
  loaded: false,
  error: null,
  load: async () => {
    try {
      const [catalog, runbooks] = await Promise.all([
        get().catalog.length ? Promise.resolve(get().catalog) : automationApi.catalog(),
        automationApi.runbooks(),
      ]);
      set({ catalog, runbooks, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: e });
    }
  },
  save: async (id, input) => {
    const rb = await automationApi.save(id, input);
    set((s) => ({
      runbooks: [...s.runbooks.filter((r) => r.id !== rb.id), rb].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    }));
    return rb;
  },
  remove: async (id) => {
    await automationApi.remove(id);
    set((s) => ({ runbooks: s.runbooks.filter((r) => r.id !== id) }));
  },
}));
