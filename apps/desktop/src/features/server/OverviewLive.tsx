import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { ProcessInfo, ServerCapabilities } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { getLocale, t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ChartCard } from '../../shared/ui/chart-card';
import { EmptyState } from '../../shared/ui/empty-state';
import { LoadingState } from '../../shared/ui/loading-state';
import { MetricCard, type MetricTone } from '../../shared/ui/metric-card';
import { SegmentedTabs } from '../../shared/ui/segmented-tabs';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { UsageBar } from '../../shared/ui/usage-bar';
import type { AxisScale } from '../metrics/chart';
import type { ChartSpec } from '../metrics/chips';
import {
  bytes,
  CRIT_PCT,
  DASH,
  duration,
  freshness,
  level,
  load,
  loadPct,
  pct,
  rate,
  WARN_PCT,
  type Level,
} from '../metrics/format';
import { useNow } from '../metrics/summary';
import { TimeChart } from '../metrics/TimeChart';
import {
  HISTORY_MS,
  monitorOf,
  startPolling,
  useMonitor,
  type Point,
  type ServerMonitor,
} from './monitor';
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
export const MIN_WINDOW_MS = 2 * 60 * 1000;

/** How far back the charts reach: the history there is, 2 min to an hour. */
export function chartWindow(times: readonly number[]): number {
  const span = (times[times.length - 1] ?? 0) - (times[0] ?? 0);
  return Math.min(HISTORY_MS, Math.max(MIN_WINDOW_MS, Math.ceil(span / 60_000) * 60_000));
}

/**
 * The Overview's charts: one measure per chart, one axis each. Series
 * colours come from TimeChart (`--chart-1…`, in order), labels and units
 * from the catalog.
 */
