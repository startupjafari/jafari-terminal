import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Copy, History, ListChecks, Pencil, Play, Plus, Trash2, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook, AutoRunbookInput } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { SearchInput } from '../../shared/ui/search-input';
import { SegmentedTabs } from '../../shared/ui/segmented-tabs';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../shared/ui/toolbar';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { commandLabel, fieldLabel, runStatusLabel } from './labels';
import {
  connectedServers,
  emptyInput,
  formatValue,
  rerunTargets,
  toInput,
  typedFromArgs,
} from './model';
import { RunDialog } from './RunDialog';
import { RunbookEditor } from './RunbookEditor';
import { RunProgress } from './RunProgress';
import { RUN_STATUS, RunsList } from './RunsList';
import { sortedRuns, useAutomationRuns } from './runs';
import { useAutomation } from './store';
import { formatTime } from './runParts';
import { DetailsSplit } from '../../shared/ui/details-split';

type Tab = 'runbooks' | 'runs';

interface RunRequest {
  runbook: AutoRunbook;
  preselect?: string[];
  args?: Record<string, string>;
}

/**
 * «Автоматизация» (ТЗ §30 «Этап 7», ADR-0032): runbooks — named sequences
 * of server actions and checks — and their runs on one or several servers.
 * An app-level page because a runbook spans servers; every server's
 * workspace also has a section that runs them on that server.
 */
