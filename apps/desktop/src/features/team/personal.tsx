import { ShieldOff } from 'lucide-react';

import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { personalServersBlocked, useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';

/**
 * `personalServersAllowed = false`: the core only reports the space's policy,
 * the UI enforces it while the installation is in the space. Personal servers
 * are not deleted — their lists are hidden, creating and connecting is off —
 * and they come back after signing out of the team.
 */
export function personalForbiddenText(): string {
  return t('team.personal.forbidden', {
    space: useTeam.getState().status?.space?.spaceName ?? '',
  });
}

/** True (after saying why) when personal servers are off: the caller stops. */
export function refusePersonalServers(): boolean {
  if (!personalServersBlocked()) return false;
  toast.info(personalForbiddenText());
  return true;
}

/** Stands in for a page of personal servers, tunnels or history while they are off. */
export function PersonalServersOff() {
  // Re-rendered with the status: the space's name is in the text.
  useTeam((s) => s.status);
  return (
    <PanelLayout>
      <Panel aria-label={t('team.personal.forbiddenShort')} className="flex-1">
        <EmptyState
          icon={<ShieldOff />}
          title={t('team.personal.forbiddenShort')}
          description={personalForbiddenText()}
        />
      </Panel>
    </PanelLayout>
  );
}
