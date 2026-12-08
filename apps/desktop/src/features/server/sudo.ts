import { create } from 'zustand';
import type { SudoInput } from '@jafari-terminal/shared-types';

import { useSessions } from '../../stores/sessions';

/**
 * How a server's modules (Docker, Log Viewer) run their commands: as the
 * login user, with passwordless sudo (`sudo -n`), or with a password typed
 * once per connection (ТЗ §26: sudo only when the user asks). The password
 * lives here, in memory, until the session closes — never stored, never put
 * on a command line (the core feeds it to `sudo -S` on stdin).
 */
export type SudoMode = SudoInput['mode'];

interface SudoState {
  bySession: Record<string, SudoInput>;
  set: (sessionId: string, input: SudoInput) => void;
  drop: (sessionId: string) => void;
}

const NONE: SudoInput = { mode: 'none' };

export const useSudo = create<SudoState>((set) => ({
  bySession: {},
  set: (sessionId, input) => set((s) => ({ bySession: { ...s.bySession, [sessionId]: input } })),
  drop: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.bySession)) return s;
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));

/** The choice for a session ('none' until the user picks one). */
export function sudoOf(state: Pick<SudoState, 'bySession'>, sessionId: string): SudoInput {
  return state.bySession[sessionId] ?? NONE;
}

export function useSudoInput(sessionId: string): SudoInput {
  return useSudo((s) => sudoOf(s, sessionId));
}

// A closed session takes its password with it.
useSessions.subscribe((s) => {
  const { bySession, drop } = useSudo.getState();
  for (const id of Object.keys(bySession)) {
    if (!s.sessions[id]) drop(id);
  }
});
