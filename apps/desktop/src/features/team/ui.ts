import { create } from 'zustand';
import type { TeamVia } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

/** The parts of the «Команда» page. */
export type TeamTab = 'servers' | 'access' | 'approvals';

/** The team dialogs of a window: one of each, opened from anywhere. */
interface TeamUi {
  /** The part of the «Команда» page on screen. */
  tab: TeamTab;
  /** The sign-in dialog. */
  signIn: boolean;
  /** Counts its openings: each one starts the flow over. */
  signInSeq: number;
  /** The server whose OS user is being picked before connecting. */
  pickUser: AccessibleServer | null;
  /** The path asked for along with it («Через шлюз»); undefined — the core decides. */
  pickVia?: TeamVia;
  /** The server whose details are shown. */
  details: AccessibleServer | null;
}

export const useTeamUi = create<TeamUi>(() => ({
  tab: 'servers',
  signIn: false,
  signInSeq: 0,
  pickUser: null,
  details: null,
}));

export function openTeamSignIn() {
  useTeamUi.setState((s) => ({ signIn: true, signInSeq: s.signInSeq + 1 }));
}

export function closeTeamSignIn() {
  useTeamUi.setState({ signIn: false });
}

export function showTeamServerDetails(server: AccessibleServer | null) {
  useTeamUi.setState({ details: server });
}

export function pickTeamOsUser(server: AccessibleServer | null, via?: TeamVia) {
  useTeamUi.setState({ pickUser: server, pickVia: server ? via : undefined });
}

export function setTeamTab(tab: TeamTab) {
  useTeamUi.setState({ tab });
}
