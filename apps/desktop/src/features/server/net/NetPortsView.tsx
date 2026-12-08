import { useCallback, useMemo, useState } from 'react';
import { CircleSlash, RefreshCw, Search } from 'lucide-react';
import type { NetPorts, NetSocket, PortScope } from '@jafari-terminal/shared-types';

import { IconButton, Spinner } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { Input } from '../../../shared/ui/input';
import { Skeleton } from '../../../shared/ui/skeleton';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { toast } from '../../../stores/toasts';
import { DASH } from '../../metrics/format';
import { useCapabilities } from '../capabilities';
import { netApi } from './api';
import { filterSockets } from './model';
import { LoadError } from './parts';
import { useLoader } from './useLoader';
// ── s7a: links ──
import { linkItem } from '../links/links';
// ── end s7a ──

const endpoint = (a: string, p: number | null) =>
  p === null ? a : a.includes(':') ? `[${a}]:${p}` : `${a}:${p}`;

const rowId = (s: NetSocket) =>
  `${s.protocol}|${s.localAddress}|${s.localPort ?? ''}|${s.remoteAddress}|${s.remotePort ?? ''}|${s.state}`;

const columns = (): DataTableColumn<NetSocket>[] => [
  {
    id: 'port',
    header: t('net.col.port'),
    width: 72,
    align: 'end',
    cell: (s) => s.localPort ?? DASH,
    sortValue: (s) => s.localPort ?? -1,
  },
  {
    id: 'proto',
    header: t('net.col.proto'),
    width: 72,
    cell: (s) => `${s.protocol}${s.ipv6 ? '6' : ''}`,
    sortValue: (s) => s.protocol,
  },
  {
    id: 'local',
    header: t('net.col.local'),
    width: 200,
    cell: (s) => (
      <span className="font-mono text-mono">{endpoint(s.localAddress, s.localPort)}</span>
    ),
    cellTitle: (s) => endpoint(s.localAddress, s.localPort),
    sortValue: (s) => s.localAddress,
  },
  {
    id: 'remote',
    header: t('net.col.remote'),
    width: 200,
    cell: (s) => (
      <span className="font-mono text-mono">{endpoint(s.remoteAddress, s.remotePort)}</span>
    ),
    cellTitle: (s) => endpoint(s.remoteAddress, s.remotePort),
    sortValue: (s) => s.remoteAddress,
  },
  {
    id: 'pid',
    header: 'PID',
    width: 80,
    align: 'end',
    cell: (s) => s.processes.map((p) => p.pid).join(', ') || DASH,
    sortValue: (s) => s.processes[0]?.pid ?? -1,
  },
  {
    id: 'process',
    header: t('net.col.process'),
    width: 160,
    grow: true,
    cell: (s) => s.processes.map((p) => p.name).join(', ') || DASH,
    sortValue: (s) => s.processes[0]?.name ?? '',
  },
  {
    id: 'state',
    header: t('net.col.state'),
    width: 110,
    cell: (s) => s.state || DASH,
    sortValue: (s) => s.state,
  },
];

/**
 * Port Manager (ТЗ §10): listening ports or every connection, with the
 * owning process (`ss`, else `netstat`). Another user's processes need
 * root: «через sudo» re-reads with passwordless sudo.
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
  const caps = useCapabilities((s) => {
    const e = s.bySession[sessionId];
    return e && 'caps' in e ? e.caps : undefined;
  });
  // Passwordless sudo only (as root everything is visible already).
  const canSudo = caps?.sudo === 'passwordless';
  const [scope, setScope] = useState<PortScope>('listening');
  const [sudo, setSudo] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const loadPorts = useCallback(
    () => netApi.ports(sessionId, scope, sudo),
    [sessionId, scope, sudo],
  );
  const { data, error, busy: loading, reload } = useLoader<NetPorts>(loadPorts);

  const rows = useMemo(() => (data ? filterSockets(data.sockets, query) : []), [data, query]);
  const cols = useMemo(() => columns(), []);

  if (error && !data) return <LoadError error={error} onRetry={() => reload()} />;

  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(t('net.copied')),
      () => toast.error(t('net.copyFailed')),
    );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Choice<PortScope>
          label={t('net.ports.scope')}
          size="md"
          className="w-52"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'listening', label: t('net.ports.listening') },
            { value: 'all', label: t('net.ports.all') },
          ]}
        />
        <div className="relative w-64">
          <Search
            size={14}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            size="md"
            className="pl-7"
            value={query}
            placeholder={t('net.ports.filter')}
            aria-label={t('net.ports.filter')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {canSudo && (
          <label
            className="flex items-center gap-2 text-caption text-muted-foreground"
            title={t('net.ports.sudoHint')}
          >
            {t('net.ports.sudo')}
            <ToggleSwitch checked={sudo} onChange={setSudo} />
          </label>
        )}
        <span className="flex-1" />
        {loading && <Spinner />}
        <IconButton
          label={t('net.refresh')}
          icon={<RefreshCw size={16} />}
          onClick={() => reload()}
          disabled={loading}
        />
      </div>
      {error ? (
        <p role="alert" className="text-caption text-destructive">
          {t('net.refreshFailed')}
        </p>
      ) : null}
      {!data ? (
        <Skeleton className="h-64" />
      ) : data.tool === 'none' ? (
        <EmptyState
          icon={<CircleSlash size={24} />}
          title={t('net.missingTitle')}
          description={t('net.ports.noTool')}
        />
      ) : (
        <>
          <p className="text-caption text-muted-foreground">
            {t('net.ports.count', { n: rows.length, total: data.sockets.length, tool: data.tool })}
            {data.truncated && ` · ${t('net.ports.truncated')}`}
            {data.processesHidden && ` · ${t('net.ports.hidden')}`}
          </p>
          <DataTable<NetSocket>
            label={t('net.tab.ports')}
            tableId="net-ports"
            className="min-h-0 flex-1"
            rows={rows}
            columns={cols}
            getRowId={rowId}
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
                      const host = ['0.0.0.0', '*', '::', '[::]'].includes(s.localAddress)
                        ? s.ipv6
                          ? '::1'
                          : '127.0.0.1'
                        : s.localAddress.split('%')[0]!;
                      onCheckPort(host, s.localPort!);
                    },
                  },
              ];
            }}
            empty={<p className="p-4 text-body text-muted-foreground">{t('net.ports.empty')}</p>}
          />
        </>
      )}
    </div>
  );
}
