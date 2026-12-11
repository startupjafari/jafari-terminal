import type { TeamServer } from '@jafari-terminal/shared-types/team';

/**
 * Certificates-only enforcement of a server: what the catalog wants
 * (`TeamServer.enforceCertificatesOnly`) against what the agent last said is
 * really in effect (`AgentState.enforcement`: `on`, `off`,
 * `on, with exceptions: …`, `pending: …`, `not in effect: …`, or empty when it
 * has never said).
 */
export type EnforcementKind =
  /** Not wanted and not in effect. */
  | 'off'
  /** Wanted and in effect. */
  | 'on'
  /** In effect, but some sshd settings still let other logins through. */
  | 'exceptions'
  /** Wanted; the agent waits for the first certificate login before locking the rest out. */
  | 'pending'
  /** Wanted, but sshd does not honour it: passwords or personal keys still work. */
  | 'notInEffect'
  /** Wanted, and the agent has not reported yet. */
  | 'unreported'
  /** Switched off in the catalog, but the agent still reports it on. */
  | 'turningOff';

export interface EnforcementState {
  wanted: boolean;
  kind: EnforcementKind;
  /** The agent's own explanation after the colon; empty when there is none. */
  detail: string;
  /** Unix seconds of the agent's statement, if it made one. */
  at: number | undefined;
}

function after(text: string, prefix: string): string | undefined {
  return text.startsWith(prefix) ? text.slice(prefix.length).trim() : undefined;
}

export function enforcementState(server: TeamServer): EnforcementState {
  const wanted = server.enforceCertificatesOnly === true;
  const said = (server.agent.enforcement ?? '').trim();
  const at = server.agent.enforcementAt;
  const state = (kind: EnforcementKind, detail = ''): EnforcementState => ({
    wanted,
    kind,
    detail,
    at,
  });

  const exceptions = after(said, 'on, with exceptions:');
  const effective = said === 'on' || exceptions !== undefined;
  if (!wanted) return effective ? state('turningOff', exceptions ?? '') : state('off');

  if (said === 'on') return state('on');
  if (exceptions !== undefined) return state('exceptions', exceptions);
  const pending = after(said, 'pending:');
  if (pending !== undefined) return state('pending', pending);
  const notInEffect = after(said, 'not in effect:');
  if (notInEffect !== undefined) return state('notInEffect', notInEffect);
  // `off` or nothing while it is wanted: the agent has not caught up (or is not enrolled).
  return state('unreported');
}

/** Password or personal-key logins are still possible although the catalog forbids them. */
export function enforcementGap(state: EnforcementState): boolean {
  return (
    state.wanted &&
    (state.kind === 'pending' || state.kind === 'notInEffect' || state.kind === 'unreported')
  );
}
