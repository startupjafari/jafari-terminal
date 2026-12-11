import type { TeamServer } from '@jafari-terminal/shared-types/team';

/**
 * State of a server's agent as the Team Server judges it (phase 2): the server
 * compares the agent's KRL version and last poll with the space's thresholds
 * (`SecuritySettings.revocationLagSecs`, `agentSilenceSecs`) and answers
 * `lagging` + `lagReason`. The console no longer guesses with its own timer.
 *
 * `error`: the agent is in touch and up to date but reported a problem
 * applying its configuration (`lastError`).
 */
export type AgentHealth = 'notEnrolled' | 'ok' | 'krlBehind' | 'stale' | 'neverSeen' | 'error';

export function agentHealth(server: TeamServer): AgentHealth {
  const a = server.agent;
  if (!a.enrolled) return 'notEnrolled';
  if (a.lagging) {
    if (a.lagReason === 'krl') return 'krlBehind';
    return a.lastSeenAt === null ? 'neverSeen' : 'stale';
  }
  if (a.lastError || a.sshdOk === false) return 'error';
  return 'ok';
}

/** Servers where a revocation may not have landed yet (threat T10). */
export function isRevocationLagging(server: TeamServer): boolean {
  return server.agent.enrolled && server.agent.lagging === true;
}

/** The agent has applied an older configuration than the server expects. */
export function isConfigBehind(server: TeamServer): boolean {
  const { appliedConfigVersion: applied, expectedConfigVersion: expected } = server.agent;
  return expected != null && (applied ?? -1) < expected;
}
