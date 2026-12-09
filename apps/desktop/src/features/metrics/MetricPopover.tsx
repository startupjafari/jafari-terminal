import { useEffect, useState } from 'react';

import { cn } from '../../shared/lib/utils';
import { Skeleton } from '../../shared/ui/skeleton';
import { CHIP_NAMES, chartSpec, chipView, type ChipId } from './chips';
import { ago, DASH, duration, freshness } from './format';
import type { HostInfo, Sample } from './parse';
import { HISTORY_MS, latest, useMetrics, type HostMetrics } from './store';
import { useNow } from './summary';
import { readout, TimeChart } from './TimeChart';
import { useThresholds } from './useThresholds';

/** What the process table is: the reference command it mirrors. */
export const TOP_COMMAND = 'ps aux --sort=-%cpu | head -6';

/**
 * What opens above a chip on click: the metric over the last 15 minutes and
 * the five busiest processes (loaded once per opening). Lives inside the
 * chip's PopoverContent, so it mounts when the popover opens.
 */
export function MetricPanel({ id, sessionId }: { id: ChipId; sessionId: string }) {
  const m = useMetrics((s) => s.bySession[sessionId]) as HostMetrics | undefined;
  const samples = m?.samples ?? [];
  const info = m?.info ?? null;
  const now = m?.failed ? null : latest(m);
  // The status bar's popover: its colours and dashed lines follow the user's thresholds.
  const th = useThresholds();
  const view = chipView(id, now, info, m?.raw?.disk?.mount, th);
  const spec = chartSpec(id, samples, info, th);
  // How old the newest numbers are: the right end of the chart is that sample.
  const clock = useNow();
  const fresh = freshness(now?.at, clock);
  // The sample under the pointer, by time: indices shift as old samples drop off.
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const hover = hoverAt === null ? -1 : samples.findIndex((s) => s.at === hoverAt);
  const hovered = hover >= 0 ? samples[hover] : undefined;

  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex h-(--h-xs) items-center justify-between gap-2">
        <span className="font-medium text-foreground">{CHIP_NAMES[id]}</span>
        <span className="truncate text-right text-muted-foreground tabular-nums">
          {hovered && spec ? readout(spec, hover, hovered.at) : view.tip}
        </span>
      </div>
      {spec ? (
        <TimeChart
          spec={spec}
          times={samples.map((x) => x.at)}
          windowMs={HISTORY_MS}
          fresh={fresh}
          hover={hover >= 0 ? hover : null}
          onHover={(i) => setHoverAt(i === null ? null : (samples[i]?.at ?? null))}
        />
      ) : (
        <HostFacts sample={now} info={info} age={now ? ago(now.at, clock) : DASH} />
      )}
      <div role="separator" className="h-px shrink-0 bg-border" />
      <TopProcesses sessionId={sessionId} metrics={m} />
    </div>
  );
}

/** Uptime has no chart worth drawing (it only climbs): when the host booted and what it is. */
function HostFacts({
  sample,
  info,
  age,
}: {
  sample: Sample | null;
  info: HostInfo | null;
  /** «12 с назад»: when these numbers were measured. */
  age: string;
}) {
  const up = sample?.uptime ?? null;
  const booted =
    sample && up !== null
      ? new Date(sample.at - up * 1000).toLocaleString('ru-RU', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : DASH;
  const rows: [string, string][] = [
    ['Аптайм', duration(up)],
    ['Загружен', booted],
    ['Хост', info?.hostname ?? DASH],
    ['ОС', info?.os ?? DASH],
    ['Ядро', info?.kernel ?? DASH],
    ['CPU', info?.cpus ? String(info.cpus) : DASH],
    ['Замер', age],
  ];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="truncate text-foreground" title={v}>
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function TopProcesses({
  sessionId,
  metrics,
}: {
  sessionId: string;
  metrics: HostMetrics | undefined;
}) {
  const [pending, setPending] = useState(true);
  useEffect(() => {
    let alive = true;
    void useMetrics
      .getState()
      .loadTop(sessionId)
      .finally(() => {
        if (alive) setPending(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);
  const rows = metrics?.top?.rows ?? null;
  const cell = 'h-(--h-xs) px-1';

  return (
    <section aria-label="Топ-5 процессов" className="flex flex-col gap-1">
      <div className="flex h-(--h-xs) items-center justify-between gap-2">
        <span className="font-medium text-foreground">Топ-5 процессов</span>
        <code className="truncate font-mono text-muted-foreground" title={TOP_COMMAND}>
          {TOP_COMMAND}
        </code>
      </div>
      <table
        className="w-full table-fixed tabular-nums"
        aria-busy={(pending && !rows) || undefined}
      >
        <colgroup>
          <col className="w-14" />
          <col className="w-20" />
          <col className="w-12" />
          <col className="w-12" />
          <col />
        </colgroup>
        <thead className="text-muted-foreground">
          <tr>
            <th scope="col" className={cn(cell, 'text-right font-normal')}>
              PID
            </th>
            <th scope="col" className={cn(cell, 'text-left font-normal')}>
              USER
            </th>
            <th scope="col" className={cn(cell, 'text-right font-normal')}>
              %CPU
            </th>
            <th scope="col" className={cn(cell, 'text-right font-normal')}>
              %MEM
            </th>
            <th scope="col" className={cn(cell, 'text-left font-normal')}>
              COMMAND
            </th>
          </tr>
        </thead>
        <tbody className="text-foreground">
          {rows && rows.length > 0 ? (
            rows.map((p) => (
              <tr key={p.pid}>
                <td className={cn(cell, 'text-right')}>{p.pid}</td>
                <td className={cn(cell, 'truncate text-left')} title={p.user}>
                  {p.user}
                </td>
                <td className={cn(cell, 'text-right')}>{p.cpu.toFixed(1)}</td>
                <td className={cn(cell, 'text-right')}>{p.mem.toFixed(1)}</td>
                <td className={cn(cell, 'truncate text-left font-mono')} title={p.command}>
                  {p.command}
                </td>
              </tr>
            ))
          ) : pending && !rows ? (
            // The first read: five rows of the same cells as skeletons (nothing jumps).
            Array.from({ length: 5 }, (_, i) => (
              <tr key={i} aria-hidden>
                {Array.from({ length: 5 }, (_, j) => (
                  <td key={j} className={cell}>
                    <Skeleton className={cn('h-3', j === 4 ? 'w-3/4' : 'w-full')} />
                  </td>
                ))}
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={5} className={cn(cell, 'text-center text-muted-foreground')}>
                {DASH}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
