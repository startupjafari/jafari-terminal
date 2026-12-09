import { Clock, Download, HardDrive, type LucideIcon } from 'lucide-react';
import type { SshProfile } from '@jafari-terminal/shared-types';

import { contextMenuHandlers } from '../../app/contextMenu';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel } from '../../shared/ui/panel';
import { connectServer, serverMenu } from '../connections/commands';
import { TONE_CLASS } from '../metrics/chips';
import { ago } from '../metrics/format';
import { useMetrics } from '../metrics/store';
import { hostAlerts, type AlertKind } from './hosts';

const KIND_ICON: Record<AlertKind, LucideIcon> = {
  disk: HardDrive,
  updates: Download,
  uptime: Clock,
};

/**
 * «Требуют внимания»: one row per finding, a click opens the server's SSH,
 * the context menu is the server's. Every row says how old its data is
 * (Домой shows last known values). The columns are fractions of the same
 * width, so they line up from row to row. Half of the page's lower band; the
 * list scrolls inside the panel.
 */
export function Attention({ servers, now }: { servers: SshProfile[]; now: number }) {
  const known = useMetrics((s) => s.byProfile);
  const alerts = hostAlerts(servers, known);
  const anyData = servers.some((p) => known[p.id]);

  return (
    // A list on a panel (ADR-0035 §8): the title and the count in the panel's header.
    <Panel
      aria-label="Требуют внимания"
      title="Требуют внимания"
      description={
        alerts.length > 0 ? (
          <span className="rounded-sm bg-muted px-1 tabular-nums">{alerts.length}</span>
        ) : undefined
      }
      scroll
    >
      {alerts.length === 0 ? (
        <EmptyState
          title={anyData ? 'Всё в порядке' : 'Данных пока нет'}
          description={anyData ? undefined : 'Данные о серверах появятся после подключения к ним'}
        />
      ) : (
        // Rows edge to edge with the table row's look (ListRow): height, padding, hover.
        <ul className="flex flex-col py-1">
          {alerts.map((a) => {
            const Icon = KIND_ICON[a.kind];
            const age = ago(a.at, now);
            return (
              <li key={`${a.profile.id}:${a.kind}`}>
                <button
                  type="button"
                  title={`${a.reason}: ${a.value} · данные ${age} · подключиться по SSH`}
                  onClick={() => void connectServer(a.profile.id)}
                  {...contextMenuHandlers(() => serverMenu(a.profile))}
                  className="grid h-(--table-row-height) w-full grid-cols-[auto_minmax(0,2fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,2fr)] items-center gap-3 px-(--pad-x) text-left text-body transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <Icon
                    size={16}
                    aria-hidden
                    className={a.severity === 'crit' ? TONE_CLASS.crit : TONE_CLASS.warn}
                  />
                  <span className="truncate font-medium">{a.profile.name}</span>
                  <span className="truncate text-muted-foreground">{a.reason}</span>
                  <span
                    className={cn(
                      'truncate text-right tabular-nums',
                      a.severity === 'crit' && TONE_CLASS.crit,
                    )}
                  >
                    {a.value}
                  </span>
                  <span className="truncate text-right text-xs text-muted-foreground tabular-nums">
                    {age}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
