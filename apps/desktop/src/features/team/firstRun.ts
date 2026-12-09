import { create } from 'zustand';
import type { TeamStatus } from '@jafari-terminal/shared-types';

/**
 * The first start's one question — «Как будете работать?» — and when to ask
 * it: only on a genuinely fresh installation, in the first window. Anyone who
 * already has servers, groups, a connection history, a team account or traces
 * of having used the app (a resized sidebar, a remembered Settings pane…) is
 * never interrupted: the answer is recorded as `existing` for them. Kept in
 * localStorage, as the rest of the UI-only state.
 */
export const FIRST_RUN_KEY = 'jafari-terminal.firstRun.mode';

export type FirstRunChoice = 'personal' | 'team' | 'existing';

/** UI state only a person who has used the app leaves behind (not start-up caches). */
const USED_KEYS = [
  'jafari-terminal.sidebar.width',
  'jafari-terminal.sidebar.closedNodes',
  'jafari-terminal.settings.pane',
  'jafari-terminal.statusBar.visible',
  'jafari-terminal.inspector.width',
  'jafari-terminal.snippetsPane',
  'jafari-terminal.metrics.known',
  'jafari-terminal.server.sections',
];

export function firstRunChoice(): FirstRunChoice | null {
  try {
    const v = localStorage.getItem(FIRST_RUN_KEY);
    return v === 'personal' || v === 'team' || v === 'existing' ? v : null;
  } catch {
    // Storage unavailable: never ask rather than ask on every start.
    return 'existing';
  }
}

export function recordFirstRun(choice: FirstRunChoice) {
  try {
    localStorage.setItem(FIRST_RUN_KEY, choice);
  } catch {
    // Storage unavailable: `firstRunChoice` then answers `existing`.
  }
}

function usedBefore(): boolean {
  try {
    return USED_KEYS.some((k) => localStorage.getItem(k) !== null);
  } catch {
    return true;
  }
}

export interface InstallFacts {
  profiles: number;
  groups: number;
  history: number;
  team: TeamStatus | null;
}

/** Whether this start is the first one of a fresh installation. */
export function isFreshInstall(facts: InstallFacts): boolean {
  if (firstRunChoice() !== null || usedBefore()) return false;
  if (facts.profiles > 0 || facts.groups > 0 || facts.history > 0) return false;
  // Already in a space (signed in from the CLI, or the session ended): nothing to ask.
  return !facts.team || (facts.team.mode === 'personal' && facts.team.state === 'signedOut');
}

export const useFirstRun = create<{ open: boolean }>(() => ({ open: false }));

/**
 * Asks on a fresh installation; otherwise records that there is nothing to
 * ask, so a later empty state (every server deleted) does not bring the
 * question back.
 */
export function offerModeChoice(facts: InstallFacts) {
  if (firstRunChoice() !== null) return;
  if (isFreshInstall(facts)) useFirstRun.setState({ open: true });
  else recordFirstRun('existing');
}

export function answerFirstRun(choice: 'personal' | 'team') {
  recordFirstRun(choice);
  useFirstRun.setState({ open: false });
}
