import { create } from 'zustand';
import type { ServerCapabilities } from '@jafari-terminal/shared-types';

import { describeError } from '../../ipc/errors';
import { serverApi } from '../../ipc/server';

/** What the UI knows about one connection's capabilities. */
export type CapsEntry =
  /** Being probed; `caps` keeps the previous answer during a refresh. */
  | { status: 'loading'; caps?: ServerCapabilities }
  | { status: 'ready'; caps: ServerCapabilities }
  | { status: 'error'; message: string };

interface CapabilitiesState {
  bySession: Record<string, CapsEntry>;
  /** Probes once per connection (the core caches; this avoids the round trip). */
  ensure: (sessionId: string) => Promise<void>;
  /** Probes again (the «Обновить» button). */
  refresh: (sessionId: string) => Promise<void>;
  /** The session closed. */
  drop: (sessionId: string) => void;
}

/**
 * Capability Detection's UI side (ТЗ §25): one entry per SSH session, filled
 * right after it connects (App's sessionChanged handler) so the server bar
 * can enable or explain its sections.
 */
export const useCapabilities = create<CapabilitiesState>((set, get) => {
  const load = async (sessionId: string, refresh: boolean) => {
    set((s) => {
      const prev = s.bySession[sessionId];
      const caps = prev && 'caps' in prev ? prev.caps : undefined;
      return { bySession: { ...s.bySession, [sessionId]: { status: 'loading', caps } } };
    });
    try {
      const caps = await serverApi.capabilities(sessionId, refresh);
      // Dropped meanwhile (the session closed): do not bring it back.
      if (!get().bySession[sessionId]) return;
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: { status: 'ready', caps } } }));
    } catch (e) {
      if (!get().bySession[sessionId]) return;
      set((s) => ({
        bySession: {
          ...s.bySession,
          [sessionId]: { status: 'error', message: describeError(e) },
        },
      }));
    }
  };
  return {
    bySession: {},
    ensure: async (sessionId) => {
      const cur = get().bySession[sessionId];
      if (cur && cur.status !== 'error') return;
      await load(sessionId, false);
    },
    refresh: (sessionId) => load(sessionId, true),
    drop: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.bySession)) return s;
        const next = { ...s.bySession };
        delete next[sessionId];
        return { bySession: next };
      }),
  };
});
