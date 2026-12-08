import { useMemo } from 'react';
import { create } from 'zustand';
import type { SudoAccess, SudoChoice } from '@jafari-terminal/shared-types';

import { onIpcError } from '../../../ipc/api';
import { useSessions } from '../../../stores/sessions';
import { useCapabilities } from '../capabilities';

/**
 * The one sudo choice of a server's modules (ADR-0034, ТЗ §26 «безопасная
 * работа с sudo»): as the login user (the default), `sudo -n`, or `sudo -S`
 * with a password. One choice per connection, shared by every section: the
 * password is typed once, held in memory only until the session closes —
 * never stored, never logged, never on a command line (the core feeds it to
 * `sudo -S` on stdin).
 */
export type SudoMode = SudoChoice['mode'];

interface Entry {
  mode: SudoMode;
  password: string;
  /** Bumped on every change: loaders re-run when a password is retyped. */
  rev: number;
}

interface SudoStore {
  bySession: Record<string, Entry>;
  set: (sessionId: string, patch: Partial<Omit<Entry, 'rev'>>) => void;
  drop: (sessionId: string) => void;
}

const NONE: SudoChoice = { mode: 'none' };

export const useSudoStore = create<SudoStore>((set) => ({
  bySession: {},
  set: (sessionId, patch) =>
    set((s) => {
      const prev = s.bySession[sessionId] ?? { mode: 'none', password: '', rev: 0 };
      const next = { ...prev, ...patch, rev: prev.rev + 1 };
      // Leaving password mode forgets the password.
      if (next.mode !== 'password') next.password = '';
      return { bySession: { ...s.bySession, [sessionId]: next } };
    }),
  drop: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.bySession)) return s;
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));

/**
 * What a call sends: never root unless asked, nothing when the login user is
 * root already or the server has no sudo, never an empty password.
 */
export function toChoice(
  access: SudoAccess | undefined,
  entry: Pick<Entry, 'mode' | 'password'> | undefined,
): SudoChoice {
  if (!entry || access === 'root' || access === 'unavailable') return NONE;
  if (entry.mode === 'password') {
    return entry.password ? { mode: 'password', password: entry.password } : NONE;
  }
  return { mode: entry.mode };
}

/** The modes worth offering on a server with this sudo access (ТЗ §25). */
export function sudoModes(access: SudoAccess | undefined): SudoMode[] {
  if (access === 'passwordless') return ['none', 'nonInteractive'];
  if (access === 'password') return ['none', 'password'];
  return ['none', 'nonInteractive', 'password'];
}

function accessOf(sessionId: string): SudoAccess | undefined {
  const e = useCapabilities.getState().bySession[sessionId];
  return e && 'caps' in e ? e.caps?.sudo : undefined;
}

/** The current choice outside React (stores, loaders). */
export function getSudoChoice(sessionId: string): SudoChoice {
  return toChoice(accessOf(sessionId), useSudoStore.getState().bySession[sessionId]);
}

/** sudo refused the password: forget it, so it is not sent again. */
export function forgetSudoPassword(sessionId: string): void {
  const e = useSudoStore.getState().bySession[sessionId];
  if (e?.password) useSudoStore.getState().set(sessionId, { password: '' });
}

export interface SudoState {
  access: SudoAccess | undefined;
  mode: SudoMode;
  setMode: (m: SudoMode) => void;
  password: string;
  setPassword: (p: string) => void;
  /** What to pass to the core now. */
  choice: SudoChoice;
  /** Password mode picked but nothing typed yet. */
  missingPassword: boolean;
  /** A key for loaders: changes when the choice is changed (never holds the password). */
  key: string;
}

/** The session's sudo choice, for a section. */
export function useSudo(sessionId: string): SudoState {
  const caps = useCapabilities((s) => s.bySession[sessionId]);
  const access = caps && 'caps' in caps ? caps.caps?.sudo : undefined;
  const entry = useSudoStore((s) => s.bySession[sessionId]);
  const set = useSudoStore((s) => s.set);
  const mode = entry?.mode ?? 'none';
  const password = entry?.password ?? '';
  // Stable while nothing changes: sections use it as an effect dependency.
  const choice = useMemo(() => toChoice(access, entry), [access, entry]);
  return {
    access,
    mode,
    setMode: (m) => set(sessionId, { mode: m }),
    password,
    setPassword: (p) => set(sessionId, { password: p }),
    choice,
    missingPassword: mode === 'password' && !password && access !== 'root',
    key: `${choice.mode}:${entry?.rev ?? 0}`,
  };
}

/** Just what to send, for a section that does not show the control. */
export function useSudoChoice(sessionId: string): SudoChoice {
  return useSudo(sessionId).choice;
}

// sudo refused the password: it is not sent again (each try is a failed
// attempt in the server's auth log, and enough of them lock the account).
onIpcError((_cmd, args, error) => {
  if (error.code === 'remote.sudo_denied' && typeof args?.sessionId === 'string') {
    forgetSudoPassword(args.sessionId);
  }
});

// A closed session takes its password with it.
useSessions.subscribe((s) => {
  const { bySession, drop } = useSudoStore.getState();
  for (const id of Object.keys(bySession)) {
    if (!s.sessions[id]) drop(id);
  }
});
