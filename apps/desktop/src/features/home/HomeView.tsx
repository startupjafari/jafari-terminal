import { useState, type ReactNode } from 'react';
import { Cable, FileInput, Plug, Plus, Server, SquareTerminal } from 'lucide-react';

import { Button } from '../../shared/ui/button';
import { Card } from '../../shared/ui/card';
import { EmptyState } from '../../shared/ui/empty-state';
import { PanelLayout } from '../../shared/ui/panel';
import { useGroups } from '../../stores/groups';
import { useProfiles } from '../../stores/profiles';
import { editProfile } from '../connections/editors';
import { plural, useFleetSummary } from '../metrics/summary';
import { Attention } from './Attention';
import { importSshConfig, recentServers, useNow } from './hosts';
import { QuickConnect } from './QuickConnect';
import { RecentServers } from './RecentServers';

/**
 * The pinned Домой tab: the start page. Up to 1200 px wide, centred, on a
 * 12-column grid — quick connect, the fleet in four numbers, the recent
 * servers and what needs attention; with no servers yet, how to add them.
 * Card spans follow the page's own width (container queries), not the window's.
 * A working page, not a dashboard (ТЗ §3, §6): small cards, left-aligned
 * numbers in the title size; every block is a card with the panel inset
 * around and the panel gap between (ADR-0035 §8), as on the server pages.
 */
export function HomeView() {
  const profiles = useProfiles((s) => s.profiles);
  const loaded = useProfiles((s) => s.loaded);
  const now = useNow();

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <h1 className="sr-only">Домой</h1>
      {!loaded ? null : profiles.length === 0 ? (
        <PanelLayout className="mx-auto w-full max-w-(--page-max)">
          <NoServers />
        </PanelLayout>
      ) : (
        <PanelLayout className="@container mx-auto grid w-full max-w-(--page-max) flex-none grid-cols-12 content-start">
          <QuickConnect />
          <Kpis />
          <RecentServers servers={recentServers(profiles)} now={now} />
          <Attention servers={profiles} now={now} />
        </PanelLayout>
      )}
    </div>
  );
}

/**
 * Four equal compact cards; 2×2 when the page is narrower than 720 px. The
 * numbers are `useFleetSummary` (the status bar counts tunnels from it too).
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
    <>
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
    </>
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
    <Card
      role="group"
      aria-label={label}
      size="sm"
      className="col-span-6 gap-1 px-3 @min-[720px]:col-span-3"
    >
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
          <Button size="md" className="gap-2" onClick={() => editProfile('new')}>
            <Plus size={16} aria-hidden />
            Добавить первый сервер
          </Button>
          <Button
            size="md"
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
