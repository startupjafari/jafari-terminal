import type { SessionInfo, TeamCatalog, TeamVia } from '@jafari-terminal/shared-types';
import type {
  AccessibleServer,
  GatewayRoute,
  ServerAccess,
} from '@jafari-terminal/shared-types/team';

import { t, type MessageKey } from '../../shared/i18n';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';

/**
 * Servers behind the team's SSH gateway (docs/teams/CLIENT_IPC.md, «Серверы за
 * шлюзом»). The core alone decides the path; this only reads the catalog to
 * say it before connecting and reads `SessionInfo.kind` to say it afterwards.
 */

/** How a server is reached; a catalog of an older Team Server says nothing: directly. */
export function serverAccess(server: Pick<AccessibleServer, 'access'>): ServerAccess {
  return server.access ?? 'direct';
}

/** «Через шлюз» / «Напрямую или через шлюз»; null for a plain direct server. */
export function accessLabel(access: ServerAccess): string | null {
  return access === 'direct' ? null : t(`team.gateway.access.${access}` as MessageKey);
}

/** Whether a connection by this path is recorded, as the catalog says. */
export function recordedVia(
  server: Pick<AccessibleServer, 'access' | 'recorded'>,
  via: TeamVia = 'auto',
): boolean {
  if (!server.recorded) return false;
  const access = serverAccess(server);
  // `both` goes directly unless the gateway is asked for; only the gateway records.
  return access === 'gateway' || (access === 'both' && via === 'gateway');
}

/** What the «recorded» marker of a server means, in a sentence. */
export function recordedHint(server: Pick<AccessibleServer, 'access' | 'recorded'>): string {
  return t(
    serverAccess(server) === 'both' ? 'team.gateway.recorded.both' : 'team.gateway.recorded.only',
  );
}

/** The member's gateway route to a server, from the cached catalog. */
export function routeOf(
  serverId: string | null | undefined,
  catalog: Pick<TeamCatalog, 'routes'> | null = useTeam.getState().catalog,
): GatewayRoute | undefined {
  // A catalog cached by an older version has no `routes`.
  return serverId ? catalog?.routes?.find((r) => r.serverId === serverId) : undefined;
}

// ---- a session through the gateway ------------------------------------------------

export interface SessionGateway {
  /** The gateway's name. */
  gateway: string;
  /** The gateway records this session. */
  recorded: boolean;
}

/** The gateway a session goes through; null for a direct, personal or local one. */
export function sessionGateway(session: SessionInfo | undefined | null): SessionGateway | null {
  if (session?.kind.type !== 'ssh' || !session.kind.teamServerId) return null;
  const { teamGateway, teamRecorded } = session.kind;
  if (!teamGateway && !teamRecorded) return null;
  return { gateway: teamGateway ?? '', recorded: teamRecorded === true };
}

/**
 * Whether file transfer is off for a session: it goes through the gateway and
 * its route does not allow SFTP (the core answers `team.sftp_not_allowed`).
 */
export function sftpBlocked(
  session: SessionInfo | undefined | null,
  catalog: Pick<TeamCatalog, 'routes'> | null = useTeam.getState().catalog,
): boolean {
  if (session?.kind.type !== 'ssh' || !session.kind.teamGateway) return false;
  return routeOf(session.kind.teamServerId, catalog)?.allowSftp !== true;
}

/** The same, following the session and the catalog (a component's view). */
export function useSftpBlocked(sessionId: string | null | undefined): boolean {
  const session = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const catalog = useTeam((s) => s.catalog);
  return sftpBlocked(session, catalog);
}
