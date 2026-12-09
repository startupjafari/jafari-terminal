import { useEffect, useMemo, useState } from 'react';
import { Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { SearchInput } from '../../shared/ui/search-input';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import { toast } from '../../stores/toasts';
import type { SectionViewProps } from '../server/sections';
import { runTouches, typedFromArgs } from './model';
import { RunDialog } from './RunDialog';
import { RunProgress } from './RunProgress';
import { RunsList } from './RunsList';
import { sortedRuns, useAutomationRuns } from './runs';
import { useRunsHistory } from './runsHistory';
import { ServerRunbookList, ServerRunbooksSkeleton } from './serverRunbooks';
import { useAutomation } from './store';

/**
 * The server's «Автоматизация» section (ADR-0032): run a saved runbook on
 * this server and see the runs that touched it. Writing runbooks and
 * multi-server runs live on the app-level page.
 *
 * Layout (automation layout v5): a compact runbook list (dense rows, capped height) over
 * the run history; the selected run's results beside them as an equal half.
 */
export default function AutomationSection({ sessionId, compact }: SectionViewProps) {
  const { runbooks, loaded, error, load } = useAutomation();
  const runsById = useAutomationRuns((s) => s.byId);
  // A failed history load stays in the history panel with «Повторить».
  const history = useRunsHistory();
  const [runFilter, setRunFilter] = useState('');
  const session = useSessions((s) => s.sessions[sessionId]);
  const profileId = session?.kind.type === 'ssh' ? session.kind.profileId : null;
  const runs = useMemo(
    () => (profileId ? sortedRuns(runsById).filter((r) => runTouches(r, profileId)) : []),
    [runsById, profileId],
  );
  const [running, setRunning] = useState<{ rb: AutoRunbook; args?: Record<string, string> } | null>(
    null,
  );
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  // The run's details follow the selection (ADR-0035 §8): none selected — none shown.
  const shown = runs.find((r) => r.id === selectedRun) ?? null;

  useEffect(() => {
    void load();
  }, [load]);

  const rerun = (run: AutoRun) => {
    const rb = runbooks.find((r) => r.id === run.runbookId);
    if (!rb) toast.error(t('auto.runbookGone'));
    else setRunning({ rb, args: typedFromArgs(run.params) });
  };

  const openPage = () => useUi.getState().setView('automation');

  // Two equal halves while a run is selected (ADR-0037 §3, ADR-0038): the runbooks and
  // the history on one side, the run's results on the other — side by side, stacked in
  // the narrow side column (`compact`) and in a pane too narrow for two columns (the
  // page's «Запуски» tab splits the same way). With nothing selected the details are
  // gone (ADR-0035 §8) and the work area takes it all. The work column stays the grid's
  // first child, so selecting a run does not rebuild the history table (its scroll and
  // keyboard focus stay).
  const details = shown && profileId && (
    <Panel aria-label={t('auto.runOf', { name: shown.runbookName })} className="flex-1">
      <RunProgress
        run={shown}
        onRerun={rerun}
        onClose={() => setSelectedRun(null)}
        profileId={profileId}
      />
    </Panel>
  );

  return (
    <PanelLayout>
      <PanelGrid cols={compact ? 1 : 2}>
        <div className="flex min-h-0 min-w-0 flex-col gap-(--panel-gap)">
          {/* Runbooks: their own height, at most 40 % of the column — then the list
              scrolls; the history takes the rest. */}
          <Panel
            aria-label={t('auto.tab.runbooks')}
            title={t('auto.tab.runbooks')}
            description={loaded && !error && runbooks.length > 0 ? runbooks.length : undefined}
            actions={
              loaded && !error && runbooks.length > 0 ? (
                <Button onClick={openPage}>{t('auto.openPage')}</Button>
              ) : undefined
            }
            scroll
            className="max-h-[40%] shrink-0"
          >
            {error ? (
              <ErrorState
                title={t('auto.loadFailed')}
                message={describeError(error)}
                onRetry={() => void load()}
                retryLabel={t('auto.retry')}
              />
            ) : !loaded ? (
              <ServerRunbooksSkeleton />
            ) : runbooks.length === 0 ? (
              <EmptyState
                fill={false}
                icon={<Workflow />}
                title={t('auto.noRunbooks')}
                description={t('ui3.modules.auto.noRunbooksHereHint')}
                action={
                  <Button variant="primary" onClick={openPage}>
                    {t('auto.openPage')}
                  </Button>
                }
              />
            ) : (
              <ServerRunbookList
                runbooks={runbooks}
                runs={runs}
                profileId={profileId}
                runsLoading={history.loading}
                onRun={(rb) => setRunning({ rb })}
                onOpenRun={setSelectedRun}
              />
            )}
          </Panel>
          <Panel
            aria-label={t('auto.history')}
            title={t('auto.history')}
            description={runs.length > 0 ? runs.length : undefined}
            actions={
              <SearchInput
                value={runFilter}
                onValueChange={setRunFilter}
                aria-label={t('ui3.modules.auto.filterRuns')}
                className="w-44"
              />
            }
            className="flex-1"
          >
            <RunsList
              runs={runs}
              loading={history.loading}
              error={history.error}
              onRetry={history.retry}
              selected={shown?.id ?? null}
              onSelect={setSelectedRun}
              filterText={runFilter}
              onClearFilter={() => setRunFilter('')}
              tableId="automation.serverRuns"
            />
          </Panel>
        </div>
        {details}
      </PanelGrid>
      {running && (
        <RunDialog
          runbook={running.rb}
          preselect={[sessionId]}
          initialArgs={running.args}
          onClose={() => setRunning(null)}
          onStarted={(run) => {
            setRunning(null);
            setSelectedRun(run.id);
          }}
        />
      )}
    </PanelLayout>
  );
}
