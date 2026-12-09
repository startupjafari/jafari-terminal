import { useEffect, useMemo, useState } from 'react';
import { Play, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { DetailsSplit } from '../../shared/ui/details-split';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { ListSkeleton } from '../../shared/ui/skeletons';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import { toast } from '../../stores/toasts';
import type { SectionViewProps } from '../server/sections';
import { runTouches, typedFromArgs } from './model';
import { RunDialog } from './RunDialog';
import { RunProgress } from './RunProgress';
import { RunsList } from './RunsList';
import { sortedRuns, useAutomationRuns } from './runs';
import { useAutomation } from './store';

/**
 * The server's «Автоматизация» section (ADR-0032): run a saved runbook on
 * this server and see the runs that touched it. Writing runbooks and
 * multi-server runs live on the app-level page.
 */
export default function AutomationSection({ sessionId, compact }: SectionViewProps) {
  const { runbooks, loaded, error, load } = useAutomation();
  const runsById = useAutomationRuns((s) => s.byId);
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
    useAutomationRuns
      .getState()
      .load()
      .catch((e: unknown) => toast.error(describeError(e)));
  }, [load]);

  const rerun = (run: AutoRun) => {
    const rb = runbooks.find((r) => r.id === run.runbookId);
    if (!rb) toast.error(t('auto.runbookGone'));
    else setRunning({ rb, args: typedFromArgs(run.params) });
  };

  const openPage = () => useUi.getState().setView('automation');

  if (error) {
    return (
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
    );
  }

  // Runbooks on top (their own height, at most 40 % — then they scroll), the runs
  // table fills the rest; the selected run's details beside it while one is selected.
  return (
    <PanelLayout>
      <Panel
        aria-label={t('auto.tab.runbooks')}
        title={t('auto.tab.runbooks')}
        actions={<Button onClick={openPage}>{t('auto.openPage')}</Button>}
        padded
        scroll
        className="max-h-[40%] shrink-0"
      >
        {!loaded ? (
          <ListSkeleton rows={2} className="py-0" />
        ) : runbooks.length === 0 ? (
          <EmptyState
            fill={false}
            icon={<Workflow />}
            title={t('auto.noRunbooks')}
            description={t('ui3.modules.auto.noRunbooksHereHint')}
          />
        ) : (
          <ul className={compact ? 'flex flex-col gap-1' : 'grid grid-cols-2 gap-2 xl:grid-cols-3'}>
            {runbooks.map((rb) => (
              <li
                key={rb.id}
                className="flex items-center gap-2 rounded-lg border border-border px-3 py-2"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">{rb.name}</span>
                  <span className="text-caption text-muted-foreground">
                    {t('auto.stepsN', { n: rb.steps.length })}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  icon={<Play className="size-(--icon)" />}
                  aria-label={t('auto.runHere', { name: rb.name })}
                  disabled={!profileId}
                  onClick={() => setRunning({ rb })}
                >
                  {t('auto.run')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <DetailsSplit
        direction={compact ? 'vertical' : 'horizontal'}
        id="automation-server-run-details"
        defaultSize={compact ? 280 : 480}
        minSize={240}
        minOtherSize={compact ? 160 : 360}
        details={
          shown &&
          profileId && (
            <Panel
              aria-label={t('auto.runOf', { name: shown.runbookName })}
              padded
              scroll
              className="flex-1"
            >
              <RunProgress run={shown} onRerun={rerun} profileId={profileId} />
            </Panel>
          )
        }
      >
        <Panel aria-label={t('auto.history')} title={t('auto.history')} className="flex-1">
          <RunsList
            runs={runs}
            loading={!loaded}
            selected={shown?.id ?? null}
            onSelect={setSelectedRun}
            tableId="automation.serverRuns"
          />
        </Panel>
      </DetailsSplit>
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
