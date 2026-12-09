import { useState } from 'react';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field } from '../../components/Field';
import { t } from '../../shared/i18n';
import { useTeam } from '../../stores/team';
import { EnvironmentBadge, environmentLabel } from '../server/environment';
import { connectTeamServer } from './connect';
import { defaultOsUser, teamAddress, teamEnvironment } from './ids';
import { pickTeamOsUser, showTeamServerDetails, useTeamUi } from './ui';

/** The team dialogs of the main window: «Подключить как…» and a server's details. */
export function TeamDialogs() {
  return (
    <>
      <PickUserDialog />
      <ServerDetailsDialog />
    </>
  );
}

/**
 * Which OS user to connect as, when the server offers several and none was
 * picked before (or «Подключить как…» was asked). The choice is remembered
 * per server on this computer.
 */
function PickUserDialog() {
  const server = useTeamUi((s) => s.pickUser);
  const close = () => pickTeamOsUser(null);
  return (
    <Dialog
      open={server !== null}
      title={t('team.pickUser.title', { server: server?.name ?? '' })}
      onClose={close}
      width={420}
    >
      {server && <PickUserForm key={server.id} server={server} onClose={close} />}
    </Dialog>
  );
}

function PickUserForm({ server, onClose }: { server: AccessibleServer; onClose: () => void }) {
  const [user, setUser] = useState(() => defaultOsUser(server) ?? server.osUsers[0] ?? '');
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        onClose();
        void connectTeamServer(server, user);
      }}
    >
      <Field label={t('team.pickUser.label')} hint={t('team.pickUser.hint')}>
        {(id) => (
          <Choice
            id={id}
            value={user}
            onChange={setUser}
            options={server.osUsers.map((u) => ({ value: u, label: u }))}
          />
        )}
      </Field>
      <DialogActions
        primary={{ label: t('team.pickUser.connect'), submit: true, disabled: !user }}
        cancel={onClose}
      />
    </form>
  );
}

/** A team server's catalog entry, read-only, and what is not there for it yet. */
function ServerDetailsDialog() {
  const server = useTeamUi((s) => s.details);
  const space = useTeam((s) => s.status?.space?.spaceName ?? '');
  const close = () => showTeamServerDetails(null);
  const env = server ? teamEnvironment(server.environment) : undefined;
  return (
    <Dialog
      open={server !== null}
      title={t('team.details.title', { server: server?.name ?? '' })}
      description={t('team.details.source', { space })}
      onClose={close}
      width={480}
    >
      {server && (
        <div className="flex flex-col gap-3 text-body">
          <dl className="grid grid-cols-[--spacing(32)_1fr] items-baseline gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-3">
            <dt className="text-caption text-muted-foreground">{t('team.details.address')}</dt>
            <dd className="font-mono break-all" data-selectable>
              {teamAddress(server)}
            </dd>
            <dt className="text-caption text-muted-foreground">{t('team.details.environment')}</dt>
            <dd className="flex items-center gap-2">
              <EnvironmentBadge env={env} />
              {env && environmentLabel(env)}
            </dd>
            <dt className="text-caption text-muted-foreground">{t('team.details.group')}</dt>
            <dd>{server.group || t('team.servers.noGroup')}</dd>
            <dt className="text-caption text-muted-foreground">{t('team.servers.users')}</dt>
            <dd className="font-mono break-words" data-selectable>
              {server.osUsers.length > 0 ? server.osUsers.join(', ') : t('team.servers.noUsers')}
            </dd>
            {server.notes && (
              <>
                <dt className="text-caption text-muted-foreground">{t('team.details.notes')}</dt>
                <dd className="break-words whitespace-pre-wrap" data-selectable>
                  {server.notes}
                </dd>
              </>
            )}
          </dl>
          <p className="text-caption text-muted-foreground">{t('team.details.tunnels')}</p>
        </div>
      )}
    </Dialog>
  );
}
