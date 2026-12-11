import type { SessionInfo, SessionState } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { teamServerOf } from './ids';

/**
 * The team catalog as lists: filtering, grouping by server group and the
 * session state per server. Pure — the sidebar's tree model and the «Команда»
 * page share it.
 */

/** Whether `text` (a lower-cased query) names the server: its name, address, group or a user. */
export function teamServerMatches(server: AccessibleServer, query: string): boolean {
  if (!query) return true;
  return [server.name, server.host, server.group ?? '', ...server.osUsers].some((f) =>
    f.toLocaleLowerCase().includes(query),
  );
}

const RANK: Record<SessionState, number> = {
  connected: 6,
  connecting: 5,
  reconnecting: 5,
  idle: 4,
  error: 3,
  disconnected: 2,
  closing: 1,
};

/** The most telling state among each team server's sessions (connected wins). */
export function teamSessionStates(
  sessions: Readonly<Record<string, SessionInfo>>,
): Record<string, SessionState> {
  const out: Record<string, SessionState> = {};
  for (const s of Object.values(sessions)) {
    const id = teamServerOf(s);
    if (!id) continue;
    const prev = out[id];
    if (!prev || RANK[s.state] > RANK[prev]) out[id] = s.state;
  }
  return out;
}

export interface TeamGroup {
  /** The group's name; null — servers without a group. */
  name: string | null;
  servers: AccessibleServer[];
}

const byName = (a: string, b: string) =>
  a.localeCompare(b, 'ru', { numeric: true, sensitivity: 'base' });

/** Team servers by server group (named groups by name, then the ungrouped), filtered. */
export function groupTeamServers(servers: readonly AccessibleServer[], filter = ''): TeamGroup[] {
  const q = filter.trim().toLocaleLowerCase();
  const groups = new Map<string | null, AccessibleServer[]>();
  for (const s of servers) {
    if (!teamServerMatches(s, q)) continue;
    const key = s.group?.trim() || null;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : byName(a, b)))
    .map(([name, list]) => ({ name, servers: list.sort((x, y) => byName(x.name, y.name)) }));
}
