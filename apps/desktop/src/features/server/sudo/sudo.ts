import { useState } from 'react';
import type { SudoAccess, SudoChoice } from '@jafari-terminal/shared-types';

import { useCapabilities } from '../capabilities';

export type SudoMode = SudoChoice['mode'];

/** The starting mode for what the server allows (ТЗ §26: root only when asked). */
export function defaultSudoMode(access: SudoAccess | undefined): SudoMode {
  return access === 'passwordless' ? 'nonInteractive' : 'none';
}

/** What a call sends; a password mode without a password sends none. */
export function toChoice(mode: SudoMode, password: string): SudoChoice {
  if (mode === 'password') return password ? { mode, password } : { mode: 'none' };
  return { mode };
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
}

/**
 * The per-section sudo choice. The password lives in this component's state
 * only: it is never stored, and it is gone when the section closes.
 */
export function useSudo(sessionId: string): SudoState {
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  const access = entry && 'caps' in entry ? entry.caps?.sudo : undefined;
  const [picked, setMode] = useState<SudoMode | null>(null);
  const [password, setPassword] = useState('');
  const mode = picked ?? defaultSudoMode(access);
  return {
    access,
    mode,
    setMode,
    password,
    setPassword,
    choice: toChoice(mode, password),
    missingPassword: mode === 'password' && !password,
  };
}
