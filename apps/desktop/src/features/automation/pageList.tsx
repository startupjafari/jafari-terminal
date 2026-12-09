import { useMemo } from 'react';
import { Plus, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { Skeleton } from '../../shared/ui/skeleton';
import { runStatusLabel } from './labels';
import { RunStatus, formatTime, warningsLabel, warningsOf } from './runParts';

const runbookId = (rb: AutoRunbook) => rb.id;
const BY_NAME = { column: 'name', direction: 'asc' } as const;

/**
 * The least width of the list beside the details (px): the compact columns' bases
 * (120 + 56 + 144 = 320) plus the 12 px vertical scrollbar — no sideways scroll. The last
 * run is 144 like the state of the history: «с ошибками ◆ 2» fits.
 */
export const LIST_MIN = 332;

type LastRuns = ReadonlyMap<string, AutoRun>;

/** «успешно» or «успешно · 1 предупреждение»: the words of the last-run cell. */
const runStateText = (r: AutoRun) => {
  const w = warningsOf(r);
  return w > 0 ? `${runStatusLabel(r.status)} · ${warningsLabel(w)}` : runStatusLabel(r.status);
};

/** The name: the one growing column, pinned, its description as the tooltip. */
const nameColumn = (width: number, maxWidth: number): DataTableColumn<AutoRunbook> => ({
  id: 'name',
  header: t('ui3.modules.auto.col.runbook'),
  width,
  grow: true,
  maxWidth,
  pinned: true,
  sortValue: (rb) => rb.name,
  filterValue: (rb) => `${rb.name} ${rb.description}`,
  cellTitle: (rb) => rb.description || rb.name,
  cell: (rb) => <span className="truncate font-medium">{rb.name}</span>,
});

const stepsColumn = (): DataTableColumn<AutoRunbook> => ({
  id: 'steps',
  header: t('ui3.modules.auto.col.steps'),
  width: 56,
  align: 'end',
  sortValue: (rb) => rb.steps.length,
  filterValue: () => null,
  // The parameters have no column: the tooltip counts them.
  cellTitle: (rb) =>
    rb.params.length > 0
      ? `${t('auto.stepsN', { n: rb.steps.length })} · ${t('auto.paramsN', { n: rb.params.length })}`
      : t('auto.stepsN', { n: rb.steps.length }),
  cell: (rb) => rb.steps.length,
});

/** While the history loads, a run-less cell holds the answer's place (not «—»). */
const pendingCell = (loading: boolean) =>
  loading ? (
    <Skeleton aria-hidden className="h-3 w-2/3" />
  ) : (
    <span className="text-subtle-foreground">—</span>
  );

const lastColumn = (
  last: LastRuns,
  withTime: boolean,
  loading: boolean,
): DataTableColumn<AutoRunbook> => ({
  id: 'last',
  header: t('auto.lastRun'),
  width: 144,
  optional: true,
  descFirst: true,
  sortValue: (rb) => last.get(rb.id)?.startedAt ?? null,
  filterValue: (rb) => {
    const r = last.get(rb.id);
    return r ? runStateText(r) : null;
  },
  cellTitle: (rb) => {
    const r = last.get(rb.id);
    if (!r) return t('ui3.modules.auto.neverRun');
    // The time has its own column when the list is wide.
    return withTime ? runStateText(r) : `${runStateText(r)} · ${formatTime(r.startedAt)}`;
  },
  cell: (rb) => {
    const r = last.get(rb.id);
    if (!r) return pendingCell(loading);
    return <RunStatus status={r.status} warnings={warningsOf(r)} compact />;
  },
});

/**
 * Beside the details (or the editor): name, steps, last run — bases that fit `LIST_MIN`,
 * the name takes the rest of a wider list.
 */
function compactColumns(last: LastRuns, loading: boolean): DataTableColumn<AutoRunbook>[] {
  return [nameColumn(120, 640), stepsColumn(), lastColumn(last, false, loading)];
}

/**
 * Alone (nothing selected) the list has the whole page: the description and the time of
 * the last run fill the width instead of an empty band at the right. Bases 588 px — no
 * sideways scroll down to the narrowest window (900 px less the sidebar).
 */
function wideColumns(last: LastRuns, loading: boolean): DataTableColumn<AutoRunbook>[] {
  return [
    nameColumn(140, 400),
    {
      id: 'description',
      header: t('auto.description'),
      width: 96,
      grow: 3,
      maxWidth: 1200,
      optional: true,
      sortValue: (rb) => rb.description,
      cell: (rb) =>
        rb.description ? (
          <span className="truncate text-muted-foreground">{rb.description}</span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    stepsColumn(),
    lastColumn(last, true, loading),
    {
      id: 'lastAt',
      header: t('auto5.page.col.lastAt'),
      width: 152,
      optional: true,
      descFirst: true,
      className: 'tabular-nums text-muted-foreground',
      sortValue: (rb) => last.get(rb.id)?.startedAt ?? null,
      filterValue: () => null,
      cell: (rb) => {
        const r = last.get(rb.id);
        return r ? formatTime(r.startedAt) : pendingCell(loading);
      },
    },
  ];
}

/**
 * The runbooks (ТЗ §32: task, size, last run and its result) as a table: sort, quick
 * filter, keyboard; Enter or a double click runs the runbook (the run dialog still
 * previews and confirms every server). `compact` — beside the details: three columns
 * that fit the narrow list without a sideways scroll.
 */
export function RunbooksTable({
  runbooks,
  runs,
  loading,
  runsLoading = false,
  compact,
  selected,
  filterText,
  onResetFilter,
  onSelect,
  onRun,
  onNew,
}: {
  runbooks: readonly AutoRunbook[];
  /** Newest first. */
  runs: readonly AutoRun[];
  /** The first load: skeleton rows under the real header. */
  loading: boolean;
  /** The history is still loading: the last-run cells hold their place. */
  runsLoading?: boolean;
  compact: boolean;
  selected: string | null;
  filterText: string;
  onResetFilter: () => void;
  /** The picked runbook, or `null` when the selection is cleared (Esc, Ctrl+click). */
  onSelect: (id: string | null) => void;
  onRun: (rb: AutoRunbook) => void;
  onNew: () => void;
}) {
  // Runs are newest first: the first one met is the last run.
  const lastRun = useMemo(() => {
    const m = new Map<string, AutoRun>();
    for (const r of runs) if (!m.has(r.runbookId)) m.set(r.runbookId, r);
    return m;
  }, [runs]);
  const columns = useMemo(
    () => (compact ? compactColumns(lastRun, runsLoading) : wideColumns(lastRun, runsLoading)),
    [compact, lastRun, runsLoading],
  );
  const ids = useMemo(() => (selected ? [selected] : []), [selected]);
  return (
    <DataTable
      label={t('auto.tab.runbooks')}
      // v5: own view key — widths remembered for the old 360 px list made it scroll sideways.
      tableId="automation.runbookList"
      rows={runbooks}
      columns={columns}
      getRowId={runbookId}
      defaultSort={BY_NAME}
      selected={ids}
      focused={selected}
      onSelectionChange={(next, focus) =>
        onSelect(next.length === 0 ? null : focus && next.includes(focus) ? focus : next[0]!)
      }
      onActivate={(picked) => {
        if (picked[0]) onRun(picked[0]);
      }}
      typeahead={(rb) => rb.name}
      filterText={filterText}
      onClearFilter={onResetFilter}
      loading={loading}
      empty={
        <EmptyState
          icon={<Workflow />}
          title={t('auto.noRunbooks')}
          description={t('auto.emptyText')}
          action={
            <Button icon={<Plus className="size-(--icon)" />} onClick={onNew}>
              {t('auto.new')}
            </Button>
          }
        />
      }
      className="min-h-0 flex-1"
    />
  );
}