export default function AutomationView() {
  const { catalog, runbooks, loaded, error, load, save, remove } = useAutomation();
  const runsById = useAutomationRuns((s) => s.byId);
  const runs = useMemo(() => sortedRuns(runsById), [runsById]);
  const [tab, setTab] = useState<Tab>('runbooks');
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; input: AutoRunbookInput } | null>(
    null,
  );
  const [running, setRunning] = useState<RunRequest | null>(null);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [runbookFilter, setRunbookFilter] = useState('');
  const [runFilter, setRunFilter] = useState('');
  const sessions = useSessions((s) => s.sessions);
  const profiles = useProfiles((s) => s.profiles);

  useEffect(() => {
    void load();
    useAutomationRuns
      .getState()
      .load()
      .catch((e: unknown) => toast.error(describeError(e)));
  }, [load]);

  const current = runbooks.find((r) => r.id === selected) ?? null;
  const shownRun = runs.find((r) => r.id === selectedRun) ?? null;

  const rerun = (run: AutoRun) => {
    const rb = runbooks.find((r) => r.id === run.runbookId);
    if (!rb) {
      toast.error(t('auto.runbookGone'));
      return;
    }
    const { sessionIds, missing } = rerunTargets(run, connectedServers(sessions, profiles));
    if (missing.length) {
      toast.info(t('auto.notConnected', { names: missing.map((m) => m.profileName).join(', ') }));
    }
    setRunning({ runbook: rb, preselect: sessionIds, args: typedFromArgs(run.params) });
  };

  const del = async (rb: AutoRunbook) => {
    const ok = await confirmDestructive({
      title: t('auto.deleteTitle', { name: rb.name }),
      message: t('auto.deleteText'),
      action: t('auto.delete'),
    });
    if (!ok) return;
    try {
      await remove(rb.id);
      setSelected(null);
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  const clearHistory = async () => {
    const ok = await confirmDestructive({
      title: t('auto.clearTitle'),
      message: t('auto.clearText'),
      action: t('auto.clear'),
    });
    if (!ok) return;
    try {
      await useAutomationRuns.getState().clear();
      setSelectedRun(null);
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  const runningCount = runs.filter((r) => r.status === 'running').length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={t('auto.title')}
        subtitle={t('auto.subtitle')}
        tabs={
          <SegmentedTabs<Tab>
            aria-label={t('auto.title')}
            value={tab}
            onChange={setTab}
            items={[
              { value: 'runbooks', label: t('auto.tab.runbooks'), icon: ListChecks },
              { value: 'runs', label: t('auto.tab.runs'), icon: History, count: runningCount },
            ]}
          />
        }
        actions={
          tab === 'runbooks' ? (
            <Button
              variant="primary"
              icon={<Plus className="size-(--icon)" />}
              disabled={!loaded || !!editing}
              onClick={() => setEditing({ id: null, input: emptyInput() })}
            >
              {t('auto.new')}
            </Button>
          ) : (
            <Button
              variant="danger"
              icon={<Trash2 className="size-(--icon)" />}
              disabled={runs.length === 0}
              onClick={() => void clearHistory()}
            >
              {t('auto.clear')}
            </Button>
          )
        }
      />
      {error ? (
        <PanelLayout>
          <Panel className="flex-1">
            <ErrorState
              title={t('auto.loadFailed')}
              message={describeError(error)}
              onRetry={() => void load()}
              retryLabel={t('auto.retry')}
            />
          </Panel>
        </PanelLayout>
      ) : tab === 'runbooks' ? (
        <PanelLayout>
          <DetailsSplit
            primary="first"
            direction="horizontal"
            id="automation.runbooks"
            defaultSize={360}
            minSize={240}
            maxSize={640}
            minOtherSize={360}
            label={t('ui3.modules.auto.resizeList')}
            details={
              // The editor, or the selected runbook; nothing selected — no pane.
              editing ? (
                <Panel
                  aria-label={editing.id ? t('auto.edit') : t('auto.new')}
                  className="min-h-0 flex-1"
                >
                  <RunbookEditor
                    key={editing.id ?? 'new'}
                    catalog={catalog}
                    initial={editing.input}
                    onCancel={() => setEditing(null)}
                    onSave={async (input) => {
                      const rb = await save(editing.id, input);
                      setEditing(null);
                      setSelected(rb.id);
                      toast.success(t('auto.saved'));
                    }}
                  />
                </Panel>
              ) : current ? (
                <RunbookDetail
                  rb={current}
                  lastRun={runs.find((r) => r.runbookId === current.id) ?? null}
                  onRun={() => setRunning({ runbook: current })}
                  onEdit={() => setEditing({ id: current.id, input: toInput(current) })}
                  onCopy={() =>
                    setEditing({
                      id: null,
                      input: {
                        ...toInput(current),
                        name: t('auto.copyName', { name: current.name }),
                      },
                    })
                  }
                  onDelete={() => void del(current)}
                  onOpenRun={(id) => {
                    setTab('runs');
                    setSelectedRun(id);
                  }}
                />
              ) : null
            }
          >
            <Panel
              aria-label={t('auto.tab.runbooks')}
              className="min-h-0 flex-1"
              toolbar={
                <Toolbar label={t('ui3.modules.auto.runbooksToolbar')} bordered={false}>
                  <SearchInput
                    value={runbookFilter}
                    onValueChange={setRunbookFilter}
                    aria-label={t('ui3.modules.auto.filterRunbooks')}
                    className="min-w-0 flex-1"
                  />
                </Toolbar>
              }
            >
              <RunbooksTable
                runbooks={runbooks}
                runs={runs}
                loading={!loaded}
                selected={selected}
                filterText={runbookFilter}
                onResetFilter={() => setRunbookFilter('')}
                onSelect={(id) => {
                  setSelected(id);
                  setEditing(null);
                }}
                onRun={(rb) => setRunning({ runbook: rb })}
                onNew={() => setEditing({ id: null, input: emptyInput() })}
              />
            </Panel>
          </DetailsSplit>
        </PanelLayout>
      ) : (
        <PanelLayout>
          <DetailsSplit
            primary="first"
            direction="vertical"
            id="automation.runs"
            defaultSize={240}
            minSize={136}
            minOtherSize={160}
            label={t('ui3.modules.auto.resizeRuns')}
            details={
              shownRun && (
                <Panel
                  aria-label={t('auto.runOf', { name: shownRun.runbookName })}
                  className="min-h-0 flex-1"
                  padded
                  scroll
                >
                  <RunProgress run={shownRun} onRerun={rerun} />
                </Panel>
              )
            }
          >
            <Panel
              aria-label={t('auto.history')}
              className="min-h-0 flex-1"
              toolbar={
                <Toolbar label={t('ui3.modules.auto.runsToolbar')} bordered={false}>
                  <SearchInput
                    value={runFilter}
                    onValueChange={setRunFilter}
                    aria-label={t('ui3.modules.auto.filterRuns')}
                    className="w-64 min-w-32 shrink"
                  />
                </Toolbar>
              }
            >
              <RunsList
                runs={runs}
                loading={!loaded}
                selected={selectedRun}
                onSelect={setSelectedRun}
                filterText={runFilter}
                empty={
                  runFilter && runs.length > 0 ? (
                    <NoMatch icon={<History />} onReset={() => setRunFilter('')} />
                  ) : undefined
                }
              />
            </Panel>
          </DetailsSplit>
        </PanelLayout>
      )}
      {running && (
        <RunDialog
          runbook={running.runbook}
          preselect={running.preselect}
          initialArgs={running.args}
          onClose={() => setRunning(null)}
          onStarted={(run) => {
            setRunning(null);
            setTab('runs');
            setSelectedRun(run.id);
          }}
        />
      )}
    </div>
  );
}

function RunbookDetail({
  rb,
  lastRun,
  onRun,
  onEdit,
  onCopy,
  onDelete,
  onOpenRun,
}: {
  rb: AutoRunbook;
  lastRun: AutoRun | null;
  onRun: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onOpenRun: (id: string) => void;
}) {
  const catalog = useAutomation((s) => s.catalog);
  const actions: ToolbarAction[] = [
    {
      id: 'run',
      label: t('auto.run'),
      icon: <Play className="size-(--icon)" />,
      variant: 'primary',
      pinned: true,
      onSelect: onRun,
    },
    {
      id: 'edit',
      label: t('auto.edit'),
      icon: <Pencil className="size-(--icon)" />,
      onSelect: onEdit,
    },
    {
      id: 'copy',
      label: t('auto.duplicate'),
      icon: <Copy className="size-(--icon)" />,
      onSelect: onCopy,
    },
    {
      id: 'delete',
      label: t('auto.delete'),
      icon: <Trash2 className="size-(--icon)" />,
      iconOnly: true,
      variant: 'danger',
      separatorBefore: true,
      onSelect: onDelete,
    },
  ];
  return (
    <Panel
      aria-label={rb.name}
      className="min-h-0 flex-1"
      toolbar={
        <Toolbar label={t('ui3.modules.auto.runbookToolbar', { name: rb.name })} bordered={false}>
          <h2 className="min-w-0 shrink truncate text-heading" title={rb.name}>
            {rb.name}
          </h2>
          <ToolbarActions align="end" actions={actions} className="min-w-(--h-md)" />
        </Toolbar>
      }
      padded
      scroll
      bodyClassName="gap-4"
    >
      {rb.description && <p className="whitespace-pre-wrap">{rb.description}</p>}
      {lastRun && (
        <button
          type="button"
          className="flex items-center gap-2 self-start text-caption text-muted-foreground hover:underline"
          onClick={() => onOpenRun(lastRun.id)}
        >
          {t('auto.lastRun')}: {formatTime(lastRun.startedAt)}{' '}
          <StatusIndicator
            status={RUN_STATUS[lastRun.status]}
            label={runStatusLabel(lastRun.status)}
          />
        </button>
      )}
      {rb.params.length > 0 && (
        <section aria-label={t('auto.params')}>
          <h3 className="mb-1 text-label">{t('auto.params')}</h3>
          <ul className="flex flex-wrap gap-2">
            {rb.params.map((p) => (
              <li key={p.name}>
                <Badge variant="outline">
                  {p.label || p.name} ({t(`auto.kind.${p.kind}`)})
                  {p.default !== null && p.default !== undefined && ` = ${formatValue(p.default)}`}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label={t('auto.steps')}>
        <h3 className="mb-1 text-label">
          {t('auto.steps')} ·{' '}
          {rb.parallel === 1 ? t('auto.sequential') : t('auto.parallelN', { n: rb.parallel })}
        </h3>
        <ol className="flex flex-col gap-1">
          {rb.steps.map((s, i) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2">
              <span className="w-5 text-caption text-muted-foreground tabular-nums">{i + 1}</span>
              <span className="font-medium">{s.note || commandLabel(s.command, catalog)}</span>
              <span className="text-caption text-muted-foreground">
                {Object.entries(s.fields)
                  .map(([k, b]) =>
                    b
                      ? `${fieldLabel(k)}: ${b.type === 'param' ? `{${b.name}}` : formatValue(b.value)}`
                      : '',
                  )
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              {s.sudo && <Badge variant="secondary">sudo</Badge>}
              {s.when.type !== 'always' && (
                <Badge variant="info">{t(`auto.when.${s.when.type}`)}</Badge>
              )}
              {s.expect && <Badge variant="info">{t('auto.expect')}</Badge>}
              {s.continueOnFailure && (
                <Badge variant="outline">{t('auto.continueOnFailure')}</Badge>
              )}
            </li>
          ))}
        </ol>
      </section>
    </Panel>
  );
}

const runbookId = (rb: AutoRunbook) => rb.id;
const BY_NAME = { column: 'name', direction: 'asc' } as const;

/**
 * The runbooks (ТЗ §32: task, size, last run and its result) as a table: sort, quick
 * filter, keyboard; Enter or a double click runs the runbook (the run dialog still
 * previews and confirms every server).
 */
/** «Nothing matches the filter» (≠ «no data»): the filter reset is the one action. */
function NoMatch({ icon, onReset }: { icon: ReactNode; onReset: () => void }) {
  return (
    <EmptyState
      icon={icon}
      title={t('ui4.admin.noMatch')}
      action={
        <Button variant="secondary" onClick={onReset}>
          {t('ui4.admin.resetFilter')}
        </Button>
      }
    />
  );
}

function RunbooksTable({
  runbooks,
  runs,
  loading,
  selected,
  filterText,
  onResetFilter,
  onSelect,
  onRun,
  onNew,
}: {
  runbooks: readonly AutoRunbook[];
  runs: readonly AutoRun[];
  /** The first load: skeleton rows under the real header. */
  loading: boolean;
  selected: string | null;
  filterText: string;
  onResetFilter: () => void;
  /** The picked runbook, or `null` when the selection is cleared (Ctrl+click). */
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
  const columns = useMemo<DataTableColumn<AutoRunbook>[]>(
    () => [
      {
        id: 'name',
        header: t('ui3.modules.auto.col.runbook'),
        width: 160,
        grow: true,
        maxWidth: 360,
        pinned: true,
        sortValue: (rb) => rb.name,
        filterValue: (rb) => `${rb.name} ${rb.description}`,
        cellTitle: (rb) => rb.description || rb.name,
        cell: (rb) => <span className="truncate font-medium">{rb.name}</span>,
      },
      {
        id: 'steps',
        header: t('ui3.modules.auto.col.steps'),
        width: 64,
        align: 'end',
        sortValue: (rb) => rb.steps.length,
        filterValue: () => null,
        cellTitle: (rb) =>
          rb.params.length > 0
            ? `${t('auto.stepsN', { n: rb.steps.length })} · ${t('auto.paramsN', { n: rb.params.length })}`
            : t('auto.stepsN', { n: rb.steps.length }),
        cell: (rb) => rb.steps.length,
      },
      {
        id: 'last',
        header: t('auto.lastRun'),
        width: 132,
        optional: true,
        descFirst: true,
        sortValue: (rb) => lastRun.get(rb.id)?.startedAt ?? null,
        filterValue: (rb) => {
          const r = lastRun.get(rb.id);
          return r ? runStatusLabel(r.status) : null;
        },
        cellTitle: (rb) => {
          const r = lastRun.get(rb.id);
          return r
            ? `${runStatusLabel(r.status)} · ${formatTime(r.startedAt)}`
            : t('ui3.modules.auto.neverRun');
        },
        cell: (rb) => {
          const r = lastRun.get(rb.id);
          if (!r) return <span className="text-subtle-foreground">—</span>;
          return <StatusIndicator status={RUN_STATUS[r.status]} label={runStatusLabel(r.status)} />;
        },
      },
    ],
    [lastRun],
  );
  const ids = useMemo(() => (selected ? [selected] : []), [selected]);
  return (
    <DataTable
      label={t('auto.tab.runbooks')}
      tableId="automation.runbooks"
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
      loading={loading}
      empty={
        runbooks.length === 0 ? (
          <EmptyState
            icon={<Workflow />}
            title={t('auto.noRunbooks')}
            action={
              <Button icon={<Plus className="size-(--icon)" />} onClick={onNew}>
                {t('auto.new')}
              </Button>
            }
          />
        ) : (
          <NoMatch icon={<Workflow />} onReset={onResetFilter} />
        )
      }
      className="min-h-0 flex-1"
    />
  );
}
