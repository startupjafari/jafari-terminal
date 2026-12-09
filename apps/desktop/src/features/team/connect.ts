import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import type { CtxItem } from '../../app/contextMenu';
import { t } from '../../shared/i18n';
import { useLayout } from '../../stores/layout';
import { teamConnectBlock, useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { describeTeamError } from './errors';
import { defaultOsUser, rememberOsUser, teamAddress, teamProfileId } from './ids';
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
 * else the one picked last, else the «Подключить как…» dialog.
 */
export async function connectTeamServer(server: AccessibleServer, osUser?: string) {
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
    pickTeamOsUser(server);
    return;
  }
  rememberOsUser(server.id, user);
  useUi.getState().setView('terminals');
  await useLayout.getState().newTab({ type: 'ssh', profileId: teamProfileId(server.id, user) });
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
  ];
}
