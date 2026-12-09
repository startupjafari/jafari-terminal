import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  IfCounters,
  NetAddress,
  NetInterface,
  NetOverview,
  NetRoute,
  NetTraffic,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ListRow } from '../../../shared/ui/list-row';
import { PanelGrid } from '../../../shared/ui/panel-grid';
import { ListSkeleton } from '../../../shared/ui/skeletons';
import { SearchInput } from '../../../shared/ui/search-input';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { Toolbar } from '../../../shared/ui/toolbar';
import { DASH, bytes, rate } from '../../metrics/format';
import { netApi } from './api';
import { trafficRates } from './model';
import { LoadError, errorText } from './parts';
import { useLoader } from './useLoader';
// ── s7d ──
import { useMonitorInterval } from '../perf/intervals';
import { startPoller } from '../perf/poller';
// ── end s7d ──

const addr = (a: NetAddress) => (a.prefix !== null ? `${a.address}/${a.prefix}` : a.address);

/** An interface with its freshest counters and rate (rows of the interfaces table). */
interface IfRow {
  iface: NetInterface;
  counters: IfCounters | null;
  rate: { rx: number; tx: number } | null;
}

type Family = 'all' | '4' | '6';

function linkStatus(i: NetInterface): Status {
  if (i.state === 'up') return 'ok';
  if (i.state === 'down' || i.state === 'lowerlayerdown') return 'stopped';
  return 'unknown';
}

/** Addresses of one family: the first one, «+N» for the rest (all in the tooltip). */
function Addresses({ list }: { list: NetAddress[] }) {
  if (list.length === 0) return <span className="text-subtle-foreground">{DASH}</span>;
  const first = list[0]!;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="truncate font-mono text-mono">{addr(first)}</span>
      {first.scope && first.scope !== 'global' && (
        <span className="shrink-0 text-caption text-muted-foreground">{first.scope}</span>
      )}
      {list.length > 1 && (
        <Badge variant="secondary" className="shrink-0 tabular-nums">
          +{list.length - 1}
        </Badge>
      )}
    </span>
  );
}

const allAddresses = (list: NetAddress[]) =>
  list.length ? list.map((a) => addr(a) + (a.scope ? ` (${a.scope})` : '')).join('\n') : undefined;

