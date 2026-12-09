import type { Environment, SessionInfo, TeamCatalog } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { useTeam } from '../../stores/team';
import { parseTeamProfileId, teamEnvironment } from './ids';

/**
 * «<server> · <os user>» for a team session's tab and pane: the server's name
 * from the catalog (or `fallback`, the name the session carries, when the
 * server has left the catalog).
 */
export function teamTitle(serverId: string, osUser: string, fallback?: string): string {
  const name =
    useTeam.getState().catalog?.servers.find((s) => s.id === serverId)?.name ??
    fallback ??
    t('team.session.unknownServer');
  return t('team.session.title', { server: name, user: osUser });
}

/** A team session's title; null for any other session. */
export function teamSessionTitle(session: SessionInfo | undefined | null): string | null {
  if (session?.kind.type !== 'ssh' || !session.kind.teamServerId) return null;
  return teamTitle(session.kind.teamServerId, session.kind.username, session.kind.profileName);
}

/** A team pane spec's title (`team:<server>:<os user>`); null for a personal profile's id. */
export function teamSpecTitle(profileId: string): string | null {
  const team = parseTeamProfileId(profileId);
  return team ? teamTitle(team.serverId, team.osUser) : null;
}

/**
 * The environment of the team server behind `profileId`, as the app's own
 * (the same PROD/STAGE/DEV/TEST badge as a personal server's); undefined for a
 * personal profile's id or a server no longer in the catalog.
 */
export function teamEnvironmentOf(
  profileId: string | null | undefined,
  catalog: TeamCatalog | null = useTeam.getState().catalog,
): Environment | undefined {
  const team = parseTeamProfileId(profileId);
  const server = team && catalog?.servers.find((s) => s.id === team.serverId);
  return server ? teamEnvironment(server.environment) : undefined;
}
