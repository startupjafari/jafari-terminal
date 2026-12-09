import type { TeamServer } from '@jafari-terminal/shared-types/team';

/**
 * An agent polls every 30 s by default (ARCHITECTURE §3.4). Ten missed polls
 * is «not seen recently»: its server may be running on a stale KRL (threat T10).
 */
export const AGENT_STALE_SECS = 300;

export type AgentHealth = 'notEnrolled' | 'ok' | 'krlBehind' | 'stale' | 'neverSeen';

/** State of a server's agent against the space's current KRL version. */
export function agentHealth(
  server: TeamServer,
  spaceKrlVersion: number | undefined,
  now: number,
): AgentHealth {
  const a = server.agent;
  if (!a.enrolled) return 'notEnrolled';
  if (a.lastSeenAt === null) return 'neverSeen';
  if (now - a.lastSeenAt > AGENT_STALE_SECS) return 'stale';
  if (spaceKrlVersion !== undefined && (a.krlVersion ?? -1) < spaceKrlVersion) {
    return 'krlBehind';
  }
  return 'ok';
}

/** Servers where a revocation may not have landed yet. */
export function isRevocationLagging(health: AgentHealth): boolean {
  return health === 'krlBehind' || health === 'stale' || health === 'neverSeen';
}
