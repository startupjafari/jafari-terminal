import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { History } from 'lucide-react';
import type { AutoRun, AutoRunStatus } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { type Status } from '../../shared/ui/status-indicator';
import { runStatusLabel } from './labels';
import { runCounts, runDuration } from './model';
import {
  RUN_MARK,
  RunStatus,
  formatMs,
  formatShortTime,
  formatTime,
  warningsLabel,
} from './runParts';
import { expectedFacts, runWarnings } from './runsDiagnostics';
import { useAutomation } from './store';

/** A run's state as a status mark: shape + colour + its words. */
export const RUN_STATUS: Record<AutoRunStatus, Status> = RUN_MARK;

const serverNames = (r: AutoRun) => r.targets.map((x) => x.target.profileName).join(', ');
const runId = (r: AutoRun) => r.id;
const NEWEST_FIRST = { column: 'started', direction: 'desc' } as const;

/** A finished run's length; a running one has none yet (its progress view ticks). */
const finishedMs = (r: AutoRun) => (r.finishedAt === null ? null : runDuration(r, r.finishedAt));

/**
 * Steps that ran fine but found problems, per run record (a record never changes once
 * stored; a live run comes as a new object with every event). The runbook's «expect»
 * checks are read as they are now.
 */
const warnCache = new WeakMap<AutoRun, number>();
function warningsOf(r: AutoRun): number {
  let n = warnCache.get(r);
  if (n === undefined) {
    const rb = useAutomation.getState().runbooks.find((x) => x.id === r.runbookId);
    n = runWarnings(r, expectedFacts(rb));
    warnCache.set(r, n);
  }
  return n;
}

/**
 * Below these widths of the table (the sums of the column widths) the optional columns
 * step aside instead of a sideways scroll: «Серверы» first, then «Итог».
 */
const HIDE_SERVERS_BELOW = 720;
const HIDE_RESULT_BELOW = 608;

function runColumns(): DataTableColumn<AutoRun>[] {
  return [
    {
      id: 'runbook',
      header: t('ui3.modules.auto.col.runbook'),
      width: 140,
      grow: true,
      maxWidth: 360,
      pinned: true,
      sortValue: (r) => r.runbookName,
      cell: (r) => <span className="truncate font-medium">{r.runbookName}</span>,
    },
    {
      id: 'status',
      header: t('ui3.modules.auto.col.status'),
      width: 148,
      sortValue: (r) => r.status,
      filterValue: (r) => {
        const w = warningsOf(r);
        return w > 0 ? `${runStatusLabel(r.status)} ${warningsLabel(w)}` : runStatusLabel(r.status);
      },
      cell: (r) => <RunStatus status={r.status} warnings={warningsOf(r)} compact />,
    },
    {
      id: 'servers',
      header: t('ui3.modules.auto.col.servers'),
      width: 112,
      grow: 0.5,
      maxWidth: 280,
      optional: true,
      sortValue: serverNames,
      cellTitle: serverNames,
      cell: (r) => (
        <span className="truncate">
          {r.targets.length > 1 && (
            <span className="text-muted-foreground tabular-nums">{r.targets.length} · </span>
          )}
          {serverNames(r)}
        </span>
      ),
    },
    {
      id: 'started',
      header: t('ui3.modules.auto.col.started'),
      width: 116,
      descFirst: true,
      className: 'tabular-nums text-muted-foreground',
      sortValue: (r) => r.startedAt,
      filterValue: () => null,
      cellTitle: (r) => formatTime(r.startedAt),
      cell: (r) => formatShortTime(r.startedAt),
    },
    {
      id: 'duration',
      header: t('ui3.modules.auto.col.duration'),
      width: 120,
      align: 'end',
      optional: true,
      descFirst: true,
      sortValue: finishedMs,
      filterValue: () => null,
      cell: (r) => {
        const ms = finishedMs(r);
        return ms === null ? <span className="text-subtle-foreground">—</span> : formatMs(ms);
      },
    },
    {
      id: 'result',
      header: t('auto5.runs.col.result'),
      width: 84,
      align: 'end',
      optional: true,
      sortValue: (r) => runCounts(r).failed,
      filterValue: () => null,
      cellTitle: (r) => {
        const c = runCounts(r);
        return t('auto.counts', { ok: c.ok, failed: c.failed, total: c.total });
      },
      cell: (r) => {
        const c = runCounts(r);
        return (
          <span>
            <span className="text-success">{c.ok}</span>
            {' / '}
            <span className={c.failed > 0 ? 'text-destructive' : undefined}>{c.failed}</span>
            <span className="text-muted-foreground"> / {c.total}</span>
          </span>
        );
      },
    },
  ];
}

/** The width of an element, 0 until measured (and in tests without ResizeObserver). */
function useWidth(): [(node: HTMLDivElement | null) => void, number] {
  const [width, setWidth] = useState(0);
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (!node || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e?.contentRect.width ?? 0)));
    ro.observe(node);
    return () => ro.disconnect();
  }, []);
  return [attach, width];
}

/**
 * Runs, newest first (ТЗ §32: task, state, start, duration, result): a table — sort,
 * quick filter (`filterText`), resizable columns, the view remembered per `tableId`.
 * Picking a row shows that run.
 */
export function RunsList({
  runs,
  selected,
  onSelect,
  filterText,
  tableId = 'automation.runs',
  className,
  loading = false,
  empty,
}: {
  runs: readonly AutoRun[];
  selected: string | null;
  /** The picked run, or `null` when the selection is cleared (Ctrl+click). */
  onSelect: (id: string | null) => void;
  filterText?: string;
  tableId?: string;
  className?: string;
  /** The first load: skeleton rows under the real header. */
  loading?: boolean;
  /** The empty body (default: «no runs»); e.g. «nothing by filter» with a reset. */
  empty?: ReactNode;
}) {
  const all = useMemo(() => runColumns(), []);
  const [attach, width] = useWidth();
  const hideServers = width > 0 && width < HIDE_SERVERS_BELOW;
  const hideResult = width > 0 && width < HIDE_RESULT_BELOW;
  const columns = useMemo(
    () =>
      all.filter((c) => !(hideServers && c.id === 'servers') && !(hideResult && c.id === 'result')),
    [all, hideServers, hideResult],
  );
  const ids = useMemo(() => (selected ? [selected] : []), [selected]);
  return (
    <div ref={attach} className={cn('flex min-h-0 min-w-0 flex-col', className ?? 'flex-1')}>
      <DataTable
        label={t('auto.history')}
        tableId={tableId}
        rows={runs}
        columns={columns}
        getRowId={runId}
        defaultSort={NEWEST_FIRST}
        selected={ids}
        focused={selected}
        onSelectionChange={(next, focus) =>
          onSelect(next.length === 0 ? null : focus && next.includes(focus) ? focus : next[0]!)
        }
        typeahead={(r) => r.runbookName}
        filterText={filterText}
        loading={loading}
        empty={empty ?? <EmptyState icon={<History />} title={t('auto.noRuns')} />}
        className="min-h-0 flex-1"
      />
    </div>
  );
}