const ifColumns = (): DataTableColumn<IfRow>[] => [
  {
    id: 'name',
    header: t('net.col.name'),
    width: 150,
    grow: 0.5,
    maxWidth: 240,
    pinned: true,
    cell: ({ iface: i }) => (
      <span className="flex min-w-0 items-center gap-1.5">
        <StatusIndicator status={linkStatus(i)} title={i.state} />
        <span className="truncate font-medium">{i.name}</span>
        {(i.loopback || i.virtual) && (
          <Badge variant="secondary" className="shrink-0">
            {i.loopback ? t('net.loopback') : t('net.virtual')}
          </Badge>
        )}
      </span>
    ),
    sortValue: (r) => r.iface.name,
  },
  {
    id: 'state',
    header: t('net.col.state'),
    width: 84,
    optional: true,
    cell: (r) => r.iface.state || DASH,
    sortValue: (r) => r.iface.state,
  },
  {
    id: 'ipv4',
    header: 'IPv4',
    width: 170,
    grow: 1,
    maxWidth: 260,
    cell: (r) => <Addresses list={r.iface.ipv4} />,
    cellTitle: (r) => allAddresses(r.iface.ipv4),
    sortValue: (r) => r.iface.ipv4[0]?.address ?? '',
    filterValue: (r) => r.iface.ipv4.map((a) => a.address).join(' '),
  },
  {
    id: 'ipv6',
    header: 'IPv6',
    width: 210,
    grow: 1,
    maxWidth: 340,
    optional: true,
    cell: (r) => <Addresses list={r.iface.ipv6} />,
    cellTitle: (r) => allAddresses(r.iface.ipv6),
    sortValue: (r) => r.iface.ipv6[0]?.address ?? '',
    filterValue: (r) => r.iface.ipv6.map((a) => a.address).join(' '),
  },
  {
    id: 'mac',
    header: 'MAC',
    width: 140,
    optional: true,
    cell: (r) => <span className="font-mono text-mono">{r.iface.mac ?? DASH}</span>,
    sortValue: (r) => r.iface.mac ?? '',
    selectable: true,
  },
  {
    id: 'mtu',
    header: 'MTU',
    width: 64,
    align: 'end',
    optional: true,
    cell: (r) => r.iface.mtu ?? DASH,
    sortValue: (r) => r.iface.mtu ?? -1,
  },
  {
    id: 'speed',
    header: t('net.col.speed'),
    width: 100,
    align: 'end',
    optional: true,
    descFirst: true,
    cell: (r) => (r.iface.speedMbps ? t('net.mbps', { n: r.iface.speedMbps }) : DASH),
    cellTitle: (r) => (r.iface.speedMbps ? undefined : t('ui3.net.speedUnknown')),
    sortValue: (r) => r.iface.speedMbps ?? -1,
  },
  {
    id: 'rx',
    header: t('net.col.rx'),
    width: 96,
    align: 'end',
    descFirst: true,
    cell: (r) => (r.rate ? rate(r.rate.rx) : DASH),
    cellTitle: (r) =>
      r.counters ? t('ui3.net.totalBytes', { size: bytes(r.counters.rxBytes) }) : undefined,
    sortValue: (r) => r.rate?.rx ?? -1,
  },
  {
    id: 'tx',
    header: t('net.col.tx'),
    width: 96,
    align: 'end',
    descFirst: true,
    cell: (r) => (r.rate ? rate(r.rate.tx) : DASH),
    cellTitle: (r) =>
      r.counters ? t('ui3.net.totalBytes', { size: bytes(r.counters.txBytes) }) : undefined,
    sortValue: (r) => r.rate?.tx ?? -1,
  },
  {
    id: 'rxTotal',
    header: t('ui3.net.col.rxTotal'),
    width: 96,
    align: 'end',
    optional: true,
    defaultHidden: true,
    descFirst: true,
    cell: (r) => (r.counters ? bytes(r.counters.rxBytes) : DASH),
    sortValue: (r) => r.counters?.rxBytes ?? -1,
  },
  {
    id: 'txTotal',
    header: t('ui3.net.col.txTotal'),
    width: 96,
    align: 'end',
    optional: true,
    defaultHidden: true,
    descFirst: true,
    cell: (r) => (r.counters ? bytes(r.counters.txBytes) : DASH),
    sortValue: (r) => r.counters?.txBytes ?? -1,
  },
  {
    id: 'errors',
    header: t('net.col.errors'),
    width: 76,
    align: 'end',
    descFirst: true,
    cell: (r) => {
      if (!r.counters) return DASH;
      const n = r.counters.rxErrors + r.counters.txErrors;
      return <span className={cn(n > 0 && 'text-destructive')}>{n}</span>;
    },
    cellTitle: (r) =>
      r.counters
        ? t('ui3.net.errorsTitle', {
            rx: r.counters.rxErrors,
            tx: r.counters.txErrors,
          })
        : undefined,
    sortValue: (r) => (r.counters ? r.counters.rxErrors + r.counters.txErrors : -1),
  },
  {
    id: 'drops',
    header: t('ui3.net.col.drops'),
    width: 84,
    align: 'end',
    optional: true,
    descFirst: true,
    cell: (r) => {
      if (!r.counters) return DASH;
      const n = r.counters.rxDropped + r.counters.txDropped;
      return <span className={cn(n > 0 && 'text-warning')}>{n}</span>;
    },
    sortValue: (r) => (r.counters ? r.counters.rxDropped + r.counters.txDropped : -1),
  },
];

const routeColumns = (): DataTableColumn<NetRoute>[] => [
  {
    id: 'destination',
    header: t('net.col.destination'),
    width: 180,
    grow: 1,
    maxWidth: 320,
    pinned: true,
    cell: (r) => (
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-mono text-mono">{r.destination}</span>
        {r.kind !== 'unicast' && (
          <Badge variant="secondary" className="shrink-0">
            {r.kind}
          </Badge>
        )}
      </span>
    ),
    cellTitle: (r) => r.destination,
    sortValue: (r) => r.destination,
  },
  {
    id: 'family',
    header: t('ui3.net.col.family'),
    width: 64,
    cell: (r) => <Badge variant={r.family === 6 ? 'info' : 'outline'}>IPv{r.family}</Badge>,
    sortValue: (r) => r.family,
  },
  {
    id: 'gateway',
    header: t('net.col.gateway'),
    width: 150,
    grow: 0.5,
    maxWidth: 280,
    cell: (r) =>
      r.gateway ? (
        <span className="font-mono text-mono">{r.gateway}</span>
      ) : (
        <span className="text-muted-foreground">{t('ui3.net.direct')}</span>
      ),
    sortValue: (r) => r.gateway ?? '',
  },
  {
    id: 'dev',
    header: t('net.col.dev'),
    width: 96,
    cell: (r) => r.dev ?? DASH,
    sortValue: (r) => r.dev ?? '',
  },
  {
    id: 'src',
    header: t('net.col.src'),
    width: 140,
    optional: true,
    cell: (r) => <span className="font-mono text-mono">{r.src ?? DASH}</span>,
    sortValue: (r) => r.src ?? '',
  },
  {
    id: 'proto',
    header: t('ui3.net.col.routeProto'),
    width: 80,
    optional: true,
    defaultHidden: true,
    cell: (r) => r.protocol ?? DASH,
    sortValue: (r) => r.protocol ?? '',
  },
  {
    id: 'metric',
    header: t('net.col.metric'),
    width: 72,
    align: 'end',
    cell: (r) => r.metric ?? DASH,
    sortValue: (r) => r.metric ?? -1,
  },
];

