import type { Environment, SessionInfo, TeamVia } from '@jafari-terminal/shared-types';
import type {
  AccessibleServer,
  Environment as TeamEnvironment,
} from '@jafari-terminal/shared-types/team';

/**
 * A team session is an SSH pane whose `profileId` is `team:<server id>:<os user>`
 * (docs/teams/CLIENT_IPC.md): the same id the core gives the session, so tabs,
 * splits, SFTP and «Дублировать» work on it like on a saved profile. It is not
 * a row of the profiles table.
 */
const PREFIX = 'team:';

export function teamProfileId(serverId: string, osUser: string): string {
  return `${PREFIX}${serverId}:${osUser}`;
}

export function isTeamProfileId(profileId: string | null | undefined): boolean {
  return !!profileId && profileId.startsWith(PREFIX);
}

/** The server and OS user of a team `profileId`; null for a personal profile's id. */
export function parseTeamProfileId(
  profileId: string | null | undefined,
): { serverId: string; osUser: string } | null {
  if (!profileId || !profileId.startsWith(PREFIX)) return null;
  const rest = profileId.slice(PREFIX.length);
  const at = rest.indexOf(':');
  if (at <= 0 || at === rest.length - 1) return null;
  return { serverId: rest.slice(0, at), osUser: rest.slice(at + 1) };
}

/** The team server a session runs on, or null for a personal or local one. */
export function teamServerOf(session: SessionInfo | undefined | null): string | null {
  return session?.kind.type === 'ssh' ? (session.kind.teamServerId ?? null) : null;
}

/** The catalog's environment as the app's own (ADR-0014): the badges are the same. */
export function teamEnvironment(env: TeamEnvironment): Environment {
  return env === 'testing' ? 'test' : env;
}

/** `host` or `host:port` (the port only when it is not 22). */
export function teamAddress(server: Pick<AccessibleServer, 'host' | 'port'>): string {
  return server.port === 22 ? server.host : `${server.host}:${server.port}`;
}

// ---- the OS user picked last, per server (this computer only) -------------------

const OS_USERS_KEY = 'jafari-terminal.team.osUsers';

function readUsers(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OS_USERS_KEY) ?? '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, user] of Object.entries(v)) if (typeof user === 'string') out[k] = user;
    return out;
  } catch {
    return {};
  }
}

export function rememberOsUser(serverId: string, osUser: string) {
  try {
    localStorage.setItem(OS_USERS_KEY, JSON.stringify({ ...readUsers(), [serverId]: osUser }));
  } catch {
    // Storage unavailable: the choice is asked again next time.
  }
}

/** Forgets every remembered OS user (signing out of the team). */
export function forgetOsUsers() {
  try {
    localStorage.removeItem(OS_USERS_KEY);
  } catch {
    // Nothing to forget.
  }
}

/**
 * The OS user a plain «Подключить» uses: the only one, else the one picked
 * last if it is still allowed; null — the person has to choose.
 */
export function defaultOsUser(server: Pick<AccessibleServer, 'id' | 'osUsers'>): string | null {
  if (server.osUsers.length === 1) return server.osUsers[0]!;
  const last = readUsers()[server.id];
  return last && server.osUsers.includes(last) ? last : null;
}

// ---- the path asked for the next connection ---------------------------------------

/**
 * A pane's spec is `{ type: 'ssh', profileId }` — the core's own type, with no
 * room for the path. The explicit «Через шлюз» is therefore left here for the
 * one `team_connect` that follows; later reconnects are the core's (it keeps
 * the session's path and never goes around a gateway-only server).
 */
const pendingVia = new Map<string, TeamVia>();

export function requestVia(profileId: string, via: TeamVia | undefined) {
  if (via && via !== 'auto') pendingVia.set(profileId, via);
  else pendingVia.delete(profileId);
}

/** The path asked for `profileId`'s next connection, taken once. */
export function takeVia(profileId: string): TeamVia | undefined {
  const via = pendingVia.get(profileId);
  pendingVia.delete(profileId);
  return via;
}
