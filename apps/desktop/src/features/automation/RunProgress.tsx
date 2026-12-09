import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { ChevronRight, RotateCw, Square } from 'lucide-react';
import type {
  AutoCommand,
  AutoRun,
  AutoStepRun,
  AutoTargetRun,
} from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { ListRow } from '../../shared/ui/list-row';
import { toast } from '../../stores/toasts';
import { EnvironmentBadge } from '../server/environment';
import { automationApi } from './api';
import { commandLabel, reasonLabel, stepStatusLabel } from './labels';
import { formatValue, runCounts, runDuration } from './model';
import {
  FactChips,
  FindingBadge,
  RunStatus,
  StepStatusIcon,
  formatMs,
  formatStepMs,
  formatTime,
} from './runParts';
import { expectedFacts, stepFindings, targetWarnings, type StepFinding } from './runsDiagnostics';
import { useAutomation } from './store';

/** Done with: nothing more will happen to the step. */
const finished = (s: AutoStepRun) => s.status !== 'pending' && s.status !== 'running';
const targetKey = (x: AutoTargetRun) => x.target.sessionId + x.target.profileId;

/** Enter/Space on a row that acts as a disclosure button. */
function onActivateKey(e: KeyboardEvent, act: () => void) {
  if (e.target !== e.currentTarget) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    act();
  }
}

/**
 * One run (ТЗ §29: progress, cancel): a fixed header — name, state with the warnings
 * found, start, duration, server counts, parameters, Stop / Run again — over a body that
 * scrolls on its own: per server a compact header and one row per step. A step row is
 * [state] [N] [name] [one line: reason / what was found / the server's words] … [time]
 * [›]; it opens to the output, facts and technical details. Failed steps and steps that
 * found problems open by themselves. Live while the run goes, the stored record after.
 *
 * A fill component (contract C1): the host puts it in a `Panel` without `padded`/`scroll`.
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
  const runbooks = useAutomation((s) => s.runbooks);
  const expected = useMemo(
    () => expectedFacts(runbooks.find((r) => r.id === run.runbookId)),
    [runbooks, run.runbookId],
  );
  const [now, setNow] = useState(() => Date.now());
  const running = run.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  const [cancelling, setCancelling] = useState(false);
  // What the user opened or closed by hand, per run; the rest follows the data.
  const [opened, setOpened] = useState<{ runId: string; keys: Record<string, boolean> }>({
    runId: run.id,
    keys: {},
  });
  const overrides = opened.runId === run.id ? opened.keys : {};
  const toggle = (key: string, isOpen: boolean) =>
    setOpened({ runId: run.id, keys: { ...overrides, [key]: !isOpen } });

  const counts = runCounts(run);
  const targets = profileId
    ? run.targets.filter((x) => x.target.profileId === profileId)
    : run.targets;
  const warnings = targets.reduce((n, x) => n + targetWarnings(x, expected), 0);
  const params = Object.entries(run.params);
  const paramsText = params.map(([k, v]) => `${k} = ${formatValue(v)}`).join(' · ');
  const several = targets.length > 1;
  const anyProblem = targets.some((x) => serverHasProblem(x, expected));

  // The running step stays in view while the run goes.
  const runningRef = useRef<HTMLLIElement | null>(null);
  const runningKey = targets
    .flatMap((x) =>
      x.steps.filter((s) => s.status === 'running').map((s) => targetKey(x) + s.stepId),
    )
    .join();
  useEffect(() => {
    if (runningKey) runningRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [runningKey]);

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
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex shrink-0 flex-col gap-0.5 border-b border-border px-(--pad-x) py-1.5">
        <div className="flex min-h-(--h-control) min-w-0 items-center gap-3">
          <h3 className="min-w-0 truncate text-heading" title={run.runbookName}>
            {run.runbookName}
          </h3>
          <RunStatus status={run.status} warnings={warnings} className="shrink-0" />
          <span className="ml-auto flex shrink-0 gap-2">
            {running && (
              <Button
                variant="danger"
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
                icon={<RotateCw className="size-(--icon)" />}
                onClick={() => onRerun(run)}
              >
                {t('auto.rerun')}
              </Button>
            )}
          </span>
        </div>
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-caption text-muted-foreground tabular-nums">
          <span>{t('auto5.runs.started', { at: formatTime(run.startedAt) })}</span>
          <span>{formatMs(runDuration(run, now))}</span>
          <span>
            {t('auto.counts', { ok: counts.ok, failed: counts.failed, total: counts.total })}
          </span>
          {params.length > 0 && (
            <span
              className="min-w-0 truncate font-mono text-mono"
              title={paramsText}
              data-selectable
            >
              {paramsText}
            </span>
          )}
        </p>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-(--panel-gap)">
        {targets.map((x) => {
          const key = targetKey(x);
          const open =
            !several ||
            (overrides[key] ?? serverOpenByDefault(x, expected, anyProblem, targets.length));
          return (
            <ServerBlock
              key={key}
              target={x}
              collapsible={several}
              open={open}
              onToggle={() => toggle(key, open)}
              expected={expected}
            >
              {x.steps.length === 0 ? (
                <p className="px-(--pad-x) py-1.5 text-caption text-muted-foreground">
                  {t('auto5.runs.noSteps')}
                </p>
              ) : (
                <ol className="flex flex-col">
                  {x.steps.map((s) => {
                    const stepKey = key + s.stepId;
                    const findings = stepFindings(s, expected.get(s.stepId));
                    const stepOpen = overrides[stepKey] ?? stepOpenByDefault(s, findings);
                    return (
                      <StepRow
                        key={s.stepId}
                        step={s}
                        catalog={catalog}
                        findings={findings}
                        open={stepOpen}
                        onToggle={() => toggle(stepKey, stepOpen)}
                        rowRef={s.status === 'running' ? runningRef : undefined}
                      />
                    );
                  })}
                </ol>
              )}
            </ServerBlock>
          );
        })}
      </div>
    </section>
  );
}

function serverHasProblem(x: AutoTargetRun, expected: ReadonlyMap<string, string>): boolean {
  return x.status !== 'succeeded' || targetWarnings(x, expected) > 0;
}

/**
 * Several servers: a server with a failure, a warning or still running is open; clean
 * ones fold away when another needs a look or when there are many of them.
 */
