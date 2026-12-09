import { Inbox, KeyRound, Server } from 'lucide-react';
import type { TeamStatus } from '@jafari-terminal/shared-types';

import { PageHeader } from '../../components/PageHeader';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { PanelLayout } from '../../shared/ui/panel';
import { SegmentedTabs, type SegmentedTabItem } from '../../shared/ui/segmented-tabs';
import { useTeam } from '../../stores/team';
import { useTeamAccessFollow } from '../../stores/teamAccess';
import { AccessView } from './AccessView';
import { TeamAdminButton } from './AdminButton';
import { formatTeamTime } from './format';
import { InboxView } from './InboxView';
import { TeamServersPanel } from './TeamServersPanel';
import { setTeamTab, useTeamUi, type TeamTab } from './ui';

/**
 * The «Команда» page: the team space's servers and, from phase 2, access on
 * request and the requests awaiting this member's decision — each part shown
 * only when the core says the member may use it (`capabilities`). The header
 * carries the grants in force and «Управление командой» for roles with the
 * web admin.
 */
export function TeamView() {
  useTeamAccessFollow();
  const status = useTeam((s) => s.status);
  const chosen = useTeamUi((s) => s.tab);
  const caps = status?.capabilities;
  const access = status?.access;
  const tabs = teamTabs(status);
  // A part the member may no longer use (signed out, role changed): back to the servers.
  const tab: TeamTab = tabs.some((x) => x.value === chosen) ? chosen : 'servers';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={t('team.title')}
        subtitle={status?.space?.spaceName}
        tabs={
          tabs.length > 1 ? (
            <SegmentedTabs<TeamTab>
              aria-label={t('team.tabs')}
              value={tab}
              onChange={setTeamTab}
              items={tabs}
            />
          ) : undefined
        }
        actions={
          status && ((access?.activeGrants ?? 0) > 0 || caps?.openAdmin) ? (
            <>
              <GrantsBadge status={status} />
              <TeamAdminButton />
            </>
          ) : undefined
        }
      />
      <PanelLayout>
        {tab === 'access' ? (
          <AccessView />
        ) : tab === 'approvals' ? (
          <InboxView />
        ) : (
          <TeamServersPanel className="flex-1" />
        )}
      </PanelLayout>
    </div>
  );
}

/** The parts of the page this member may use, with their counts. */
function teamTabs(status: TeamStatus | null): SegmentedTabItem<TeamTab>[] {
  const caps = status?.state === 'signedIn' ? status.capabilities : undefined;
  const access = status?.access;
  const tabs: SegmentedTabItem<TeamTab>[] = [
    { value: 'servers', label: t('team.tab.servers'), icon: Server },
  ];
  if (caps?.requestAccess)
    tabs.push({
      value: 'access',
      label: t('team.tab.access'),
      icon: KeyRound,
      count: access?.pendingMine ?? 0,
    });
  if (caps?.approveAccess)
    tabs.push({
      value: 'approvals',
      label: t('team.tab.approvals'),
      icon: Inbox,
      count: access?.awaitingMyDecision ?? 0,
      countTone: 'accent',
    });
  return tabs;
}

/** Access grants in force and when the first one ends; nothing without one. */
export function GrantsBadge({ status }: { status: TeamStatus }) {
  // A core older than phase 2 sends no counts.
  const { activeGrants = 0, nextGrantEnd = null } = status.access ?? {};
  if (activeGrants <= 0 || nextGrantEnd === null) return null;
  const time = formatTeamTime(nextGrantEnd);
  return (
    <Badge
      variant="success"
      data-testid="team-grants"
      title={t('team.grants.hint', { count: activeGrants, time })}
    >
      <KeyRound aria-hidden className="size-3.5" />
      {t('team.grants.badge', { count: activeGrants, time })}
    </Badge>
  );
}
