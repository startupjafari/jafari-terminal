import { useEffect, useState } from 'react';
import { RotateCw, Square } from 'lucide-react';
import type { AutoRun } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { toast } from '../../stores/toasts';
import { EnvironmentBadge } from '../server/environment';
import { automationApi } from './api';
import { commandLabel, reasonLabel, runStatusLabel } from './labels';
import { formatValue, runCounts, runDuration } from './model';
import { FactChips, RunStatusBadge, StepStatusIcon, formatMs, formatTime } from './parts';
import { RUN_STATUS } from './RunsList';
import { useAutomation } from './store';

/**
 * One run: per server, every step with its state, the server's words and
 * the typed facts it produced (ТЗ §29: progress, cancel). Live while the run
 * goes (events), the stored record afterwards.
 */
export function RunProgress({
  run,
  onRerun,
  profileId,
}: {
  run: AutoRun;
  /** «Run again» (finished runs only). */
  onRerun?: (run: AutoRun) => void;
  /** Show only this server (the server section). */
  profileId?: string;
}) {
  const catalog = useAutomation((s) => s.catalog);
  const [now, setNow] = useState(() => Date.now());
  const running = run.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  const [cancelling, setCancelling] = useState(false);
  const counts = runCounts(run);
  const targets = profileId
    ? run.targets.filter((x) => x.target.profileId === profileId)
    : run.targets;
  const params = Object.entries(run.params);

  const cancel = async () => {
    setCancelling(true);
    try {
      await automationApi.cancel(run.id);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setCancelling(false);
    }
  };

  return (
    <section
      aria-label={t('auto.runOf', { name: run.runbookName })}
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-heading">{run.runbookName}</h3>
        <RunStatusBadge status={run.status} />
        <span className="text-caption text-muted-foreground">
          {formatTime(run.startedAt)} · {formatMs(runDuration(run, now))} ·{' '}
          {t('auto.counts', { ok: counts.ok, failed: counts.failed, total: counts.total })}
        </span>
        <span className="ml-auto flex gap-2">
          {running && (
            <Button
              variant="danger"
              size="sm"
              icon={<Square className="size-(--icon)" />}
              busy={cancelling}
              onClick={() => void cancel()}
            >
              {t('auto.stop')}
            </Button>
          )}
          {!running && onRerun && (
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCw className="size-(--icon)" />}
              onClick={() => onRerun(run)}
            >
              {t('auto.rerun')}
            </Button>
          )}
        </span>
      </div>
      {params.length > 0 && (
        <p className="text-caption text-muted-foreground">
          {params.map(([k, v]) => `${k} = ${formatValue(v)}`).join(' · ')}
        </p>
      )}
      {targets.map((x) => (
        <div
          key={x.target.sessionId + x.target.profileId}
          className="rounded-lg border border-border bg-card"
        >
          <div className="flex min-h-(--h-md) flex-wrap items-center gap-2 border-b border-border px-3 py-1">
            <span className="font-medium">{x.target.profileName}</span>
            <span className="font-mono text-mono text-muted-foreground" data-selectable>
              {x.target.address}
            </span>
            <EnvironmentBadge env={x.target.environment} />
            {x.sudo !== 'none' && <Badge variant="secondary">sudo</Badge>}
            <span className="ml-auto flex min-w-0" aria-label={t('auto.serverStatus')}>
              <StatusIndicator status={RUN_STATUS[x.status]} label={runStatusLabel(x.status)} />
            </span>
          </div>
          <ol className="flex flex-col">
            {x.steps.map((s) => (
              <li
                key={s.stepId}
                className="grid grid-cols-[var(--s-5)_var(--icon)_minmax(0,14rem)_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5"
              >
                <span className="text-caption text-muted-foreground tabular-nums">
                  {s.index + 1}
                </span>
                <StepStatusIcon status={s.status} />
                <span className="truncate" title={s.resolved ?? s.command}>
                  {commandLabel(s.command, catalog)}
                </span>
                <span className="flex min-w-0 flex-col gap-1">
                  {s.reason && (
                    <span className="text-caption text-muted-foreground">
                      {reasonLabel(s.reason)}
                    </span>
                  )}
                  {s.message && (
                    <span
                      className={
                        s.status === 'failed'
                          ? 'font-mono text-mono break-all whitespace-pre-wrap text-destructive'
                          : 'font-mono text-mono break-all whitespace-pre-wrap text-muted-foreground'
                      }
                    >
                      {s.message}
                    </span>
                  )}
                  {s.needsRoot && (
                    <span className="text-caption text-warning-foreground dark:text-warning">
                      {t('auto.needsRoot')}
                    </span>
                  )}
                  <FactChips facts={s.facts} />
                </span>
                <span className="text-caption text-muted-foreground tabular-nums">
                  {s.durationMs > 0 ? formatMs(s.durationMs) : ''}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </section>
  );
}