function serverOpenByDefault(
  x: AutoTargetRun,
  expected: ReadonlyMap<string, string>,
  anyProblem: boolean,
  count: number,
): boolean {
  if (serverHasProblem(x, expected)) return true;
  return !anyProblem && count <= 3;
}

/** A failed step and one that found a problem open by themselves. */
function stepOpenByDefault(s: AutoStepRun, findings: readonly StepFinding[]): boolean {
  return s.status === 'failed' || findings.some((f) => f.severity === 'warning');
}

/** A server of the run: compact header (folds when there are several) over its steps. */
function ServerBlock({
  target: x,
  collapsible,
  open,
  onToggle,
  expected,
  children,
}: {
  target: AutoTargetRun;
  collapsible: boolean;
  open: boolean;
  onToggle: () => void;
  expected: ReadonlyMap<string, string>;
  children: ReactNode;
}) {
  const done = x.steps.filter(finished).length;
  const total = x.steps.reduce((ms, s) => ms + s.durationMs, 0);
  const warnings = targetWarnings(x, expected);
  const name = x.target.profileName || x.target.sessionId;
  const disclosure = collapsible
    ? {
        role: 'button',
        tabIndex: 0,
        'aria-expanded': open,
        onClick: onToggle,
        onKeyDown: (e: KeyboardEvent) => onActivateKey(e, onToggle),
      }
    : {};
  return (
    <section aria-label={name} className="shrink-0 overflow-hidden rounded-lg border border-border">
      <ListRow
        {...disclosure}
        className={cn(
          'bg-muted/40',
          open && 'border-b border-border',
          !collapsible && 'hover:bg-muted/40',
        )}
        icon={
          collapsible ? (
            <ChevronRight
              aria-hidden
              className={cn(
                'size-(--icon-sm) transition-transform duration-(--motion-micro)',
                open && 'rotate-90',
              )}
            />
          ) : undefined
        }
        trailing={
          <span className="flex items-center gap-3 text-caption text-muted-foreground tabular-nums">
            <span>{t('auto5.runs.steps', { done, total: x.steps.length })}</span>
            {total > 0 && <span title={t('auto5.runs.stepsSum')}>{formatStepMs(total)}</span>}
          </span>
        }
      >
        <span className="shrink-0 font-medium">{name}</span>
        <span
          className="min-w-0 truncate font-mono text-mono text-muted-foreground"
          data-selectable
        >
          {x.target.address}
        </span>
        <EnvironmentBadge env={x.target.environment} />
        {x.sudo !== 'none' && <Badge variant="secondary">sudo</Badge>}
        <RunStatus status={x.status} warnings={warnings} compact className="ml-auto shrink-0" />
      </ListRow>
      {open && children}
    </section>
  );
}

