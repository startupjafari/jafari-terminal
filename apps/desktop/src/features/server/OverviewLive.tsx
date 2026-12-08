import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { ServerCapabilities } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { SegmentedTabs } from '../../shared/ui/segmented-tabs';
import { TONE_CLASS, TONE_BG, type ChartSpec } from '../metrics/chips';
import {
  bytes,
  CRIT_PCT,
  DASH,
  duration,
  level,
  load,
  loadPct,
  pct,
  rate,
  WARN_PCT,
} from '../metrics/format';
import { readout, TimeChart } from '../metrics/TimeChart';
import { HISTORY_MS, monitorOf, startPolling, useMonitor, type Point } from './monitor';
// ── s7d ──
import { monitorDef, setMonitorInterval, useMonitorInterval } from './perf/intervals';
// ── end s7d ──
// ── s7a: links ──
import { LinkButton } from './links/LinkButton';
// ── end s7a ──

type ChartId = 'cpu' | 'mem' | 'load' | 'disk' | 'net';

const PCT_LINES = [WARN_PCT, CRIT_PCT];

const finite = (xs: (number | null)[]) =>
  xs.filter((x): x is number => x !== null && Number.isFinite(x));

/** The shortest span a chart shows: a fresh connection is not a dot at the edge. */
export const MIN_WINDOW_MS = 5 * 60 * 1000;

/** How far back the charts reach: the history there is, 5 min to an hour. */
export function chartWindow(times: readonly number[]): number {
  const span = (times[times.length - 1] ?? 0) - (times[0] ?? 0);
  return Math.min(HISTORY_MS, Math.max(MIN_WINDOW_MS, Math.ceil(span / 60_000) * 60_000));
}

/** The Overview's charts: one measure per chart, one axis each. */
function specOf(id: ChartId, points: Point[], cpus: number | null): ChartSpec {
  switch (id) {
    case 'cpu':
      return {
        series: [{ label: t('live.cpu'), values: points.map((p) => p.cpu), cls: 'text-chart-1' }],
        max: 100,
        thresholds: PCT_LINES,
        fmt: pct,
      };
    case 'mem':
      return {
        series: [
          { label: t('live.ram'), values: points.map((p) => p.mem), cls: 'text-chart-1' },
          {
            label: t('live.swap'),
            values: points.map((p) => p.swap),
            cls: 'text-muted-foreground',
            dashed: true,
          },
        ],
        max: 100,
        thresholds: PCT_LINES,
        fmt: pct,
      };
    case 'load': {
      const values = points.map((p) => p.load1);
      return {
        series: [{ label: t('live.load'), values, cls: 'text-chart-1' }],
        max: Math.max(cpus ?? 1, ...finite(values)),
        thresholds: cpus ? PCT_LINES.map((x) => (x / 100) * cpus) : [],
        fmt: load,
      };
    }
    case 'disk': {
      const read = points.map((p) => p.read);
      const write = points.map((p) => p.write);
      return {
        series: [
          { label: t('live.read'), values: read, cls: 'text-chart-1' },
          { label: t('live.write'), values: write, cls: 'text-muted-foreground', dashed: true },
        ],
        // A floor keeps an idle disk from drawing noise across the height.
        max: Math.max(64 * 1024, ...finite(read), ...finite(write)),
        thresholds: [],
        fmt: rate,
      };
    }
    case 'net': {
      const rx = points.map((p) => p.rx);
      const tx = points.map((p) => p.tx);
      return {
        series: [
          { label: t('live.rx'), values: rx, cls: 'text-chart-1' },
          { label: t('live.tx'), values: tx, cls: 'text-muted-foreground', dashed: true },
        ],
        max: Math.max(1024, ...finite(rx), ...finite(tx)),
        thresholds: [],
        fmt: rate,
      };
    }
  }
}

