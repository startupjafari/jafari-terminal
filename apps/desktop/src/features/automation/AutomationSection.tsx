import { useEffect, useMemo, useState } from 'react';
import { Play, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { ListSkeleton } from '../../components/ListSkeleton';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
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
  const shown = runs.find((r) => r.id === selectedRun) ?? runs[0] ?? null;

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

  if (!loaded) return <ListSkeleton className="p-4" />;
  if (error) {
    return (
      <EmptyState
        icon={<Workflow />}
        title={t('auto.loadFailed')}
        description={describeError(error)}
        action={<Button onClick={() => void load()}>{t('auto.retry')}</Button>}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
      <section aria-label={t('auto.tab.runbooks')} className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-heading">{t('auto.tab.runbooks')}</h2>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={openPage}>
            {t('auto.openPage')}
          </Button>
        </div>
        {runbooks.length === 0 ? (
          <p className="text-caption text-muted-foreground">{t('auto.noRunbooksHere')}</p>
        ) : (
          <ul className={compact ? 'flex flex-col gap-1' : 'grid grid-cols-2 gap-2 xl:grid-cols-3'}>
            {runbooks.map((rb) => (
              <li
                key={rb.id}
                className="flex items-center gap-2 rounded-md border border-border px-3 py-2"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">{rb.name}</span>
                  <span className="text-caption text-muted-foreground">
                    {t('auto.stepsN', { n: rb.steps.length })}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Play size={16} />}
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
      </section>
      <section aria-label={t('auto.history')} className="flex flex-col gap-2">
        <h2 className="text-heading">{t('auto.history')}</h2>
        {runs.length === 0 ? (
          <p className="text-caption text-muted-foreground">{t('auto.noRuns')}</p>
        ) : (
          <div
            className={
              compact ? 'flex flex-col gap-3' : 'grid grid-cols-[18rem_minmax(0,1fr)] gap-4'
            }
          >
            <div className="max-h-96 overflow-auto rounded-md border border-border">
              <RunsList runs={runs} selected={shown?.id ?? null} onSelect={setSelectedRun} />
            </div>
            {shown && profileId && (
              <RunProgress run={shown} onRerun={rerun} profileId={profileId} />
            )}
          </div>
        )}
      </section>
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
    </div>
  );
}
