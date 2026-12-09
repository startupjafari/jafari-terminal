import { useMemo, type ReactNode } from 'react';
import { History } from 'lucide-react';
import type { AutoRun, AutoRunStatus } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { runStatusLabel } from './labels';
import { runCounts, runDuration } from './model';
import { formatMs, formatTime } from './runParts';

/** A run's state as a status mark: shape + colour + its words. */
export const RUN_STATUS: Record<AutoRunStatus, Status> = {
  running: 'connecting',
  succeeded: 'ok',
  failed: 'error',
  cancelled: 'stopped',
};

const serverNames = (r: AutoRun) => r.targets.map((x) => x.target.profileName).join(', ');
const runId = (r: AutoRun) => r.id;
const NEWEST_FIRST = { column: 'started', direction: 'desc' } as const;

/** A finished run's length; a running one has none yet (its progress view ticks). */
const finishedMs = (r: AutoRun) => (r.finishedAt === null ? null : runDuration(r, r.finishedAt));

function runColumns(): DataTableColumn<AutoRun>[] {
  return [
    {
      id: 'runbook',
      header: t('ui3.modules.auto.col.runbook'),
      width: 180,
      grow: true,
      maxWidth: 360,
      pinned: true,
      sortValue: (r) => r.runbookName,
      cell: (r) => <span className="truncate font-medium">{r.runbookName}</span>,
    },
    {
      id: 'status',
      header: t('ui3.modules.auto.col.status'),
      width: 132,
      sortValue: (r) => r.status,
      filterValue: (r) => runStatusLabel(r.status),
      cell: (r) => (
        <StatusIndicator status={RUN_STATUS[r.status]} label={runStatusLabel(r.status)} />
      ),
    },
    {
      id: 'servers',
      header: t('ui3.modules.auto.col.servers'),
      width: 180,
      grow: 0.5,
      maxWidth: 360,
      optional: true,
      sortValue: serverNames,
      cell: (r) => (
        <span className="truncate">
          <span className="text-muted-foreground tabular-nums">{r.targets.length} · </span>
          {serverNames(r)}
        </span>
      ),
    },
    {
      id: 'started',
      header: t('ui3.modules.auto.col.started'),
      width: 160,
      descFirst: true,
      className: 'tabular-nums text-muted-foreground',
      sortValue: (r) => r.startedAt,
      filterValue: () => null,
      cell: (r) => formatTime(r.startedAt),
    },
    {
      id: 'duration',
      header: t('ui3.modules.auto.col.duration'),
      width: 88,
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
      header: t('ui3.modules.auto.col.result'),
      width: 96,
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
  const columns = useMemo(() => runColumns(), []);
  const ids = useMemo(() => (selected ? [selected] : []), [selected]);
  return (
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
      className={className ?? 'min-h-0 flex-1'}
    />
  );
}
