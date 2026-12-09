import { useCallback, useMemo, useState } from 'react';
import { CircleSlash, Lock, RefreshCw } from 'lucide-react';
import type { NetPorts, NetSocket, PortScope } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { Toolbar } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { DASH } from '../../metrics/format';
import { SudoControl, useSudo } from '../sudo';
import { netApi } from './api';
import {
  bindScope,
  endpoint,
  filterByKind,
  filterSockets,
  isEstablished,
  isListening,
  type PortFilter,
} from './model';
import { LoadError } from './parts';
import { useLoader } from './useLoader';
// ── s7a: links ──
import { linkItem } from '../links/links';
// ── end s7a ──

const rowId = (s: NetSocket) =>
  `${s.protocol}|${s.localAddress}|${s.localPort ?? ''}|${s.remoteAddress}|${s.remotePort ?? ''}|${s.state}`;

/** The local address and how it is bound: all interfaces / loopback (ТЗ §26). */
function LocalAddress({ s }: { s: NetSocket }) {
  const scope = bindScope(s.localAddress);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate font-mono text-mono">{endpoint(s.localAddress, s.localPort)}</span>
      {scope === 'all' && (
        <Badge variant="default" className="shrink-0" title={t('ui3.net.bind.allHint')}>
          {t('ui3.net.bind.all')}
        </Badge>
      )}
      {scope === 'loopback' && (
        <Badge variant="secondary" className="shrink-0" title={t('ui3.net.bind.loopbackHint')}>
          {t('ui3.net.bind.loopback')}
        </Badge>
      )}
    </span>
  );
}

/** «Нет прав» instead of an empty cell when the process is hidden from this user. */
function NoAccess() {
  return (
    <span
      className="flex min-w-0 items-center gap-1 text-caption text-muted-foreground"
      title={t('ui3.net.ports.noAccessHint')}
    >
      <Lock className="size-(--icon-sm) shrink-0" aria-hidden />
      <span className="truncate">{t('ui3.net.ports.noAccess')}</span>
    </span>
  );
}

const columns = (hidden: boolean): DataTableColumn<NetSocket>[] => [
  {
    id: 'port',
    header: t('net.col.port'),
    width: 72,
    align: 'end',
    pinned: true,
    cell: (s) => s.localPort ?? DASH,
    sortValue: (s) => s.localPort ?? -1,
    filterValue: (s) => String(s.localPort ?? ''),
  },
  {
    id: 'proto',
    header: t('net.col.proto'),
    width: 104,
    cell: (s) => (
      <span className="flex items-center gap-1">
        <Badge variant={s.protocol === 'udp' ? 'info' : 'outline'} className="uppercase">
          {s.protocol}
        </Badge>
        <Badge variant="secondary">{s.ipv6 ? 'IPv6' : 'IPv4'}</Badge>
      </span>
    ),
    cellTitle: (s) => `${s.protocol.toUpperCase()} · ${s.ipv6 ? 'IPv6' : 'IPv4'}`,
    sortValue: (s) => `${s.protocol}${s.ipv6 ? '6' : '4'}`,
  },
  {
    id: 'local',
    header: t('net.col.local'),
    width: 220,
    grow: 1,
    maxWidth: 360,
    cell: (s) => <LocalAddress s={s} />,
    cellTitle: (s) => endpoint(s.localAddress, s.localPort),
    sortValue: (s) => s.localAddress,
  },
  {
    id: 'remote',
    header: t('net.col.remote'),
    width: 200,
    grow: 1,
    maxWidth: 340,
    cell: (s) =>
      s.remotePort === null ? (
        <span className="text-subtle-foreground">{DASH}</span>
      ) : (
        <span className="font-mono text-mono">{endpoint(s.remoteAddress, s.remotePort)}</span>
      ),
    cellTitle: (s) => (s.remotePort === null ? undefined : endpoint(s.remoteAddress, s.remotePort)),
    sortValue: (s) => s.remoteAddress,
  },
  {
    id: 'pid',
    header: 'PID',
    width: 80,
    align: 'end',
    cell: (s) => s.processes.map((p) => p.pid).join(', ') || (hidden ? '?' : DASH),
    cellTitle: (s) =>
      s.processes.length === 0 && hidden ? t('ui3.net.ports.noAccessHint') : undefined,
    sortValue: (s) => s.processes[0]?.pid ?? -1,
  },
  {
    id: 'process',
    header: t('net.col.process'),
    width: 160,
    grow: 0.5,
    maxWidth: 280,
    cell: (s) =>
      s.processes.length > 0 ? (
        s.processes.map((p) => p.name).join(', ')
      ) : hidden ? (
        <NoAccess />
      ) : (
        <span className="text-subtle-foreground">{DASH}</span>
      ),
    sortValue: (s) => s.processes[0]?.name ?? '',
  },
  {
    id: 'state',
    header: t('net.col.state'),
    width: 110,
    cell: (s) => (
      <span
        className={cn(
          isListening(s)
            ? 'text-foreground'
            : isEstablished(s)
              ? 'text-info'
              : 'text-muted-foreground',
        )}
      >
        {s.state || DASH}
      </span>
    ),
    sortValue: (s) => s.state,
  },
  {
    id: 'queues',
    header: t('ui3.net.col.queues'),
    width: 96,
    align: 'end',
    optional: true,
    defaultHidden: true,
    cell: (s) =>
      s.recvQ === null && s.sendQ === null ? DASH : `${s.recvQ ?? DASH} / ${s.sendQ ?? DASH}`,
    cellTitle: () => t('ui3.net.col.queuesHint'),
    sortValue: (s) => s.recvQ ?? -1,
  },
];

