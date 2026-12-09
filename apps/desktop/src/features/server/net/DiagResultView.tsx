import { useMemo } from 'react';
import type {
  DiagResult,
  DnsAnswer,
  PingReply,
  PortState,
  TraceHop,
} from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { MetricCard } from '../../../shared/ui/metric-card';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { DASH } from '../../metrics/format';
import { formatMs } from './model';
import { Facts, FailureBox, RawOutput, SourceBadge, TlsView } from './parts';
// ── s7a: links ──
import { LinkButton } from '../links/LinkButton';
// ── end s7a ──

const PORT_STATE: Record<PortState, { key: MessageKey; status: Status }> = {
  open: { key: 'net.port.open', status: 'ok' },
  closed: { key: 'net.port.closed', status: 'stopped' },
  timeout: { key: 'net.port.timeout', status: 'warning' },
  error: { key: 'net.port.error', status: 'error' },
};

// auto-fit: the cards of a result share the row equally (UI v4), no empty tail.
const METRICS = 'grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2';

const pingCols = (): DataTableColumn<PingReply & { i: number }>[] => [
  {
    id: 'seq',
    header: '#',
    width: 56,
    align: 'end',
    cell: (p) => p.seq ?? p.i + 1,
    sortValue: (p) => p.seq ?? p.i,
  },
  {
    id: 'from',
    header: t('net.r.from'),
    width: 180,
    grow: 1,
    maxWidth: 320,
    cell: (p) => <span className="font-mono text-mono">{p.from ?? DASH}</span>,
    sortValue: (p) => p.from ?? '',
  },
  {
    id: 'ttl',
    header: 'TTL',
    width: 64,
    align: 'end',
    cell: (p) => p.ttl ?? DASH,
    sortValue: (p) => p.ttl ?? -1,
  },
  {
    id: 'time',
    header: t('net.r.time'),
    width: 96,
    align: 'end',
    cell: (p) => formatMs(p.timeMs),
    sortValue: (p) => p.timeMs,
  },
];

const traceCols = (): DataTableColumn<TraceHop>[] => [
  {
    id: 'hop',
    header: t('net.r.hop'),
    width: 56,
    align: 'end',
    cell: (h) => h.hop,
    sortValue: (h) => h.hop,
  },
  {
    id: 'address',
    header: t('net.r.address'),
    width: 220,
    grow: 1,
    maxWidth: 420,
    cell: (h) => (
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-mono">
          {h.addresses.length ? h.addresses.join(', ') : '*'}
        </span>
        {h.flags.length > 0 && (
          <Badge variant="destructive" className="shrink-0">
            {h.flags.join(' ')}
          </Badge>
        )}
      </span>
    ),
    cellTitle: (h) => h.addresses.join('\n') || undefined,
    sortValue: (h) => h.addresses[0] ?? '',
  },
  {
    id: 'rtt',
    header: t('net.r.time'),
    width: 200,
    cell: (h) => (
      <span className="tabular-nums">
        {h.rtts.map((x) => (x === null ? '*' : formatMs(x))).join('  ')}
      </span>
    ),
    sortValue: (h) => h.rtts.find((x) => x !== null) ?? -1,
  },
];

const dnsCols = (): DataTableColumn<DnsAnswer & { i: number }>[] => [
  {
    id: 'name',
    header: t('net.r.name'),
    width: 200,
    grow: 0.5,
    maxWidth: 320,
    cell: (a) => <span className="font-mono text-mono">{a.name}</span>,
    sortValue: (a) => a.name,
  },
  {
    id: 'type',
    header: t('net.r.type'),
    width: 72,
    cell: (a) => <Badge variant="outline">{a.recordType}</Badge>,
    sortValue: (a) => a.recordType,
  },
  {
    id: 'ttl',
    header: 'TTL',
    width: 72,
    align: 'end',
    cell: (a) => a.ttl ?? DASH,
    sortValue: (a) => a.ttl ?? -1,
  },
  {
    id: 'data',
    header: t('net.r.data'),
    width: 260,
    grow: 1,
    maxWidth: 640,
    selectable: true,
    cell: (a) => <span className="font-mono text-mono">{a.data}</span>,
    sortValue: (a) => a.data,
  },
];

/**
 * One check's result (ТЗ §27): a clear status with where it ran, the actual
 * figures, the details (tables), then the tool's own output, folded.
 */
