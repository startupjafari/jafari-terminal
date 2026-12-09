import { useState, type ReactNode } from 'react';
import { Cable, FileInput, Plug, Plus, Server, SquareTerminal } from 'lucide-react';

import { Button } from '../../shared/ui/button';
import { Card } from '../../shared/ui/card';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { Skeleton } from '../../shared/ui/skeleton';
import { ListSkeleton, MetricGridSkeleton } from '../../shared/ui/skeletons';
import { useGroups } from '../../stores/groups';
import { useProfiles } from '../../stores/profiles';
import { editProfile } from '../connections/editors';
import { plural, useFleetSummary } from '../metrics/summary';
import { Attention } from './Attention';
import { importSshConfig, recentServers, useNow } from './hosts';
import { QuickConnect } from './QuickConnect';
import { RecentServers } from './RecentServers';
import { TeamServersPanel } from '../team/TeamServersPanel';
import { inTeam, personalServersBlocked, useTeam } from '../../stores/team';

/**
 * The pinned Домой tab: the start page, the whole work area wide (унификация v4).
 * Quick connect and the fleet in four numbers on top, then two equal panels that
 * share the rest of the height — the recent servers and what needs attention —
 * each scrolling inside itself. Grids follow the page's own width (container
 * queries), not the window's, and stay symmetric: 4×1 or 2×2 numbers, 2×1 or 1×2
 * panels. A working page, not a dashboard (ТЗ §3, §6); every block is a card with
 * the panel inset around and the panel gap between (ADR-0035 §8). Until the server
 * list is read, the same blocks stand as skeletons.
 */
export function HomeView() {
  const profiles = useProfiles((s) => s.profiles);
  const loaded = useProfiles((s) => s.loaded);
  const now = useNow();
  // Team mode: with no personal servers to show (none yet, or the space forbids
  // them) the page is the team's servers. With personal servers it stays as it is —
  // «Команда» is in the sidebar.
  const teamStatus = useTeam((s) => s.status);
  const teamOnly =
    inTeam(teamStatus) && (personalServersBlocked(teamStatus) || profiles.length === 0);

  return (
    <div className="@container/home flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">Домой</h1>
      {!loaded ? (
        <HomeSkeleton />
      ) : teamOnly ? (
        <PanelLayout>
          <TeamServersPanel className="flex-1" />
        </PanelLayout>
      ) : profiles.length === 0 ? (
        <PanelLayout>
          <Panel aria-label="Серверы" className="flex-1">
            <NoServers />
          </Panel>
        </PanelLayout>
      ) : (
        <PanelLayout>
          <QuickConnect />
          <Kpis />
          <PanelGrid cols={2}>
            <RecentServers servers={recentServers(profiles)} now={now} />
            <Attention servers={profiles} now={now} />
          </PanelGrid>
        </PanelLayout>
      )}
    </div>
  );
}

/** The KPI row: 4×1 on a wide page, 2×2 below 720 px (never 3 + 1). */
const KPI_ROW = 'grid shrink-0 grid-cols-2 gap-(--panel-gap) @min-[720px]/home:grid-cols-4';

/** The page before the server list is read: the same blocks, as skeletons. */
function HomeSkeleton() {
  return (
    <PanelLayout aria-busy="true">
      <Panel padded className="shrink-0">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1">
          <Skeleton className="h-(--h-control)" />
          <Skeleton className="h-(--h-control) w-64" />
          <Skeleton className="col-span-2 h-4 w-1/3 opacity-60" />
        </div>
      </Panel>
      <MetricGridSkeleton count={4} cols={4} className="hidden shrink-0 @min-[720px]/home:flex" />
      <MetricGridSkeleton count={4} cols={2} className="shrink-0 @min-[720px]/home:hidden" />
      <PanelGrid cols={2}>
        <Panel title="Недавние">
          <ListSkeleton rows={6} />
        </Panel>
        <Panel title="Требуют внимания">
          <ListSkeleton rows={6} />
        </Panel>
      </PanelGrid>
    </PanelLayout>
  );
}

/**
 * Four equal compact cards (KPI_ROW). The numbers are `useFleetSummary` (the
 * status bar counts tunnels from it too).
 */
function Kpis() {
  const { servers, online, sessions, ssh, local, tunnels, tunnelsTotal } = useFleetSummary();
  const profiles = useProfiles((s) => s.profiles);
  const groups = useGroups((s) => s.groups);
  // Groups that hold at least one server: an empty group is not where servers are.
  const used = new Set(groups.map((g) => g.id));
  const inGroups = new Set(
    profiles.flatMap((p) => (p.groupId && used.has(p.groupId) ? [p.groupId] : [])),
  ).size;
  return (
    <div role="group" aria-label="Парк серверов" className={KPI_ROW}>
      <Kpi
        icon={<Server size={16} />}
        label="Серверы"
        value={servers}
        caption={
          inGroups > 0
            ? `в ${inGroups} ${plural(inGroups, 'группе', 'группах', 'группах')}`
            : 'без групп'
        }
      />
      <Kpi
        icon={<Plug size={16} />}
        label="Онлайн"
        value={online}
        caption={`из ${servers} ${plural(servers, 'сервера', 'серверов', 'серверов')}`}
      />
      <Kpi
        icon={<SquareTerminal size={16} />}
        label="Активные сессии"
        value={sessions}
        caption={`${ssh} SSH · ${local} ${plural(local, 'локальная', 'локальные', 'локальных')}`}
      />
      <Kpi
        icon={<Cable size={16} />}
        label="Туннели"
        value={tunnelsTotal > 0 ? `${tunnels} / ${tunnelsTotal}` : 0}
        caption={tunnelsTotal > 0 ? 'запущено / всего' : 'не настроены'}
      />
    </div>
  );
}

function Kpi({
  icon,
  label,
  value,
  caption,
}: {
  icon: ReactNode;
  label: string;
  value: ReactNode;
  caption: string;
}) {
  return (
    <Card role="group" aria-label={label} size="sm" className="min-w-0 gap-1 px-3">
      <span className="flex h-4 min-w-0 items-center gap-2 text-caption text-muted-foreground">
        <span aria-hidden className="grid size-(--icon) shrink-0 place-items-center">
          {icon}
        </span>
        <span className="truncate">{label}</span>
      </span>
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="text-title tabular-nums">{value}</span>
        <span className="truncate text-caption text-muted-foreground">{caption}</span>
      </span>
    </Card>
  );
}

/** No servers at all: add one by hand or take the hosts of ~/.ssh/config. */
function NoServers() {
  const [importing, setImporting] = useState(false);
  return (
    <EmptyState
      icon={<Server size={24} />}
      title="Серверов пока нет"
      description="Добавьте сервер вручную или импортируйте хосты из ~/.ssh/config."
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <Button className="gap-2" onClick={() => editProfile('new')}>
            <Plus size={16} aria-hidden />
            Добавить первый сервер
          </Button>
          <Button
            variant="outline"
            className="gap-2"
            loading={importing}
            onClick={async () => {
              setImporting(true);
              await importSshConfig();
              setImporting(false);
            }}
          >
            <FileInput size={16} aria-hidden />
            Импорт из ~/.ssh/config
          </Button>
        </div>
      }
    />
  );
}
