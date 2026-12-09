import { useMemo } from 'react';
import { Play, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { t } from '../../shared/i18n';
import { titleIfTruncated } from '../../shared/lib/utils';
import { ListRow } from '../../shared/ui/list-row';
import { Skeleton } from '../../shared/ui/skeleton';
import { runStatusLabel } from './labels';
import { RunStatus, formatTime, warningsLabel, warningsOf } from './runParts';

// The server section's runbook list (automation layout v5): one dense row per runbook —
// name, steps, this server's last run, «Запустить». Columns line up across rows by
// fixed token widths; the `@container/rb` hides the steps and the time when the list
// is narrow (the hybrid layout's side column), so nothing is clipped or scrolled sideways.

/** Steps column: shown from 28rem of list width. */
const STEPS_COL = 'hidden w-20 shrink-0 @md/rb:block';
/**
 * Last-run column: the state (and the warnings found) only, plus its time from 42rem. As
 * wide as the history's state column from 28rem: «с ошибками ◆ 2» fits.
 */
const LAST_COL = 'w-32 shrink-0 @md/rb:w-36 @2xl/rb:w-72';

/**
 * Runbooks with «Запустить» on this server. `runs` are this server's runs, newest
 * first: a runbook's first one is its last run here (a click opens it in the details).
 */
export function ServerRunbookList({
  runbooks,
  runs,
  profileId,
  runsLoading = false,
  onRun,
  onOpenRun,
}: {
  runbooks: readonly AutoRunbook[];
  runs: readonly AutoRun[];
  profileId: string | null;
  /** The history is still loading: the last-run cells hold its place. */
  runsLoading?: boolean;
  onRun: (rb: AutoRunbook) => void;
  onOpenRun: (runId: string) => void;
}) {
  const lastRun = useMemo(() => {
    const by = new Map<string, AutoRun>();
    for (const r of runs) if (!by.has(r.runbookId)) by.set(r.runbookId, r);
    return by;
  }, [runs]);
  return (
    <div role="list" aria-label={t('auto5.server.list')} className="@container/rb flex flex-col">
      {runbooks.map((rb) => (
        <ListRow
          key={rb.id}
          role="listitem"
          icon={<Workflow />}
          trailing={
            <Button
              variant="secondary"
              icon={<Play className="size-(--icon)" />}
              aria-label={t('auto.runHere', { name: rb.name })}
              disabled={!profileId}
              onClick={() => onRun(rb)}
            >
              {t('auto.run')}
            </Button>
          }
        >
          <span className="min-w-0 flex-1 truncate font-medium" onMouseEnter={titleIfTruncated}>
            {rb.name}
          </span>
          <span className={`${STEPS_COL} text-caption text-muted-foreground tabular-nums`}>
            {t('auto.stepsN', { n: rb.steps.length })}
          </span>
          <LastRunCell
            rb={rb}
            run={lastRun.get(rb.id) ?? null}
            profileId={profileId}
            loading={runsLoading}
            onOpen={onOpenRun}
          />
        </ListRow>
      ))}
    </div>
  );
}

function LastRunCell({
  rb,
  run,
  profileId,
  loading,
  onOpen,
}: {
  rb: AutoRunbook;
  run: AutoRun | null;
  profileId: string | null;
  loading: boolean;
  onOpen: (runId: string) => void;
}) {
  if (!run && loading) {
    // The same bar as the list's skeleton: the answer comes with the history.
    return (
      <span aria-hidden className={`${LAST_COL} flex px-2`}>
        <Skeleton className="h-3 w-2/3" />
      </span>
    );
  }
  if (!run) {
    // The ghost button's own padding, so «never run» starts where a status would.
    return (
      <span className={`${LAST_COL} truncate px-2 text-caption text-muted-foreground`}>
        {t('ui3.modules.auto.neverRun')}
      </span>
    );
  }
  // This server's part of the run, not the run across all its servers.
  const status = run.targets.find((x) => x.target.profileId === profileId)?.status ?? run.status;
  const warnings = warningsOf(run, profileId);
  const label =
    warnings > 0
      ? `${runStatusLabel(status)} · ${warningsLabel(warnings)}`
      : runStatusLabel(status);
  const time = formatTime(run.startedAt);
  return (
    <Button
      variant="ghost"
      className={`${LAST_COL} justify-start`}
      aria-label={t('auto5.server.lastRunHere', { name: rb.name, status: label, time })}
      title={`${t('auto.lastRun')}: ${label}, ${time}`}
      onClick={() => onOpen(run.id)}
    >
      <RunStatus status={status} warnings={warnings} compact />
      <span className="hidden min-w-0 truncate text-muted-foreground tabular-nums @2xl/rb:inline">
        {time}
      </span>
    </Button>
  );
}

/**
 * First load of the list: the same rows — icon, name, steps, last run, a row-sized
 * button — at the same widths and container breakpoints, so nothing moves on arrival.
 */
export function ServerRunbooksSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t('ui.loading')}
      data-slot="skeleton-layout"
      className="@container/rb flex flex-col"
    >
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          aria-hidden
          data-skeleton-row="row"
          className="flex h-(--table-row-height) shrink-0 items-center gap-2 px-(--pad-x)"
        >
          <Skeleton className="size-(--icon) shrink-0 rounded-sm" />
          <div className="flex min-w-0 flex-1">
            <Skeleton className={i % 2 === 0 ? 'h-3 w-1/3' : 'h-3 w-1/4'} />
          </div>
          <span className={STEPS_COL}>
            <Skeleton className="h-3 w-14" />
          </span>
          <span className={`${LAST_COL} flex px-2`}>
            <Skeleton className="h-3 w-2/3" />
          </span>
          <Skeleton className="h-(--h-control-row) w-24 shrink-0" />
        </div>
      ))}
    </div>
  );
}
