import { useEffect, useMemo, useState } from 'react';
import { History, ListChecks, Plus, Trash2 } from 'lucide-react';
import type { AutoRun, AutoRunbook, AutoRunbookInput } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { PageHeader } from '../../components/PageHeader';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { DetailsSplit } from '../../shared/ui/details-split';
import { ErrorState } from '../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { SearchInput } from '../../shared/ui/search-input';
import { SegmentedTabs } from '../../shared/ui/segmented-tabs';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { connectedServers, emptyInput, rerunTargets, toInput, typedFromArgs } from './model';
import { RunbookDetails } from './pageDetails';
import { LIST_MIN, RunbooksTable } from './pageList';
import { RunsTab } from './pageRuns';
import { RunDialog } from './RunDialog';
import { RunbookEditor } from './RunbookEditor';
import { sortedRuns, useAutomationRuns } from './runs';
import { useRunsHistory } from './runsHistory';
import { useAutomation } from './store';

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
 *
 * Layout v5: «Сценарии» — the list on the whole width while nothing is selected
 * (wide columns), beside a picked runbook a narrow list (three columns, no sideways
 * scroll) and its details (`pageDetails`) or the editor; «Запуски» — the history
 * alone, a picked run beside it as an equal half (`pageRuns`, as in the server section).
 */
export default function AutomationView() {
  const { catalog, runbooks, loaded, error, load, save, remove } = useAutomation();
  const runsById = useAutomationRuns((s) => s.byId);
  const runs = useMemo(() => sortedRuns(runsById), [runsById]);
  // A failed history load stays in place: the runs table and the runbook's runs say it.
  const history = useRunsHistory();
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
  }, [load]);

  const current = runbooks.find((r) => r.id === selected) ?? null;
  const currentRuns = useMemo(
    () => (current ? runs.filter((r) => r.runbookId === current.id) : []),
    [current, runs],
  );
  // The list beside the details or the editor: its narrow column set.
  const compact = editing !== null || current !== null;
  const openRun = (id: string) => {
    setTab('runs');
    setSelectedRun(id);
  };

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
            defaultSize={400}
            minSize={LIST_MIN}
            maxSize={640}
            minOtherSize={360}
            label={t('ui3.modules.auto.resizeList')}
            details={
              // The editor, or the selected runbook; nothing selected — no pane.
              editing ? (
                <Panel aria-label={editing.id ? t('auto.edit') : t('auto.new')} className="flex-1">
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
                <RunbookDetails
                  rb={current}
                  runs={currentRuns}
                  runsLoading={history.loading}
                  runsError={history.error}
                  onRetryRuns={history.retry}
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
                  onOpenRun={openRun}
                  onAllRuns={() => {
                    setRunFilter(current.name);
                    setSelectedRun(null);
                    setTab('runs');
                  }}
                />
              ) : null
            }
          >
            <Panel
              title={t('auto.tab.runbooks')}
              description={loaded && !error && runbooks.length > 0 ? runbooks.length : undefined}
              aria-label={t('auto.tab.runbooks')}
              className="flex-1"
              actions={
                <SearchInput
                  value={runbookFilter}
                  onValueChange={setRunbookFilter}
                  aria-label={t('ui3.modules.auto.filterRunbooks')}
                  className={compact ? 'w-44' : 'w-64'}
                />
              }
            >
              <RunbooksTable
                runbooks={runbooks}
                runs={runs}
                loading={!loaded}
                runsLoading={history.loading}
                compact={compact}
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
          <RunsTab
            runs={runs}
            loading={history.loading}
            error={history.error}
            onRetry={history.retry}
            selected={selectedRun}
            onSelect={setSelectedRun}
            filterText={runFilter}
            onFilterChange={setRunFilter}
            onRerun={rerun}
          />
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
            openRun(run.id);
          }}
        />
      )}
    </div>
  );
}
