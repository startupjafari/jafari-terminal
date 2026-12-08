import type { DiagResult, PortState } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { DASH } from '../../metrics/format';
import { TONE_TEXT, formatMs } from './model';
import { Facts, FailureBox, RawOutput, TlsView } from './parts';
// ── s7a: links ──
import { LinkButton } from '../links/LinkButton';
// ── end s7a ──

const PORT_STATE: Record<PortState, { key: MessageKey; tone: string }> = {
  open: { key: 'net.port.open', tone: TONE_TEXT.ok },
  closed: { key: 'net.port.closed', tone: TONE_TEXT.none },
  timeout: { key: 'net.port.timeout', tone: TONE_TEXT.warn },
  error: { key: 'net.port.error', tone: TONE_TEXT.crit },
};

/** One check's result: the structured part, then the tool's own output. */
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
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        <Badge variant={r.failure ? 'destructive' : 'success'}>
          {r.failure ? t('net.result.failed') : t('net.result.ok')}
        </Badge>
        <span>
          {r.source === 'local' ? t('net.source.local') : (r.server ?? t('net.source.server'))}
        </span>
        <span>· {t('net.result.took', { time: formatMs(r.durationMs) })}</span>
        {r.toolUsed && <span>· {t('net.result.tool', { tool: r.toolUsed })}</span>}
        <span>· {new Date(r.startedAt).toLocaleString()}</span>
      </div>
      {r.failure && <FailureBox failure={r.failure} />}

      {r.ping && (
        <div className="flex flex-col gap-2">
          <Facts
            rows={[
              [t('net.r.address'), r.ping.address],
              [
                t('net.r.packets'),
                t('net.r.packetsValue', {
                  received: r.ping.received,
                  sent: r.ping.transmitted,
                  loss: r.ping.lossPercent,
                }),
              ],
              [
                t('net.r.rtt'),
                r.ping.avgMs !== null
                  ? `${formatMs(r.ping.minMs)} / ${formatMs(r.ping.avgMs)} / ${formatMs(r.ping.maxMs)}`
                  : null,
              ],
            ]}
          />
          {r.ping.replies.length > 0 && (
            <table className="w-full max-w-lg text-body">
              <thead className="text-caption text-muted-foreground">
                <tr className="border-b border-border text-left">
                  <th className="py-1 pr-3 font-medium">#</th>
                  <th className="py-1 pr-3 font-medium">{t('net.r.from')}</th>
                  <th className="py-1 pr-3 text-right font-medium">TTL</th>
                  <th className="py-1 text-right font-medium">{t('net.r.time')}</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {r.ping.replies.map((p, i) => (
                  <tr
                    key={`${p.seq ?? i}-${i}`}
                    className="border-b border-border/60 last:border-0"
                  >
                    <td className="py-0.5 pr-3">{p.seq ?? i + 1}</td>
                    <td className="py-0.5 pr-3 font-mono text-mono">{p.from ?? DASH}</td>
                    <td className="py-0.5 pr-3 text-right">{p.ttl ?? DASH}</td>
                    <td className="py-0.5 text-right">{formatMs(p.timeMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {r.trace && (
        <div className="flex flex-col gap-2">
          <Facts
            rows={[
              [t('net.r.destination'), r.trace.destination],
              [t('net.r.reached'), r.trace.reached ? t('net.yes') : t('net.no')],
            ]}
          />
          <table className="w-full text-body">
            <thead className="text-caption text-muted-foreground">
              <tr className="border-b border-border text-left">
                <th className="py-1 pr-3 font-medium">{t('net.r.hop')}</th>
                <th className="py-1 pr-3 font-medium">{t('net.r.address')}</th>
                <th className="py-1 font-medium">{t('net.r.time')}</th>
              </tr>
            </thead>
            <tbody>
              {r.trace.hops.map((h) => (
                <tr key={h.hop} className="border-b border-border/60 align-top last:border-0">
                  <td className="py-0.5 pr-3 tabular-nums">{h.hop}</td>
                  <td className="py-0.5 pr-3 font-mono text-mono">
                    {h.addresses.length ? h.addresses.join(', ') : '*'}
                    {h.flags.length > 0 && (
                      <span className="ml-2 text-destructive">{h.flags.join(' ')}</span>
                    )}
                  </td>
                  <td className="py-0.5 tabular-nums">
                    {h.rtts.map((x) => (x === null ? '*' : formatMs(x))).join('  ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {r.dns && (
        <div className="flex flex-col gap-2">
          <Facts
            rows={[
              [t('net.r.status'), r.dns.status],
              [t('net.r.resolver'), r.dns.server],
              [t('net.r.queryTime'), r.dns.queryMs !== null ? formatMs(r.dns.queryMs) : null],
            ]}
          />
          {r.dns.answers.length === 0 ? (
            <p className="text-body text-muted-foreground">{t('net.r.noAnswers')}</p>
          ) : (
            <table className="w-full text-body">
              <thead className="text-caption text-muted-foreground">
                <tr className="border-b border-border text-left">
                  <th className="py-1 pr-3 font-medium">{t('net.r.name')}</th>
                  <th className="py-1 pr-3 font-medium">{t('net.r.type')}</th>
                  <th className="py-1 pr-3 text-right font-medium">TTL</th>
                  <th className="py-1 font-medium">{t('net.r.data')}</th>
                </tr>
              </thead>
              <tbody>
                {r.dns.answers.map((a, i) => (
                  <tr
                    key={`${a.name}-${a.data}-${i}`}
                    className="border-b border-border/60 align-top last:border-0"
                  >
                    <td className="py-0.5 pr-3 font-mono text-mono">{a.name}</td>
                    <td className="py-0.5 pr-3">{a.recordType}</td>
                    <td className="py-0.5 pr-3 text-right tabular-nums">{a.ttl ?? DASH}</td>
                    <td className="py-0.5 font-mono text-mono break-all select-text">{a.data}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {r.ports && (
        <div className="flex flex-col gap-2">
          <p className="text-body">
            {t('net.r.portsSummary', { open: r.ports.open, n: r.ports.probes.length })}
            {!r.ports.distinguishesTimeout && (
              <span className="ml-2 text-caption text-muted-foreground">
                {t('net.r.closedOrFiltered')}
              </span>
            )}
          </p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-1">
            {r.ports.probes.map((p) => (
              <div
                key={p.port}
                className="flex items-center justify-between gap-2 rounded-sm border border-border px-2 py-0.5 text-body"
                title={p.detail ?? undefined}
              >
                <span className="tabular-nums">{p.port}</span>
                <span className={cn('text-caption', PORT_STATE[p.state].tone)}>
                  {t(PORT_STATE[p.state].key)}
                  {p.timeMs !== null && p.state === 'open' ? ` ${formatMs(p.timeMs)}` : ''}
                </span>
              </div>
            ))}
          </div>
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