const CHARTS: { id: ChartId; title: MessageKey }[] = [
  { id: 'cpu', title: 'live.cpu' },
  { id: 'mem', title: 'live.memory' },
  { id: 'load', title: 'live.load' },
  { id: 'disk', title: 'live.diskIo' },
  { id: 'net', title: 'live.network' },
];

// ── s7d ──
/** The Overview's interval choices, ms: the configured one among them. */
function overviewChoices(currentMs: number): number[] {
  const all = new Set([currentMs, ...monitorDef('overview').choices.map((s) => s * 1000)]);
  return [...all].sort((a, b) => a - b);
}
// ── end s7d ──

/**
 * Live load of the server (ТЗ §4): tiles with the current values (a click
 * shows the chart behind it), an hour of history, per-core load, disks,
 * the busiest processes, logged-in users, services and containers. Polled
 * over the remote engine while this view is shown.
 */
export function OverviewLive({
  sessionId,
  caps,
  tabId,
}: {
  sessionId: string;
  caps: ServerCapabilities;
  /** The server tab: links to other sections (ADR-0030). */
  tabId?: string;
}) {
  // ── s7d: the interval is a setting (Settings → Мониторинг) ──
  const interval = useMonitorInterval('overview');
  // ── end s7d ──
  const m = useMonitor((s) => monitorOf(s, sessionId));
  const chartRefs = useRef<Partial<Record<ChartId, HTMLElement | null>>>({});
  const [focus, setFocus] = useState<ChartId | null>(null);

  useEffect(() => startPolling(sessionId, interval), [sessionId, interval]);

  const now = m.points[m.points.length - 1] ?? null;
  const last = m.last;
  const cpus = caps.cpus ?? last?.cores.length ?? null;

  const show = (id: ChartId) => {
    setFocus(id);
    chartRefs.current[id]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  return (
    <section aria-label={t('live.title')} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('live.title')}
        </h3>
        {m.error && (
          <span role="status" className="flex items-center gap-1 text-xs text-warning">
            <AlertTriangle size={16} aria-hidden />
            {t('live.failed')}: {m.error}
          </span>
        )}
        <span className="text-xs text-muted-foreground">{t('live.interval')}</span>
        <SegmentedTabs
          compact
          aria-label={t('live.interval')}
          items={overviewChoices(interval).map((ms) => ({
            value: String(ms),
            label: `${ms / 1000} с`,
          }))}
          value={String(interval)}
          onChange={(v) => void setMonitorInterval('overview', Number(v) / 1000)}
        />
      </div>

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
        <Tile
          label={t('live.cpu')}
          value={pct(now?.cpu)}
          tone={level(now?.cpu)}
          onClick={() => show('cpu')}
        />
        <Tile
          label={t('live.ram')}
          value={pct(now?.mem)}
          hint={
            last?.mem
              ? `${bytes(last.mem.total - last.mem.available)} / ${bytes(last.mem.total)}`
              : undefined
          }
          tone={level(now?.mem)}
          onClick={() => show('mem')}
        />
        <Tile
          label={t('live.swap')}
          value={last?.mem && last.mem.swapTotal === 0 ? t('live.noSwap') : pct(now?.swap)}
          tone={level(now?.swap)}
          onClick={() => show('mem')}
        />
        <Tile
          label={t('live.load')}
          value={load(now?.load1)}
          hint={cpus ? t('live.ofCpus', { n: cpus }) : undefined}
          tone={level(loadPct(now?.load1 ?? null, cpus))}
          onClick={() => show('load')}
        />
        <Tile
          label={t('live.diskTile')}
          value={now?.read == null ? DASH : `↓${rate(now.read)}`}
          hint={now?.write == null ? undefined : `↑${rate(now.write)}`}
          onClick={() => show('disk')}
        />
        <Tile
          label={t('live.network')}
          value={now?.rx == null ? DASH : `↓${rate(now.rx)}`}
          hint={now?.tx == null ? undefined : `↑${rate(now.tx)}`}
          onClick={() => show('net')}
        />
        <Tile
          label={t('live.processes')}
          value={last?.procsTotal?.toString() ?? DASH}
          hint={
            last?.procsRunning != null ? t('live.running', { n: last.procsRunning }) : undefined
          }
        />
        <Tile label={t('live.uptime')} value={duration(last?.uptimeSecs)} />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {CHARTS.map((c) => (
          <ChartPanel
            key={c.id}
            ref={(el) => {
              chartRefs.current[c.id] = el;
            }}
            title={t(c.title)}
            spec={specOf(c.id, m.points, cpus)}
            points={m.points}
            focused={focus === c.id}
          >
            {c.id === 'cpu' && now && now.cores.length > 0 && <Cores cores={now.cores} />}
          </ChartPanel>
        ))}
        <MountsPanel sessionId={sessionId} tabId={tabId} />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <ProcessesPanel sessionId={sessionId} tabId={tabId} />
        <InventoryPanel sessionId={sessionId} tabId={tabId} />
      </div>
    </section>
  );
}