const ifRowId = (r: IfRow) => r.iface.name;
const routeRowId = (r: NetRoute) =>
  `${r.family}|${r.destination}|${r.gateway ?? ''}|${r.dev ?? ''}|${r.metric ?? ''}|${r.kind}`;

/**
 * Network Overview (ТЗ §25): interfaces with IPv4/IPv6, MAC, MTU, speed,
 * traffic and errors, the routing table (IPv4/IPv6 filter) and the DNS servers.
 * UI v4: one equal grid — interfaces across the top half, routes and DNS 50/50
 * under them; each card scrolls its own table, the area never scrolls as a page.
 */
export function NetOverviewView({ sessionId }: { sessionId: string }) {
  const loadOverview = useCallback(() => netApi.overview(sessionId), [sessionId]);
  const { data, error, busy: loading, reload } = useLoader<NetOverview>(loadOverview);
  const [traffic, setTraffic] = useState<{ prev: NetTraffic | null; cur: NetTraffic | null }>({
    prev: null,
    cur: null,
  });
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [showVirtual, setShowVirtual] = useState(false);
  const [family, setFamily] = useState<Family>('all');
  const [routeQuery, setRouteQuery] = useState('');

  // ── s7d: counters while shown, on the shared scheduler ──
  // Paused while nobody can see them; interval from Settings → Мониторинг.
  const every = useMonitorInterval('netTraffic');
  useEffect(() => {
    let stop = false;
    const p = startPoller({
      key: 'netTraffic',
      interval: () => every,
      run: async () => {
        try {
          const cur = await netApi.traffic(sessionId);
          if (stop) return;
          setTraffic((s) => ({ prev: s.cur, cur }));
          setTrafficError(null);
        } catch (e) {
          if (!stop) setTrafficError(errorText(e));
          throw e;
        }
      },
    });
    return () => {
      stop = true;
      p.stop();
    };
  }, [sessionId, every]);
  // ── end s7d ──

  const ifCols = useMemo(() => ifColumns(), []);
  const routeCols = useMemo(() => routeColumns(), []);

  const ifRows = useMemo<IfRow[]>(() => {
    if (!data) return [];
    const rates = traffic.cur ? trafficRates(traffic.prev, traffic.cur) : {};
    return data.interfaces
      .filter((i) => showVirtual || !i.virtual || i.loopback)
      .map((iface) => ({
        iface,
        counters:
          traffic.cur?.interfaces.find((x) => x.name === iface.name)?.counters ?? iface.counters,
        rate: rates[iface.name] ?? null,
      }));
  }, [data, traffic, showVirtual]);

  const routes = useMemo(
    () => (data?.routes ?? []).filter((r) => family === 'all' || String(r.family) === family),
    [data, family],
  );

  if (error && !data)
    return (
      <PanelLayout>
        <Panel className="flex-1">
          <LoadError error={error} onRetry={() => reload()} />
        </Panel>
      </PanelLayout>
    );

  const virtualCount = data ? data.interfaces.filter((i) => i.virtual && !i.loopback).length : 0;
  const v4 = data?.routes.filter((r) => r.family === 4).length ?? 0;
  const v6 = data?.routes.filter((r) => r.family === 6).length ?? 0;
  const dnsServers = !data
    ? []
    : data.dns.stub
      ? data.dns.resolved.flatMap((l) => l.servers.map((s) => ({ server: s, link: l.link })))
      : data.dns.nameservers.map((s) => ({ server: s, link: null as string | null }));

  const routesFiltered = routeQuery.trim() !== '' || family !== 'all';

  return (
    // Panels (ADR-0035 §8) on an equal grid (UI v4): interfaces span the top row,
    // routes and DNS share the bottom one; in a narrow window the cells stack.
    <PanelLayout>
      <PanelGrid cols={2}>
        <Panel
          className="col-span-full"
          aria-label={t('ui3.net.interfacesTable')}
          title={t('net.interfaces', { n: ifRows.length })}
          description={t('net.interfacesHint')}
          actions={
            <>
              {virtualCount > 0 && (
                <label className="flex shrink-0 items-center gap-2 text-caption text-muted-foreground">
                  {t('net.showVirtual', { n: virtualCount })}
                  <ToggleSwitch checked={showVirtual} onChange={setShowVirtual} />
                </label>
              )}
              <IconButton
                label={t('net.refresh')}
                icon={<RefreshCw className={cn('size-(--icon)', loading && 'animate-spin')} />}
                onClick={() => reload()}
                disabled={loading}
              />
            </>
          }
          footer={
            <>
              <span
                className={cn('min-w-0 truncate', trafficError && 'text-destructive')}
                title={trafficError ?? undefined}
              >
                {trafficError
                  ? t('net.trafficFailed', { error: trafficError })
                  : t('net.trafficEvery', { s: every / 1000 })}
              </span>
              {error && data && (
                <span role="alert" className="ml-auto min-w-0 truncate text-destructive">
                  {t('net.refreshFailed')}
                </span>
              )}
            </>
          }
        >
          <DataTable<IfRow>
            label={t('ui3.net.interfacesTable')}
            tableId="net-interfaces"
            rows={ifRows}
            columns={ifCols}
            getRowId={ifRowId}
            loading={!data}
            empty={<EmptyState title={t('net.noInterfaces')} />}
            className="min-h-0 flex-1"
          />
        </Panel>

        <Panel
          aria-label={t('ui3.net.routesTable')}
          title={t('net.routes', { n: routes.length })}
          description={data && !data.iproute ? t('net.routesFallback') : t('net.routesHint')}
          toolbar={
            <Toolbar label={t('ui3.net.routesTable')} bordered={false}>
              <SearchInput
                value={routeQuery}
                onValueChange={setRouteQuery}
                placeholder={t('ui3.net.routeFilter')}
                className="w-44 shrink"
              />
              <SegmentedTabs<Family>
                compact
                aria-label={t('ui3.net.family')}
                value={family}
                onChange={setFamily}
                items={[
                  { value: 'all', label: t('ui3.net.familyAll'), count: v4 + v6 },
                  { value: '4', label: 'IPv4', count: v4 },
                  { value: '6', label: 'IPv6', count: v6 },
                ]}
              />
            </Toolbar>
          }
        >
          <DataTable<NetRoute>
            label={t('ui3.net.routesTable')}
            tableId="net-routes"
            rows={routes}
            columns={routeCols}
            getRowId={routeRowId}
            filterText={routeQuery}
            loading={!data}
            empty={
              routesFiltered ? (
                <EmptyState
                  title={t('ui3.net.http.noMatch')}
                  action={
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setRouteQuery('');
                        setFamily('all');
                      }}
                    >
                      {t('ui4.net.resetFilter')}
                    </Button>
                  }
                />
              ) : (
                <EmptyState title={t('net.noRoutes')} />
              )
            }
            className="min-h-0 flex-1"
          />
        </Panel>

        <Panel
          aria-label={t('net.dns')}
          title={t('net.dns')}
          description={data?.dns.stub ? t('net.dnsStub') : t('net.dnsHint')}
          footer={
            data && data.dns.search.length > 0 ? (
              <span
                className="min-w-0 truncate"
                title={t('net.dnsSearch', { list: data.dns.search.join(' ') })}
              >
                {t('net.dnsSearch', { list: data.dns.search.join(' ') })}
              </span>
            ) : undefined
          }
        >
          {!data ? (
            <ListSkeleton rows={3} />
          ) : dnsServers.length === 0 ? (
            <EmptyState title={t('net.noDns')} />
          ) : (
            // Rows of the list look (UI v4 ListRow): full width, the address selectable.
            <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
              {dnsServers.map((s) => (
                <li key={`${s.server}-${s.link ?? ''}`}>
                  <ListRow
                    className="select-text"
                    trailing={
                      s.link ? (
                        <Badge variant="secondary" className="max-w-40 truncate" title={s.link}>
                          {s.link}
                        </Badge>
                      ) : undefined
                    }
                  >
                    <span className="truncate font-mono text-mono" title={s.server}>
                      {s.server}
                    </span>
                  </ListRow>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </PanelGrid>
    </PanelLayout>
  );
}
