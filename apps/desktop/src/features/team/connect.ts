import type { TeamVia } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import type { CtxItem } from '../../app/contextMenu';
import { t } from '../../shared/i18n';
import { useLayout } from '../../stores/layout';
import { teamConnectBlock, useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { describeTeamError } from './errors';
import { recordedVia, serverAccess } from './gateway';
import { defaultOsUser, rememberOsUser, requestVia, teamAddress, teamProfileId } from './ids';
import { canPrepareServers, openPrepare } from './prepare';
import { pickTeamOsUser, showTeamServerDetails } from './ui';

/**
 * Commands on team servers: connect (as one of the allowed OS users), copy the
 * address, details. A team server is read-only here — the space's
 * administrators maintain the catalog — so there is no edit, duplicate or
 * delete.
 */

/** Why connecting cannot work right now, in words; null — it can. */
export function teamConnectBlockText(): string | null {
  const code = teamConnectBlock(useTeam.getState().status);
  return code ? describeTeamError({ code }) : null;
}

/**
 * A new terminal tab on a team server. Without `osUser`: the only allowed one,
 * else the one picked last, else the «Подключить как…» dialog. `via` is the
 * explicit «Через шлюз» of a server reachable both ways; without it the core
 * decides (directly when it may, through the gateway when it must).
 */
export async function connectTeamServer(
  server: AccessibleServer,
  osUser?: string,
  via?: TeamVia,
) {
  const blocked = teamConnectBlockText();
  if (blocked) {
    toast.error(blocked);
    return;
  }
  if (server.osUsers.length === 0) {
    toast.error(t('team.servers.noUsers'));
    return;
  }
  const user = osUser ?? defaultOsUser(server);
  if (!user) {
    pickTeamOsUser(server, via);
    return;
  }
  rememberOsUser(server.id, user);
  useUi.getState().setView('terminals');
  const profileId = teamProfileId(server.id, user);
  requestVia(profileId, via);
  try {
    await useLayout.getState().newTab({ type: 'ssh', profileId });
  } finally {
    // Not taken (the tab did not start): it must not leak into a later connection.
    requestVia(profileId, undefined);
  }
}

/** «Через шлюз (с записью)» / «Через шлюз» — the second way to a server reachable both ways. */
export function gatewayActionLabel(server: Pick<AccessibleServer, 'access' | 'recorded'>): string {
  return t(
    recordedVia(server, 'gateway') ? 'team.gateway.connectRecorded' : 'team.gateway.connect',
  );
}

export async function copyTeamAddress(server: AccessibleServer) {
  try {
    await navigator.clipboard.writeText(teamAddress(server));
    toast.success(t('team.servers.hostCopied'));
  } catch {
    toast.error('Нет доступа к буферу обмена');
  }
}

/** The context menu of a team server: only what makes sense for a read-only entry. */
export function teamServerMenu(server: AccessibleServer): CtxItem[] {
  const users = server.osUsers;
  return [
    { label: t('team.servers.connect'), action: () => connectTeamServer(server) },
    // Reachable both ways: «Подключить» goes directly, this one through the gateway.
    serverAccess(server) === 'both' && {
      label: gatewayActionLabel(server),
      action: () => connectTeamServer(server, undefined, 'gateway'),
    },
    users.length > 1 && {
      label: t('team.servers.connectAs'),
      items: users.map((user) => ({
        label: user,
        checked: defaultOsUser(server) === user,
        action: () => connectTeamServer(server, user),
      })),
    },
    'separator',
    { label: t('team.servers.copyHost'), action: () => copyTeamAddress(server) },
    { label: t('team.servers.details'), action: () => showTeamServerDetails(server) },
    canPrepareServers() && 'separator',
    canPrepareServers() && {
      label: t('team.prepare.menu'),
      action: () => openPrepare({ serverId: server.id }),
    },
  ];
}