/** One step: a 32 px row that opens to its output, facts and technical details. */
function StepRow({
  step: s,
  catalog,
  findings,
  open,
  onToggle,
  rowRef,
}: {
  step: AutoStepRun;
  catalog: readonly AutoCommand[];
  findings: readonly StepFinding[];
  open: boolean;
  onToggle: () => void;
  rowRef?: Ref<HTMLLIElement>;
}) {
  const label = commandLabel(s.command, catalog);
  const warned = s.status === 'ok' && findings.some((f) => f.severity === 'warning');
  // Pending and running steps have nothing to show yet.
  const expandable = finished(s);
  const firstLine = s.message.split('\n', 1)[0] ?? '';
  const disclosure = expandable
    ? {
        role: 'button',
        tabIndex: 0,
        'aria-expanded': open,
        onClick: onToggle,
        onKeyDown: (e: KeyboardEvent) => onActivateKey(e, onToggle),
      }
    : {};
  return (
    <li ref={rowRef} className={cn('flex flex-col', open && 'bg-muted/20')}>
      <ListRow
        {...disclosure}
        data-step-status={s.status}
        data-warning={warned || undefined}
        icon={<StepStatusIcon status={s.status} />}
        trailing={
          <>
            <span className="w-14 text-right text-caption text-muted-foreground tabular-nums">
              {s.durationMs > 0 ? (
                formatStepMs(s.durationMs)
              ) : s.status === 'running' ? null : (
                <span className="text-subtle-foreground">—</span>
              )}
            </span>
            <ChevronRight
              aria-hidden
              className={cn(
                'size-(--icon-sm) shrink-0 text-muted-foreground transition-transform duration-(--motion-micro)',
                open && 'rotate-90',
                !expandable && 'invisible',
              )}
            />
          </>
        }
      >
        <span className="w-5 shrink-0 text-right text-caption text-muted-foreground tabular-nums">
          {s.index + 1}
        </span>
        <span className="max-w-1/2 shrink-0 truncate" title={s.resolved ?? s.command}>
          {label}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-caption">
          {s.status === 'running' || s.status === 'pending' ? (
            <span className="truncate text-muted-foreground">{stepStatusLabel(s.status)}</span>
          ) : s.reason ? (
            <span
              className={cn(
                'shrink-0 truncate',
                s.status === 'failed' ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {reasonLabel(s.reason)}
            </span>
          ) : warned ? (
            <span className="shrink-0 text-success">{t('auto5.runs.commandDone')}</span>
          ) : null}
          {findings[0] && <FindingBadge finding={findings[0]} />}
          {findings.length > 1 && (
            <span className="shrink-0 text-muted-foreground tabular-nums">
              +{findings.length - 1}
            </span>
          )}
          {!open && firstLine && (
            <span className="min-w-0 truncate font-mono text-mono text-muted-foreground">
              {firstLine}
            </span>
          )}
        </span>
      </ListRow>
      {open && <StepDetails step={s} findings={findings} />}
    </li>
  );
}

/** The opened step: output (own scroll), findings, facts, technical details. */
function StepDetails({
  step: s,
  findings,
}: {
  step: AutoStepRun;
  findings: readonly StepFinding[];
}) {
  const factNames = new Set(s.facts.map((f) => f.name));
  const tech: [string, ReactNode][] = [
    [t('auto5.runs.tech.command'), s.command],
    ...(s.resolved && s.resolved !== s.command
      ? [[t('auto5.runs.tech.resolved'), s.resolved] as [string, ReactNode]]
      : []),
    [t('auto5.runs.tech.status'), s.status],
    ...(s.reason ? [[t('auto5.runs.tech.reason'), s.reason] as [string, ReactNode]] : []),
    ...(!factNames.has('exitCode')
      ? [[t('auto5.runs.tech.exitCode'), s.exitCode ?? '—'] as [string, ReactNode]]
      : []),
    [t('auto5.runs.tech.duration'), s.durationMs > 0 ? `${s.durationMs} ms` : '—'],
    [t('auto5.runs.tech.stepId'), s.stepId],
  ];
  return (
    <div className="flex min-w-0 flex-col gap-2 pr-(--pad-x) pb-2 pl-[calc(var(--pad-x)+var(--icon)+var(--s-2))]">
      {findings.length > 1 && (
        <ul aria-label={t('auto5.runs.findings')} className="flex flex-wrap gap-1">
          {findings.map((f) => (
            <li key={f.fact + f.text} className="min-w-0">
              <FindingBadge finding={f} />
            </li>
          ))}
        </ul>
      )}
      {s.needsRoot && (
        <p className="text-caption text-warning-foreground dark:text-warning">
          {t('auto.needsRoot')}
        </p>
      )}
      {s.message && (
        <pre
          aria-label={t('auto5.runs.output')}
          data-selectable
          className={cn(
            'max-h-40 overflow-auto rounded-lg bg-muted px-2 py-1.5 font-mono text-mono break-all whitespace-pre-wrap',
            s.status === 'failed' ? 'text-destructive' : 'text-foreground',
          )}
        >
          {s.message}
        </pre>
      )}
      <FactChips facts={s.facts} />
      <details className="group/tech text-caption text-muted-foreground">
        <summary className="w-fit cursor-default select-none hover:text-foreground">
          {t('auto5.runs.tech')}
        </summary>
        <dl className="mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          {tech.map(([k, v]) => (
            <div key={k} className="contents">
              <dt>{k}</dt>
              <dd className="min-w-0 truncate font-mono text-mono text-foreground" data-selectable>
                {v}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
