import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { NetInterface, NetOverview, NetTraffic } from '@jafari-terminal/shared-types';

import { IconButton, Spinner } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { SectionPanel } from '../../../shared/ui/section-panel';
import { Skeleton } from '../../../shared/ui/skeleton';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { DASH, bytes, rate } from '../../metrics/format';
import { netApi } from './api';
import { trafficRates } from './model';
import { LoadError, errorText } from './parts';
import { useLoader } from './useLoader';
// ── s7d ──
import { useMonitorInterval } from '../perf/intervals';
import { startPoller } from '../perf/poller';
// ── end s7d ──

const addr = (a: { address: string; prefix: number | null }) =>
  a.prefix !== null ? `${a.address}/${a.prefix}` : a.address;

/**
 * Network Overview (ТЗ §10): interfaces with IPv4/IPv6, MAC, MTU, speed,
 * traffic and errors, the routing table and the DNS servers.
 */
export function NetOverviewView({ sessionId, compact }: { sessionId: string; compact?: boolean }) {
  const loadOverview = useCallback(() => netApi.overview(sessionId), [sessionId]);
  const { data, error, busy: loading, reload } = useLoader<NetOverview>(loadOverview);
  const [traffic, setTraffic] = useState<{ prev: NetTraffic | null; cur: NetTraffic | null }>({
    prev: null,
    cur: null,
  });
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [showVirtual, setShowVirtual] = useState(false);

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

  const rates = useMemo(
    () => (traffic.cur ? trafficRates(traffic.prev, traffic.cur) : {}),
    [traffic],
  );

  if (error && !data) return <LoadError error={error} onRetry={() => reload()} />;
  if (!data)
    return (
      <div className="flex flex-col gap-3 p-4" aria-busy="true" aria-label={t('net.loading')}>
        <Skeleton className="h-40" />
        <Skeleton className="h-32" />
      </div>
    );

  const counters = (i: NetInterface) =>
    traffic.cur?.interfaces.find((x) => x.name === i.name)?.counters ?? i.counters;
  const virtualCount = data.interfaces.filter((i) => i.virtual && !i.loopback).length;
  const shown = data.interfaces.filter((i) => showVirtual || !i.virtual || i.loopback);
  const dnsServers = data.dns.stub
    ? data.dns.resolved.flatMap((l) => l.servers.map((s) => `${s} (${l.link})`))
    : data.dns.nameservers;

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-caption text-muted-foreground">
          {trafficError ? (
            <span className="text-destructive">
              {t('net.trafficFailed', { error: trafficError })}
            </span>
          ) : (
            t('net.trafficEvery', { s: every / 1000 })
          )}
        </p>
        {loading && <Spinner />}
        <IconButton
          label={t('net.refresh')}
          icon={<RefreshCw size={16} />}
          onClick={() => reload()}
          disabled={loading}
        />
      </div>

      <SectionPanel
        title={t('net.interfaces', { n: shown.length })}
        subtitle={t('net.interfacesHint')}
        bodyClassName="px-0 py-0 overflow-x-auto"
        actions={
          virtualCount > 0 ? (
            <label className="flex items-center gap-2 text-caption text-muted-foreground">
              {t('net.showVirtual', { n: virtualCount })}
              <ToggleSwitch checked={showVirtual} onChange={setShowVirtual} />
            </label>
          ) : undefined
        }
      >
        {shown.length === 0 ? (
          <p className="px-4 py-3 text-body text-muted-foreground">{t('net.noInterfaces')}</p>
        ) : (
          <table className="w-full text-body">
            <thead className="text-caption text-muted-foreground">
              <tr className="border-b border-border text-left">
                <th className="px-3 py-1.5 font-medium">{t('net.col.name')}</th>
                <th className="px-3 py-1.5 font-medium">{t('net.col.addresses')}</th>
                {!compact && <th className="px-3 py-1.5 font-medium">MAC</th>}
                <th className="px-3 py-1.5 text-right font-medium">MTU</th>
                {!compact && (
                  <th className="px-3 py-1.5 text-right font-medium">{t('net.col.speed')}</th>
                )}
                <th className="px-3 py-1.5 text-right font-medium">{t('net.col.rx')}</th>
                <th className="px-3 py-1.5 text-right font-medium">{t('net.col.tx')}</th>
                <th className="px-3 py-1.5 text-right font-medium">{t('net.col.errors')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => {
                const c = counters(i);
                const r = rates[i.name];
                const errs = c ? c.rxErrors + c.txErrors : null;
                const drops = c ? c.rxDropped + c.txDropped : null;
                return (
                  <tr key={i.name} className="border-b border-border/60 align-top last:border-0">
                    <td className="px-3 py-1.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          aria-hidden
                          className={cn(
                            'size-2 shrink-0 rounded-full',
                            i.state === 'up' || i.state === 'unknown'
                              ? 'bg-success dark:bg-chart-3'
                              : 'bg-muted-foreground/50',
                          )}
                        />
                        <span className="font-medium select-text">{i.name}</span>
                      </div>
                      <span className="text-caption text-muted-foreground">
                        {i.state}
                        {i.loopback
                          ? ` · ${t('net.loopback')}`
                          : i.virtual
                            ? ` · ${t('net.virtual')}`
                            : ''}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 font-mono text-mono select-text">
                      {[...i.ipv4, ...i.ipv6].length === 0
                        ? DASH
                        : [...i.ipv4, ...i.ipv6].map((a) => (
                            <div key={a.address} className="whitespace-nowrap">
                              {addr(a)}
                              {a.scope && a.scope !== 'global' && (
                                <span className="ml-1 text-muted-foreground">{a.scope}</span>
                              )}
                            </div>
                          ))}
                    </td>
                    {!compact && (
                      <td className="px-3 py-1.5 font-mono text-mono whitespace-nowrap select-text">
                        {i.mac ?? DASH}
                      </td>
                    )}
                    <td className="px-3 py-1.5 text-right tabular-nums">{i.mtu ?? DASH}</td>
                    {!compact && (
                      <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">
                        {i.speedMbps ? t('net.mbps', { n: i.speedMbps }) : DASH}
                      </td>
                    )}
                    <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">
                      {r ? rate(r.rx) : DASH}
                      <div className="text-caption text-muted-foreground">
                        {c ? bytes(c.rxBytes) : DASH}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">
                      {r ? rate(r.tx) : DASH}
                      <div className="text-caption text-muted-foreground">
                        {c ? bytes(c.txBytes) : DASH}
                      </div>
                    </td>
                    <td
                      className={cn(
                        'px-3 py-1.5 text-right tabular-nums whitespace-nowrap',
                        errs ? 'text-destructive' : undefined,
                      )}
                      title={t('net.errorsHint')}
                    >
                      {errs ?? DASH}
                      <div className="text-caption text-muted-foreground">
                        {drops !== null ? t('net.dropped', { n: drops }) : ''}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </SectionPanel>

      <SectionPanel
        title={t('net.routes', { n: data.routes.length })}
        subtitle={data.iproute ? t('net.routesHint') : t('net.routesFallback')}
        bodyClassName="px-0 py-0 overflow-x-auto"
      >
        {data.routes.length === 0 ? (
          <p className="px-4 py-3 text-body text-muted-foreground">{t('net.noRoutes')}</p>
        ) : (
          <table className="w-full text-body">
            <thead className="text-caption text-muted-foreground">
              <tr className="border-b border-border text-left">
                <th className="px-3 py-1.5 font-medium">{t('net.col.destination')}</th>
                <th className="px-3 py-1.5 font-medium">{t('net.col.gateway')}</th>
                <th className="px-3 py-1.5 font-medium">{t('net.col.dev')}</th>
                {!compact && <th className="px-3 py-1.5 font-medium">{t('net.col.src')}</th>}
                <th className="px-3 py-1.5 text-right font-medium">{t('net.col.metric')}</th>
              </tr>
            </thead>
            <tbody className="font-mono text-mono">
              {data.routes.map((r, idx) => (
                <tr
                  key={`${r.family}-${r.destination}-${r.dev ?? ''}-${idx}`}
                  className="border-b border-border/60 last:border-0"
                >
                  <td className="px-3 py-1 select-text">
                    {r.destination}
                    {r.kind !== 'unicast' && (
                      <span className="ml-1 text-muted-foreground">{r.kind}</span>
                    )}
                  </td>
                  <td className="px-3 py-1 select-text">{r.gateway ?? DASH}</td>
                  <td className="px-3 py-1">{r.dev ?? DASH}</td>
                  {!compact && <td className="px-3 py-1 select-text">{r.src ?? DASH}</td>}
                  <td className="px-3 py-1 text-right tabular-nums">{r.metric ?? DASH}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SectionPanel>

      <SectionPanel
        title={t('net.dns')}
        subtitle={data.dns.stub ? t('net.dnsStub') : t('net.dnsHint')}
      >
        <div className="flex flex-col gap-1 text-body">
          {dnsServers.length === 0 ? (
            <p className="text-muted-foreground">{t('net.noDns')}</p>
          ) : (
            dnsServers.map((s) => (
              <span key={s} className="font-mono text-mono select-text">
                {s}
              </span>
            ))
          )}
          {data.dns.search.length > 0 && (
            <p className="text-caption text-muted-foreground">
              {t('net.dnsSearch', { list: data.dns.search.join(' ') })}
            </p>
          )}
        </div>
      </SectionPanel>
    </div>
  );
}