/**
 * Port Manager (ТЗ §26): listening ports, open connections or every socket,
 * with the owning process (`ss`, else `netstat`). Another user's processes need
 * root: the shared sudo control re-reads them as root, and until then a hidden
 * process says so instead of an empty cell. «0.0.0.0» means «on every
 * interface», never «reachable from the Internet» (a firewall decides that).
 */
export function NetPortsView({
  sessionId,
  onCheckPort,
  // ── s7a: links ──
  tabId,
  initialQuery = '',
  // ── end s7a ──
}: {
  sessionId: string;
  // ── s7a: links ──
  /** The server tab (links to processes and the firewall). */
  tabId?: string;
  /** The filter a link opened the list with (a port). */
  initialQuery?: string;
  // ── end s7a ──
  /** Opens the port check for a socket (the diagnostics tab). */
  onCheckPort?: (host: string, port: number) => void;
}) {
  // The connection's one sudo choice (ADR-0034): as root every process's
  // sockets are visible.
  const sudo = useSudo(sessionId);
  const [kind, setKind] = useState<PortFilter>('listening');
  const [query, setQuery] = useState(initialQuery);
  const choice = sudo.choice;
  // Listening sockets are a cheap query of their own; the other filters need all.
  const scope: PortScope = kind === 'listening' ? 'listening' : 'all';
  const loadPorts = useCallback(
    () => netApi.ports(sessionId, scope, choice),
    [sessionId, scope, choice],
  );
  const { data, error, busy: loading, reload } = useLoader<NetPorts>(loadPorts);

  const ofKind = useMemo(() => (data ? filterByKind(data.sockets, kind) : []), [data, kind]);
  const rows = useMemo(() => filterSockets(ofKind, query), [ofKind, query]);
  const hidden = !!data?.processesHidden;
  const cols = useMemo(() => columns(hidden), [hidden]);

  if (error && !data)
    return (
      <PanelLayout>
        <Panel className="flex-1">
          <LoadError error={error} onRetry={() => reload()} />
        </Panel>
      </PanelLayout>
    );

  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(t('net.copied')),
      () => toast.error(t('net.copyFailed')),
    );

  return (
    <PanelLayout>
      <Panel
        className="flex-1"
        aria-label={t('net.tab.ports')}
        title={t('net.tab.ports')}
        description={
          data && data.tool !== 'none'
            ? t('net.ports.count', { n: rows.length, total: data.sockets.length, tool: data.tool })
            : undefined
        }
        actions={
          <>
            <span className="shrink-0" title={t('net.ports.sudoHint')}>
              <SudoControl sudo={sudo} />
            </span>
            <IconButton
              label={t('net.refresh')}
              icon={<RefreshCw className={cn('size-(--icon)', loading && 'animate-spin')} />}
              onClick={() => reload()}
              disabled={loading}
            />
          </>
        }
        toolbar={
          <Toolbar label={t('net.tab.ports')} bordered={false}>
            <SegmentedTabs<PortFilter>
              compact
              aria-label={t('net.ports.scope')}
              value={kind}
              onChange={setKind}
              items={[
                { value: 'listening', label: t('ui3.net.ports.listening') },
                { value: 'established', label: t('ui3.net.ports.established') },
                { value: 'all', label: t('ui3.net.ports.all') },
              ]}
            />
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder={t('net.ports.filter')}
              className="w-56 shrink"
            />
          </Toolbar>
        }
        footer={
          data && data.tool !== 'none' ? (
            <>
              {data.truncated && (
                <span className="min-w-0 truncate text-warning" title={t('net.ports.truncated')}>
                  {t('net.ports.truncated')}
                </span>
              )}
              {hidden && (
                <span
                  className="flex min-w-0 items-center gap-1"
                  title={`${t('net.ports.hidden')} · ${t('ui3.net.ports.sudoTip')}`}
                >
                  <Lock className="size-(--icon-sm) shrink-0" aria-hidden />
                  <span className="truncate">
                    {t('net.ports.hidden')} · {t('ui3.net.ports.sudoTip')}
                  </span>
                </span>
              )}
              <span className="ml-auto min-w-0 truncate" title={t('ui3.net.ports.allIfaceNote')}>
                {t('ui3.net.ports.allIfaceNote')}
              </span>
            </>
          ) : undefined
        }
      >
        {data?.tool === 'none' ? (
          <EmptyState
            icon={<CircleSlash />}
            title={t('net.missingTitle')}
            description={t('net.ports.noTool')}
          />
        ) : (
          <DataTable<NetSocket>
            label={t('net.tab.ports')}
            tableId="net-ports"
            className="min-h-0 flex-1"
            rows={rows}
            columns={cols}
            getRowId={rowId}
            loading={loading}
            error={error && data ? t('net.refreshFailed') : null}
            onRetry={() => reload()}
            defaultSort={{ column: 'port', direction: 'asc' }}
            contextMenu={(rs) => {
              const s = rs[0];
              if (!s) return [];
              const local = endpoint(s.localAddress, s.localPort);
              return [
                { label: t('net.ports.copyLocal'), action: () => copy(local) },
                s.remotePort !== null && {
                  label: t('net.ports.copyRemote'),
                  action: () => copy(endpoint(s.remoteAddress, s.remotePort)),
                },
                s.processes.length > 0 && {
                  label: t('net.ports.copyPid'),
                  action: () => copy(s.processes.map((p) => p.pid).join(' ')),
                },
                // ── s7a: links ── socket → its process; port → the firewall rules
                ...(tabId
                  ? [
                      'separator' as const,
                      ...s.processes.map((p) =>
                        linkItem(
                          tabId,
                          sessionId,
                          { section: 'processes', pid: p.pid },
                          t('links.openProcessNamed', { pid: p.pid, name: p.name }),
                        ),
                      ),
                      s.localPort !== null &&
                        linkItem(
                          tabId,
                          sessionId,
                          { section: 'firewall', port: s.localPort },
                          t('links.openFirewall', { port: s.localPort }),
                        ),
                      'separator' as const,
                    ]
                  : []),
                // ── end s7a ──
                onCheckPort &&
                  s.protocol === 'tcp' &&
                  s.localPort !== null && {
                    label: t('net.ports.check'),
                    action: () => {
                      const host =
                        bindScope(s.localAddress) === 'all'
                          ? s.ipv6
                            ? '::1'
                            : '127.0.0.1'
                          : s.localAddress.split('%')[0]!;
                      onCheckPort(host, s.localPort!);
                    },
                  },
              ];
            }}
            empty={
              query ? (
                <EmptyState
                  title={t('ui3.net.ports.noMatch')}
                  action={
                    <Button variant="secondary" onClick={() => setQuery('')}>
                      {t('ui4.net.resetFilter')}
                    </Button>
                  }
                />
              ) : (
                <EmptyState title={t('net.ports.empty')} />
              )
            }
          />
        )}
      </Panel>
    </PanelLayout>
  );
}
