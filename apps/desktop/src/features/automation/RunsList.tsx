import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { History } from 'lucide-react';
import type { AutoRun } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { runStatusLabel } from './labels';
import { runCounts, runDuration } from './model';
import {
  RunResult,
  RunStatus,
  formatMs,
  formatShortTime,
  formatTime,
  warningsLabel,
  warningsOf,
} from './runParts';

const serverNames = (r: AutoRun) => r.targets.map((x) => x.target.profileName).join(', ');
const runId = (r: AutoRun) => r.id;
const NEWEST_FIRST = { column: 'started', direction: 'desc' } as const;

/** A finished run's length; a running one has none yet (its progress view ticks). */
const finishedMs = (r: AutoRun) => (r.finishedAt === null ? null : runDuration(r, r.finishedAt));

/**
 * When the table is narrower than its columns, these step aside — in this order — instead
 * of a sideways scroll: «Серверы», «Итог», «Длительность», and at the very narrowest
 * «Запущен» (its time stays in the run's title). The run and its state always stay.
 */
const GIVE_WAY = ['servers', 'result', 'duration', 'started'] as const;
/** Room for the body's vertical scrollbar. */
const SCROLLBAR = 12;

/** The columns that fit `width` (all of them until it is measured). */
export function fittingColumns<T extends { id: string; width: number }>(
  all: readonly T[],
  width: number,
): T[] {
  if (width <= 0) return [...all];
  let shown = [...all];
  const sum = () => shown.reduce((n, c) => n + c.width, 0) + SCROLLBAR;
  for (const id of GIVE_WAY) {
    if (sum() <= width) break;
    shown = shown.filter((c) => c.id !== id);
  }
  return shown;
}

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
      cellTitle: (r) => `${r.runbookName} · ${formatTime(r.startedAt)}`,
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
      cell: (r) => <RunResult run={r} />,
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
  error = null,
  onRetry,
  onClearFilter,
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
  /**
   * The history failed to load (the technical text): with no rows the body says so with
   * «Повторить» (never «no runs»); with rows a strip over them.
   */
  error?: string | null;
  /** «Повторить» of the error (reload the history). */
  onRetry?: () => void;
  /** «Сбросить фильтр» when `filterText` hides every run. */
  onClearFilter?: () => void;
  /** The empty body (default: «no runs»). */
  empty?: ReactNode;
}) {
  const all = useMemo(() => runColumns(), []);
  const [attach, width] = useWidth();
  const columns = useMemo(() => fittingColumns(all, width), [all, width]);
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
        onClearFilter={onClearFilter}
        loading={loading}
        error={error ? t('auto5.common.runsLoadFailed') : null}
        errorDetails={error ?? undefined}
        onRetry={onRetry}
        empty={empty ?? <EmptyState icon={<History />} title={t('auto.noRuns')} />}
        className="min-h-0 flex-1"
      />
    </div>
  );
}