export function specOf(id: ChartId, points: Point[], cpus: number | null): ChartSpec {
  const series = (label: string, values: (number | null)[]) => ({ label, values, cls: '' });
  switch (id) {
    case 'cpu':
      return {
        series: [
          series(
            t('ui3.monitoring.s.cpu'),
            points.map((p) => p.cpu),
          ),
        ],
        max: 100,
        thresholds: PCT_LINES,
        fmt: pct,
      };
    case 'mem':
      return {
        series: [
          series(
            t('ui3.monitoring.s.ram'),
            points.map((p) => p.mem),
          ),
          series(
            t('ui3.monitoring.s.swap'),
            points.map((p) => p.swap),
          ),
        ],
        max: 100,
        thresholds: PCT_LINES,
        fmt: pct,
      };
    case 'load': {
      const l1 = points.map((p) => p.load1);
      const l5 = points.map((p) => p.load5 ?? null);
      const l15 = points.map((p) => p.load15 ?? null);
      return {
        series: [
          series(t('ui3.monitoring.s.load1'), l1),
          series(t('ui3.monitoring.s.load5'), l5),
          series(t('ui3.monitoring.s.load15'), l15),
        ],
        // The CPU count is the «full» line: 1.0 per CPU is 100 %.
        max: Math.max(cpus ?? 1, ...finite(l1), ...finite(l5), ...finite(l15)),
        thresholds: cpus ? PCT_LINES.map((x) => (x / 100) * cpus) : [],
        fmt: load,
      };
    }
    case 'disk': {
      const read = points.map((p) => p.read);
      const write = points.map((p) => p.write);
      return {
        series: [
          series(t('ui3.monitoring.s.read'), read),
          series(t('ui3.monitoring.s.write'), write),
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
        series: [series(t('ui3.monitoring.s.rx'), rx), series(t('ui3.monitoring.s.tx'), tx)],
        max: Math.max(1024, ...finite(rx), ...finite(tx)),
        thresholds: [],
        fmt: rate,
      };
    }
  }
}

const CHARTS: { id: ChartId; title: MessageKey; unit: MessageKey; scale: AxisScale }[] = [
  { id: 'cpu', title: 'ui3.monitoring.ch.cpu', unit: 'ui3.monitoring.unit.pct', scale: 'fixed' },
  { id: 'mem', title: 'ui3.monitoring.ch.mem', unit: 'ui3.monitoring.unit.pct', scale: 'fixed' },
  {
    id: 'load',
    title: 'ui3.monitoring.ch.load',
    unit: 'ui3.monitoring.unit.load',
    scale: 'number',
  },
  { id: 'disk', title: 'ui3.monitoring.ch.disk', unit: 'ui3.monitoring.unit.rate', scale: 'bytes' },
  { id: 'net', title: 'ui3.monitoring.ch.net', unit: 'ui3.monitoring.unit.rate', scale: 'bytes' },
];

const TONE: Record<Level, MetricTone> = {
  ok: 'default',
  none: 'default',
  warn: 'warning',
  crit: 'danger',
};

/** Grid of equal cards that reflows with the width (ТЗ §11, §36). */
/** Every gap on the page is the panel gap (ADR-0035 §8). */
const CARD_GRID =
  'grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-(--panel-gap)';
const CHART_GRID =
  'grid grid-cols-[repeat(auto-fill,minmax(min(100%,24rem),1fr))] gap-(--panel-gap)';

// ── s7d ──
/** The Overview's interval choices, ms: the configured one among them. */
function overviewChoices(currentMs: number): number[] {
  const all = new Set([currentMs, ...monitorDef('overview').choices.map((s) => s * 1000)]);
  return [...all].sort((a, b) => a - b);
}
// ── end s7d ──

/**
 * Why a value is «—» (never 0): nothing measured yet, the server did not
 * answer, a rate that needs a second sample, or the host does not report it.
 */
export function whyMissing(m: ServerMonitor, kind: 'level' | 'rate', reported = true): string {
  if (!m.last) return m.error ? t('ui3.monitoring.why.failed') : t('ui3.monitoring.why.waiting');
  if (!reported) return t('ui3.monitoring.why.absent');
  return kind === 'rate' ? t('ui3.monitoring.why.rate') : t('ui3.monitoring.why.absent');
}

/**
 * Live load of the server (ТЗ §11): compact cards with the current values (a
 * click shows the chart behind it), an hour of history in charts with axes,
 * legends and tooltips, file systems, the busiest processes, logged-in
 * users, services and containers. Polled over the remote engine while this
 * view is shown; the status bar reads the same polls (one collection).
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
  const cpus = caps.cpus ?? m.last?.cores.length ?? null;
  const times = useMemo(() => m.points.map((p) => p.at), [m.points]);
  const windowMs = chartWindow(times);
  // Stable per poll: a chart re-renders when its data changed, not on every page render.
  const specs = useMemo(
    () =>
      Object.fromEntries(CHARTS.map((c) => [c.id, specOf(c.id, m.points, cpus)])) as Record<
        ChartId,
        ChartSpec
      >,
    [m.points, cpus],
  );
  const anchors = useMemo(
    () =>
      Object.fromEntries(
        CHARTS.map((c) => [
          c.id,
          (el: HTMLElement | null) => {
            chartRefs.current[c.id] = el;
          },
        ]),
      ) as Record<ChartId, (el: HTMLElement | null) => void>,
    [],
  );

  const show = (id: ChartId) => {
    setFocus(id);
    chartRefs.current[id]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  return (
    <section aria-label={t('ui3.monitoring.title')} className="flex flex-col gap-(--panel-gap)">
      <div className="flex min-h-(--h-md) flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-heading">{t('ui3.monitoring.title')}</h3>
        <Updated at={m.last?.at ?? null} />
        {m.error && (
          <span role="status" className="flex min-w-0 items-center gap-1 text-caption text-warning">
            <AlertTriangle className="size-(--icon) shrink-0" aria-hidden />
            <span className="truncate" title={m.error}>
              {t('ui3.monitoring.failed', { error: m.error })}
            </span>
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          <span className="text-caption text-muted-foreground">{t('live.interval')}</span>
          <SegmentedTabs
            compact
            aria-label={t('live.interval')}
            items={overviewChoices(interval).map((ms) => ({
              value: String(ms),
              label: t('ui3.monitoring.secs', { n: ms / 1000 }),
            }))}
            value={String(interval)}
            onChange={(v) => void setMonitorInterval('overview', Number(v) / 1000)}
          />
        </span>
      </div>

      <Kpis m={m} now={now} cpus={cpus} onShow={show} />

      <div role="group" aria-label={t('ui3.monitoring.charts')} className={CHART_GRID}>
        {CHARTS.map((c) => (
          <LiveChart
            key={c.id}
            anchor={anchors[c.id]}
            title={t(c.title)}
            unit={t(c.unit)}
            spec={specs[c.id]}
            scale={c.scale}
            times={times}
            windowMs={windowMs}
            focused={focus === c.id}
          >
            {c.id === 'cpu' && now && now.cores.length > 0 && <Cores cores={now.cores} />}
          </LiveChart>
        ))}
        <MountsCard sessionId={sessionId} tabId={tabId} />
      </div>

      <div className="grid grid-cols-1 gap-(--panel-gap) xl:grid-cols-3">
        <ProcessesCard sessionId={sessionId} tabId={tabId} />
        <InventoryCard sessionId={sessionId} tabId={tabId} />
      </div>
    </section>
  );
}

/** «Обновлено 3 с назад» / «Данные 2 мин назад» — ticks on its own, not the whole page. */
function Updated({ at }: { at: number | null }) {
  const clock = useNow(1000);
  const f = freshness(at, clock);
  if (!f) return null;
  return (
    <span
      className={cn(
        'text-caption tabular-nums',
        f.stale ? 'text-warning' : 'text-muted-foreground',
      )}
    >
      {f.text}
    </span>
  );
}

/** The top row: one compact MetricCard per metric the engine collects. */
function Kpis({
  m,
  now,
  cpus,
  onShow,
}: {
  m: ServerMonitor;
  now: Point | null;
  cpus: number | null;
  onShow: (id: ChartId) => void;
}) {
  const last = m.last;
  const mem = last?.mem ?? null;
  const noSwap = mem !== null && mem.swapTotal === 0;
  const realNets = last ? last.net.filter((n) => !n.virtual).length > 0 : true;
  const round = (v: number | null | undefined) => (v == null ? null : Math.round(v));
  const booted =
    last && last.uptimeSecs !== null
      ? new Date(last.at - last.uptimeSecs * 1000).toLocaleString(
          getLocale() === 'en' ? 'en-GB' : 'ru-RU',
          { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' },
        )
      : null;
  return (
    <div role="group" aria-label={t('ui3.monitoring.kpis')} className={CARD_GRID}>
      <MetricCard
        label={t('ui3.monitoring.card.cpu')}
        value={round(now?.cpu)}
        unit="%"
        tone={TONE[level(now?.cpu)]}
        secondary={
          now?.cpu == null
            ? whyMissing(m, 'rate', !!last?.cpu)
            : cpus
              ? t('ui3.monitoring.sec.cores', { n: cpus })
              : undefined
        }
        onClick={() => onShow('cpu')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.ram')}
        value={round(now?.mem)}
        unit="%"
        tone={TONE[level(now?.mem)]}
        secondary={
          mem
            ? t('ui3.monitoring.sec.memOf', {
                used: bytes(mem.total - mem.available),
                total: bytes(mem.total),
              })
            : whyMissing(m, 'level')
        }
        onClick={() => onShow('mem')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.swap')}
        value={noSwap ? null : round(now?.swap)}
        unit="%"
        tone={TONE[level(now?.swap)]}
        secondary={
          noSwap
            ? t('ui3.monitoring.why.noSwap')
            : mem
              ? t('ui3.monitoring.sec.memOf', {
                  used: bytes(mem.swapTotal - mem.swapFree),
                  total: bytes(mem.swapTotal),
                })
              : whyMissing(m, 'level')
        }
        onClick={() => onShow('mem')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.load')}
        value={now?.load1 == null ? null : load(now.load1)}
        tone={TONE[level(loadPct(now?.load1 ?? null, cpus))]}
        secondary={
          now?.load1 == null
            ? whyMissing(m, 'level')
            : cpus
              ? t('ui3.monitoring.sec.loadOf', {
                  a: load(now.load5),
                  b: load(now.load15),
                  n: cpus,
                })
              : t('ui3.monitoring.sec.load', { a: load(now.load5), b: load(now.load15) })
        }
        onClick={() => onShow('load')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.disk')}
        value={now?.read == null ? null : bytes(now.read)}
        unit={t('ui3.monitoring.unit.perSec')}
        secondary={
          now?.read == null
            ? whyMissing(m, 'rate', !!last?.disks.length)
            : t('ui3.monitoring.sec.write', { v: rate(now.write) })
        }
        onClick={() => onShow('disk')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.net')}
        value={now?.rx == null ? null : bytes(now.rx)}
        unit={t('ui3.monitoring.unit.perSec')}
        secondary={
          now?.rx == null
            ? whyMissing(m, 'rate', realNets)
            : t('ui3.monitoring.sec.tx', { v: rate(now.tx) })
        }
        onClick={() => onShow('net')}
      />
      <MetricCard
        label={t('ui3.monitoring.card.procs')}
        value={last?.procsTotal ?? null}
        secondary={
          last?.procsRunning != null
            ? t('ui3.monitoring.sec.running', { n: last.procsRunning })
            : whyMissing(m, 'level')
        }
      />
      <MetricCard
        label={t('ui3.monitoring.card.uptime')}
        value={last?.uptimeSecs == null ? null : duration(last.uptimeSecs)}
        valueChars={8}
        secondary={
          booted ? t('ui3.monitoring.sec.booted', { date: booted }) : whyMissing(m, 'level')
        }
      />
    </div>
  );
}

/**
 * One chart card. Memoised: a hover in one chart, or a re-render of the
 * page for another reason, does not redraw the others; a new poll updates
 * every chart in place (same elements, new path data).
 */
const LiveChart = memo(function LiveChart({
  anchor,
  title,
  unit,
  spec,
  scale,
  times,
  windowMs,
  focused,
  children,
}: {
  /** The card's element (a metric card scrolls it into view). */
  anchor: (el: HTMLElement | null) => void;
  title: string;
  unit: string;
  spec: ChartSpec;
  scale: AxisScale;
  times: readonly number[];
  windowMs: number;
  focused: boolean;
  children?: ReactNode;
}) {
  // The sample under the pointer, by time: indices shift as old samples drop off.
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const hover = hoverAt === null ? -1 : times.indexOf(hoverAt);
  return (
    <div ref={anchor} className="flex min-w-0">
      <ChartCard
        title={title}
        unit={unit}
        className={cn('flex-1', focused && 'border-primary')}
        bodyClassName="flex min-h-0 flex-col gap-2"
      >
        <div className="relative min-h-48 flex-1">
          <TimeChart
            fill
            spec={spec}
            scale={scale}
            times={times}
            windowMs={windowMs}
            fresh={null}
            hover={hover >= 0 ? hover : null}
            onHover={(i) => setHoverAt(i === null ? null : (times[i] ?? null))}
          />
        </div>
        {children}
      </ChartCard>
    </div>
  );
});

/** Each core's load now: a compact grid of meters (the value next to each). */
function Cores({ cores }: { cores: (number | null)[] }) {
  return (
    <div className="flex flex-col gap-1 border-t border-border pt-2">
      <span className="text-caption text-muted-foreground">
        {t('ui3.monitoring.cores', { n: cores.length })}
      </span>
      <ul
        aria-label={t('ui3.monitoring.cores', { n: cores.length })}
        className="grid max-h-24 grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-x-3 gap-y-1 overflow-auto"
      >
        {cores.map((c, i) => (
          <li key={i} className="flex min-w-0 items-center gap-2">
            <span className="w-[3ch] shrink-0 text-right text-caption text-muted-foreground tabular-nums">
              {i}
            </span>
            <UsageBar
              variant="inline"
              className="flex-1"
              label={t('ui3.monitoring.core', { i })}
              value={c === null ? null : c / 100}
              showValue
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function MountsCard({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const inv = useMonitor((s) => monitorOf(s, sessionId).inventory);
  const err = useMonitor((s) => monitorOf(s, sessionId).inventoryError);
  return (
    <ChartCard
      title={t('ui3.monitoring.ch.fs')}
      unit={t('ui3.monitoring.unit.pct')}
      bodyClassName="min-h-0 max-h-72 overflow-auto"
    >
      {!inv ? (
        err ? (
          <p role="status" className="text-body text-warning">
            {t('ui3.monitoring.fs.failed', { error: err })}
          </p>
        ) : (
          <LoadingState />
        )
      ) : inv.mounts.length === 0 ? (
        <p className="text-body text-muted-foreground">{t('live.noMounts')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {inv.mounts.map((mnt) => (
            <li
              key={`${mnt.source}:${mnt.mount}`}
              className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3"
            >
              <span
                className="min-w-0 truncate font-mono text-mono"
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
              <UsageBar
                label={mnt.mount}
                value={Number.isFinite(mnt.pct) ? mnt.pct / 100 : null}
                valueText={`${pct(mnt.pct)} · ${t('ui3.monitoring.fs.used', {
                  used: bytes(mnt.used),
                  size: bytes(mnt.size),
                })}`}
              />
            </li>
          ))}
        </ul>
      )}
    </ChartCard>
  );
}

const procColumns = (
  sessionId: string,
  tabId: string | undefined,
  withCpu: boolean,
): DataTableColumn<ProcessInfo>[] => [
  {
    id: 'pid',
    header: t('ui3.monitoring.procs.pid'),
    width: 72,
    align: 'end',
    cell: (p) =>
      // ── s7a: links ──
      tabId ? (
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
      ),
    // ── end s7a ──
    sortValue: (p) => p.pid,
  },
  {
    id: 'user',
    header: t('live.user'),
    width: 96,
    grow: 0.3,
    maxWidth: 180,
    cell: (p) => p.user,
    sortValue: (p) => p.user,
  },
  ...(withCpu
    ? [
        {
          id: 'cpu',
          header: t('ui3.monitoring.procs.cpu'),
          width: 64,
          align: 'end' as const,
          descFirst: true,
          cell: (p: ProcessInfo) => p.cpu?.toFixed(1) ?? DASH,
          sortValue: (p: ProcessInfo) => p.cpu ?? -1,
        },
        {
          id: 'mem',
          header: t('ui3.monitoring.procs.mem'),
          width: 64,
          align: 'end' as const,
          descFirst: true,
          cell: (p: ProcessInfo) => p.mem?.toFixed(1) ?? DASH,
          sortValue: (p: ProcessInfo) => p.mem ?? -1,
        },
      ]
    : []),
  {
    id: 'rss',
    header: t('ui3.monitoring.procs.rss'),
    width: 80,
    align: 'end',
    descFirst: true,
    cell: (p) => (p.rssKb == null ? DASH : bytes(p.rssKb * 1024)),
    sortValue: (p) => p.rssKb ?? -1,
  },
  {
    id: 'elapsed',
    header: t('live.elapsed'),
    width: 96,
    cell: (p) => p.elapsed ?? DASH,
    sortValue: (p) => p.elapsed ?? '',
  },
  {
    id: 'command',
    header: t('live.command'),
    width: 240,
    grow: true,
    maxWidth: 1200,
    className: 'font-mono',
    cell: (p) => p.command,
    sortValue: (p) => p.command,
  },
];

/** Rows the process table shows without scrolling (the engine sends up to 15). */
const PROC_ROWS = 8;

function ProcessesCard({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const top = useMonitor((s) => monitorOf(s, sessionId).last?.top);
  const withCpu = !!top?.some((p) => p.cpu !== null);
  const columns = useMemo(
    () => procColumns(sessionId, tabId, withCpu),
    [sessionId, tabId, withCpu],
  );
  return (
    <ChartCard
      title={t('live.topProcesses')}
      className="xl:col-span-2"
      bodyClassName="min-h-0"
      actions={
        // ── s7a: links ── the process causing the load (ТЗ §32)
        tabId && (
          <>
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
          </>
        )
        // ── end s7a ──
      }
    >
      <div
        className="flex min-h-0 flex-col"
        style={{
          height: `calc(var(--h-table-header) + ${PROC_ROWS} * var(--table-row-height) + var(--s-1))`,
        }}
      >
        <DataTable
          label={t('live.topProcesses')}
          tableId="overview.top"
          rows={top ?? []}
          columns={columns}
          getRowId={(p) => String(p.pid)}
          loading={!top}
          empty={<EmptyState fill={false} title={t('ui3.monitoring.procs.empty')} />}
          className="min-h-0 flex-1 [--dt-bg:var(--card)]"
        />
      </div>
    </ChartCard>
  );
}

function InventoryCard({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const inv = useMonitor((s) => monitorOf(s, sessionId).inventory);
  const err = useMonitor((s) => monitorOf(s, sessionId).inventoryError);
  return (
    <ChartCard title={t('live.inventory')} bodyClassName="min-h-0">
      {!inv ? (
        err ? (
          <p role="status" className="text-body text-warning">
            {err}
          </p>
        ) : (
          <LoadingState />
        )
      ) : (
        <dl className="flex flex-col gap-3 text-body">
          <div className="flex flex-col gap-0.5">
            <dt className="text-caption text-muted-foreground">{t('live.users')}</dt>
            <dd className="flex flex-col gap-0.5">
              {inv.users.length === 0 ? (
                <span className="text-muted-foreground">{t('live.noUsers')}</span>
              ) : (
                inv.users.map((u) => (
                  <span key={`${u.name}:${u.tty}`} className="truncate" title={u.since}>
                    <span className="font-medium">{u.name}</span>{' '}
                    <span className="text-caption text-muted-foreground">
                      {u.tty} · {u.since}
                    </span>
                  </span>
                ))
              )}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-caption text-muted-foreground">{t('live.services')}</dt>
            <dd className="flex flex-col gap-0.5">
              {inv.services === null ? (
                <span className="text-muted-foreground">{t('live.noSystemd')}</span>
              ) : (
                <>
                  <StatusIndicator
                    status={inv.services.failed > 0 ? 'error' : 'ok'}
                    label={t('live.servicesCount', {
                      running: inv.services.running,
                      total: inv.services.total,
                    })}
                  />
                  {inv.services.failed > 0 && (
                    <div className="flex flex-col gap-0.5 pl-4 text-caption">
                      <span className="text-destructive">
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
          <div className="flex flex-col gap-0.5">
            <dt className="text-caption text-muted-foreground">{t('live.containers')}</dt>
            <dd className="flex flex-wrap items-center gap-x-2">
              {inv.containers === null ? (
                <span className="text-muted-foreground">{t('live.noDocker')}</span>
              ) : (
                // ── s7a: links ──
                <>
                  <span>
                    {t('live.containersCount', {
                      running: inv.containers.running,
                      total: inv.containers.total,
                    })}
                  </span>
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
    </ChartCard>
  );
}