function Tile({
  label,
  value,
  hint,
  tone = 'none',
  onClick,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'ok' | 'warn' | 'crit' | 'none';
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="truncate text-xs text-muted-foreground">{label}</span>
      <span className="flex items-center gap-2 text-lg font-semibold tabular-nums">
        {tone !== 'none' && tone !== 'ok' && (
          <span aria-hidden className={cn('size-2 shrink-0 rounded-full', TONE_BG[tone])} />
        )}
        <span className="truncate">{value}</span>
      </span>
      <span className="truncate text-xs text-muted-foreground tabular-nums">{hint ?? ' '}</span>
    </>
  );
  const cls =
    'flex min-w-0 flex-col items-start gap-0.5 rounded-lg border border-border bg-card p-3 text-left';
  if (!onClick) return <div className={cls}>{body}</div>;
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('live.showChart')}
      className={cn(
        cls,
        'transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
      )}
    >
      {body}
    </button>
  );
}

function ChartPanel({
  ref,
  title,
  spec,
  points,
  focused,
  children,
}: {
  ref: (el: HTMLElement | null) => void;
  title: string;
  spec: ChartSpec;
  points: Point[];
  focused: boolean;
  children?: ReactNode;
}) {
  const times = useMemo(() => points.map((p) => p.at), [points]);
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const hover = hoverAt === null ? -1 : times.indexOf(hoverAt);
  return (
    <section
      ref={ref}
      aria-label={title}
      className={cn(
        'flex flex-col gap-2 rounded-lg border bg-card p-3 text-xs',
        focused ? 'border-primary' : 'border-border',
      )}
    >
      <div className="flex h-(--h-xs) items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{title}</h4>
        <span className="truncate text-right text-muted-foreground tabular-nums">
          {hover >= 0 ? readout(spec, hover, times[hover]!) : ''}
        </span>
      </div>
      <TimeChart
        spec={spec}
        times={times}
        windowMs={chartWindow(times)}
        fresh={null}
        hover={hover >= 0 ? hover : null}
        onHover={(i) => setHoverAt(i === null ? null : (times[i] ?? null))}
      />
      {children}
    </section>
  );
}