export function DiagResultView({
  result: r,
  // ── s7a: links ──
  link,
  // ── end s7a ──
}: {
  result: DiagResult;
  // ── s7a: links ──
  /** The server tab: a TLS result links to the certificate details. */
  link?: { tabId: string; sessionId: string };
  // ── end s7a ──
}) {
  const c = useMemo(() => ({ ping: pingCols(), trace: traceCols(), dns: dnsCols() }), []);
  const ok = !r.failure;
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        <StatusIndicator
          status={ok ? 'ok' : 'error'}
          label={ok ? t('net.result.ok') : t('net.result.failed')}
          tone
        />
        <SourceBadge source={r.source} server={r.server} />
        <span>{t('net.result.took', { time: formatMs(r.durationMs) })}</span>
        {r.toolUsed && <span>· {t('net.result.tool', { tool: r.toolUsed })}</span>}
        <span>· {new Date(r.startedAt).toLocaleString()}</span>
      </div>
      {r.failure && <FailureBox failure={r.failure} />}

      {r.ping && (
        <div className="flex flex-col gap-3">
          <div className={METRICS}>
            <MetricCard
              label={t('ui3.net.m.loss')}
              value={r.ping.lossPercent}
              unit="%"
              tone={
                r.ping.lossPercent >= 100
                  ? 'danger'
                  : r.ping.lossPercent > 0
                    ? 'warning'
                    : 'success'
              }
              secondary={t('net.r.packetsValue', {
                received: r.ping.received,
                sent: r.ping.transmitted,
                loss: r.ping.lossPercent,
              })}
            />
            <MetricCard
              label={t('ui3.net.m.avg')}
              value={r.ping.avgMs === null ? null : formatMs(r.ping.avgMs)}
            />
            <MetricCard
              label={t('ui3.net.m.min')}
              value={r.ping.minMs === null ? null : formatMs(r.ping.minMs)}
            />
            <MetricCard
              label={t('ui3.net.m.max')}
              value={r.ping.maxMs === null ? null : formatMs(r.ping.maxMs)}
            />
          </div>
          <Facts rows={[[t('net.r.address'), r.ping.address]]} />
          {r.ping.replies.length > 0 && (
            <DataTable
              label={t('ui3.net.pingTable')}
              tableId="net-diag-ping"
              rows={r.ping.replies.map((p, i) => ({ ...p, i }))}
              columns={c.ping}
              getRowId={(p) => String(p.i)}
              className="max-h-72 rounded-lg border border-border"
            />
          )}
        </div>
      )}

      {r.trace && (
        <div className="flex flex-col gap-3">
          <div className={METRICS}>
            <MetricCard
              label={t('net.r.reached')}
              value={r.trace.reached ? t('net.yes') : t('net.no')}
              tone={r.trace.reached ? 'success' : 'warning'}
            />
            <MetricCard label={t('ui3.net.m.hops')} value={r.trace.hops.length} />
          </div>
          <Facts rows={[[t('net.r.destination'), r.trace.destination]]} />
          <DataTable
            label={t('ui3.net.traceTable')}
            tableId="net-diag-trace"
            rows={r.trace.hops}
            columns={c.trace}
            getRowId={(h) => String(h.hop)}
            defaultSort={{ column: 'hop', direction: 'asc' }}
            className="max-h-96 rounded-lg border border-border"
          />
        </div>
      )}

      {r.dns && (
        <div className="flex flex-col gap-3">
          <div className={METRICS}>
            <MetricCard
              label={t('net.r.status')}
              value={r.dns.status}
              tone={r.dns.status === 'NOERROR' ? 'success' : 'warning'}
            />
            <MetricCard label={t('ui3.net.m.answers')} value={r.dns.answers.length} />
            <MetricCard
              label={t('net.r.queryTime')}
              value={r.dns.queryMs === null ? null : formatMs(r.dns.queryMs)}
            />
          </div>
          <Facts rows={[[t('net.r.resolver'), r.dns.server]]} />
          {r.dns.answers.length === 0 ? (
            <p className="text-body text-muted-foreground">{t('net.r.noAnswers')}</p>
          ) : (
            <DataTable
              label={t('ui3.net.dnsTable')}
              tableId="net-diag-dns"
              rows={r.dns.answers.map((a, i) => ({ ...a, i }))}
              columns={c.dns}
              getRowId={(a) => String(a.i)}
              className="max-h-80 rounded-lg border border-border"
            />
          )}
        </div>
      )}

      {r.ports && (
        <div className="flex flex-col gap-3">
          <div className={METRICS}>
            <MetricCard
              label={t('ui3.net.m.open')}
              value={r.ports.open}
              tone={r.ports.open > 0 ? 'success' : 'default'}
            />
            <MetricCard label={t('ui3.net.m.probed')} value={r.ports.probes.length} />
          </div>
          <Facts rows={[[t('net.r.address'), r.ports.address]]} />
          {!r.ports.distinguishesTimeout && (
            <p className="text-caption text-muted-foreground">{t('net.r.closedOrFiltered')}</p>
          )}
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-1">
            {r.ports.probes.map((p) => (
              <li
                key={p.port}
                className="flex h-(--h-md) items-center justify-between gap-2 rounded-md border border-border px-2 text-body"
                title={p.detail ?? undefined}
              >
                <span className="font-mono text-mono tabular-nums">{p.port}</span>
                <StatusIndicator
                  status={PORT_STATE[p.state].status}
                  tone
                  label={
                    t(PORT_STATE[p.state].key) +
                    (p.timeMs !== null && p.state === 'open' ? ` ${formatMs(p.timeMs)}` : '')
                  }
                  className="text-caption"
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      {r.route && (
        <Facts
          rows={[
            [t('net.r.address'), r.route.address],
            [t('net.col.gateway'), r.route.gateway ?? t('net.r.direct')],
            [t('net.col.dev'), r.route.dev],
            [t('net.col.src'), r.route.src],
            [
              t('net.r.route'),
              r.route.route && <span className="font-mono text-mono">{r.route.route}</span>,
            ],
          ]}
        />
      )}

      {r.tls && (r.tls.protocol || r.tls.chain.length > 0) && <TlsView report={r.tls} />}
      {/* ── s7a: links ── the same host checked by «Сертификаты» (chain order, hostname, OCSP) */}
      {link && r.tls && (
        <div>
          <LinkButton
            tabId={link.tabId}
            sessionId={link.sessionId}
            label={t('links.tlsDetails')}
            intent={{ section: 'certs', host: r.tls.host, port: r.tls.port }}
          />
        </div>
      )}
      {/* ── end s7a ── */}

      <RawOutput text={r.raw} />
    </div>
  );
}