/** Each core's load now: one thin bar per core, the value on hover. */
function Cores({ cores }: { cores: (number | null)[] }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground">{t('live.cores', { n: cores.length })}</span>
      <div
        className="flex h-10 items-end gap-0.5"
        role="list"
        aria-label={t('live.cores', { n: cores.length })}
      >
        {cores.map((c, i) => (
          <div
            key={i}
            role="listitem"
            title={`${t('live.core')} ${i}: ${pct(c)}`}
            aria-label={`${t('live.core')} ${i}: ${pct(c)}`}
            className="flex h-full min-w-0 flex-1 items-end rounded-sm bg-muted"
          >
            <div
              className={cn(
                'w-full rounded-t-sm',
                c !== null && c >= WARN_PCT ? TONE_BG[level(c)] : 'bg-chart-1',
              )}
              style={{ height: `${Math.max(2, c ?? 0)}%` }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function PanelBox({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 text-sm',
        className,
      )}
    >
      <h4 className="text-sm font-medium">{title}</h4>
      {children}
    </section>
  );
}

function MountsPanel({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const inv = useMonitor((s) => monitorOf(s, sessionId).inventory);
  const err = useMonitor((s) => monitorOf(s, sessionId).inventoryError);
  return (
    <PanelBox title={t('live.disks')}>
      {!inv ? (
        <p className="text-muted-foreground">{err ?? t('live.loading')}</p>
      ) : inv.mounts.length === 0 ? (
        <p className="text-muted-foreground">{t('live.noMounts')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {inv.mounts.map((mnt) => {
            const tone = level(mnt.pct);
            return (
              <li key={`${mnt.source}:${mnt.mount}`} className="flex flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span
                    className="min-w-0 truncate font-mono"
                    title={`${mnt.source} → ${mnt.mount}`}
                  >
                    {/* ── s7a: links ── a mount → the disk analyzer on it */}
                    {tabId ? (
                      <LinkButton
                        look="text"
                        tabId={tabId}
                        sessionId={sessionId}
                        label={t('links.analyze', { path: mnt.mount })}
                        intent={{ section: 'storage', tab: 'analyze', path: mnt.mount }}
                      >
                        {mnt.mount}
                      </LinkButton>
                    ) : (
                      mnt.mount
                    )}
                    {/* ── end s7a ── */}
                  </span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {bytes(mnt.used)} / {bytes(mnt.size)} ·{' '}
                    <span className={cn(tone !== 'ok' && TONE_CLASS[tone])}>{mnt.pct}%</span>
                  </span>
                </div>
                <div
                  className="h-2 overflow-hidden rounded-full bg-muted"
                  role="meter"
                  aria-label={mnt.mount}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={mnt.pct}
                >
                  <div
                    className={cn(
                      'h-full rounded-full',
                      tone === 'ok' || tone === 'none' ? 'bg-chart-1' : TONE_BG[tone],
                    )}
                    style={{ width: `${Math.min(100, mnt.pct)}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </PanelBox>
  );
}

function ProcessesPanel({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const top = useMonitor((s) => monitorOf(s, sessionId).last?.top);
  const withCpu = !!top?.some((p) => p.cpu !== null);
  return (
    <PanelBox title={t('live.topProcesses')} className="lg:col-span-2">
      {/* ── s7a: links ── the process causing the load (ТЗ §32) */}
      {tabId && (
        <div className="flex flex-wrap gap-1.5">
          <LinkButton
            tabId={tabId}
            sessionId={sessionId}
            label={t('links.busiestCpu')}
            intent={{ section: 'processes', sort: 'cpu' }}
          />
          <LinkButton
            tabId={tabId}
            sessionId={sessionId}
            label={t('links.busiestMem')}
            intent={{ section: 'processes', sort: 'memory' }}
          />
        </div>
      )}
      {/* ── end s7a ── */}
      {!top ? (
        <p className="text-muted-foreground">{t('live.loading')}</p>
      ) : top.length === 0 ? (
        <p className="text-muted-foreground">{t('live.noProcesses')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-2 font-normal">PID</th>
                <th className="py-1 pr-2 font-normal">{t('live.user')}</th>
                {withCpu && <th className="py-1 pr-2 text-right font-normal">CPU</th>}
                {withCpu && <th className="py-1 pr-2 text-right font-normal">MEM</th>}
                <th className="py-1 pr-2 text-right font-normal">RSS</th>
                <th className="py-1 pr-2 font-normal">{t('live.elapsed')}</th>
                <th className="py-1 font-normal">{t('live.command')}</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {top.map((p) => (
                <tr key={p.pid} className="border-t border-border">
                  <td className="py-1 pr-2">
                    {/* ── s7a: links ── */}
                    {tabId ? (
                      <LinkButton
                        look="text"
                        tabId={tabId}
                        sessionId={sessionId}
                        label={t('links.openProcess', { pid: p.pid })}
                        intent={{ section: 'processes', pid: p.pid }}
                      >
                        {p.pid}
                      </LinkButton>
                    ) : (
                      p.pid
                    )}
                    {/* ── end s7a ── */}
                  </td>
                  <td className="max-w-24 truncate py-1 pr-2">{p.user}</td>
                  {withCpu && <td className="py-1 pr-2 text-right">{p.cpu?.toFixed(1) ?? DASH}</td>}
                  {withCpu && <td className="py-1 pr-2 text-right">{p.mem?.toFixed(1) ?? DASH}</td>}
                  <td className="py-1 pr-2 text-right">
                    {p.rssKb == null ? DASH : bytes(p.rssKb * 1024)}
                  </td>
                  <td className="py-1 pr-2">{p.elapsed ?? DASH}</td>
                  <td className="max-w-0 truncate py-1 font-mono" title={p.command}>
                    {p.command}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PanelBox>
  );
}

function InventoryPanel({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const inv = useMonitor((s) => monitorOf(s, sessionId).inventory);
  return (
    <PanelBox title={t('live.inventory')}>
      {!inv ? (
        <p className="text-muted-foreground">{t('live.loading')}</p>
      ) : (
        <dl className="flex flex-col gap-2">
          <div>
            <dt className="text-xs text-muted-foreground">{t('live.users')}</dt>
            <dd>
              {inv.users.length === 0
                ? t('live.noUsers')
                : inv.users.map((u) => (
                    <div key={`${u.name}:${u.tty}`} className="truncate text-xs" title={u.since}>
                      <span className="font-medium">{u.name}</span>{' '}
                      <span className="text-muted-foreground">
                        {u.tty} · {u.since}
                      </span>
                    </div>
                  ))}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('live.services')}</dt>
            <dd>
              {inv.services === null ? (
                <span className="text-muted-foreground">{t('live.noSystemd')}</span>
              ) : (
                <>
                  {t('live.servicesCount', {
                    running: inv.services.running,
                    total: inv.services.total,
                  })}
                  {inv.services.failed > 0 && (
                    <div className="mt-1 flex flex-col gap-0.5 text-xs">
                      <span className="flex items-center gap-1 text-destructive">
                        <AlertTriangle size={14} aria-hidden />
                        {t('live.failedServices', { n: inv.services.failed })}
                      </span>
                      {inv.services.failedUnits.map((u) =>
                        // ── s7a: links ──
                        tabId ? (
                          <LinkButton
                            key={u}
                            look="text"
                            className="font-mono"
                            tabId={tabId}
                            sessionId={sessionId}
                            label={t('links.openService', { unit: u })}
                            intent={{ section: 'services', unit: u }}
                          >
                            {u}
                          </LinkButton>
                        ) : (
                          // ── end s7a ──
                          <span key={u} className="truncate font-mono">
                            {u}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('live.containers')}</dt>
            <dd>
              {inv.containers === null ? (
                <span className="text-muted-foreground">{t('live.noDocker')}</span>
              ) : (
                // ── s7a: links ──
                <>
                  {t('live.containersCount', {
                    running: inv.containers.running,
                    total: inv.containers.total,
                  })}{' '}
                  {tabId && (
                    <LinkButton
                      look="text"
                      tabId={tabId}
                      sessionId={sessionId}
                      label={t('links.toDocker')}
                      intent={{ section: 'docker', tab: 'containers', stats: true }}
                    />
                  )}
                </>
                // ── end s7a ──
              )}
            </dd>
          </div>
        </dl>
      )}
    </PanelBox>
  );
}
