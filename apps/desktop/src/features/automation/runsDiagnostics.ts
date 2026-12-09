import type {
  AutoFact,
  AutoRun,
  AutoStep,
  AutoStepRun,
  AutoTargetRun,
} from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';

/**
 * What a finished step found on the server, apart from whether its command ran.
 *
 * Presentation only: the step's status, its `expect` check and the run's status stay
 * exactly as the core decided. A journal read that found one error ran fine («готово»),
 * yet the user must see «найдены ошибки: 1» next to it — not an all-green row.
 *
 * - `warning` — a problem on the server (errors in a log, a stopped service, a closed
 *   port, an unhealthy container, a non-zero exit code of a command that still passed);
 * - `info` — worth knowing, not a problem (pending package changes, a health check
 *   still starting).
 */
export type FindingSeverity = 'warning' | 'info';

export interface StepFinding {
  severity: FindingSeverity;
  text: string;
  /** The fact it was read from (`exitCode` for the exit code). */
  fact: string;
}

type Facts = ReadonlyMap<string, AutoFact['value']>;

/** Facts that tell the same thing: a check on one of them covers the others. */
const SAME: readonly (readonly string[])[] = [
  ['open', 'closed', 'allOpen'],
  ['running', 'activeState', 'subState', 'state'],
  ['errors', 'lines'],
  ['exitCode', 'ok'],
];
const related = (fact: string): readonly string[] => SAME.find((g) => g.includes(fact)) ?? [fact];

const num = (facts: Facts, name: string): number | null => {
  const v = facts.get(name);
  return typeof v === 'number' ? v : null;
};
const bool = (facts: Facts, name: string): boolean | null => {
  const v = facts.get(name);
  return typeof v === 'boolean' ? v : null;
};
const text = (facts: Facts, name: string): string => {
  const v = facts.get(name);
  return typeof v === 'string' ? v.trim() : '';
};

type StepLike = Pick<AutoStepRun, 'status' | 'facts' | 'exitCode'>;

/**
 * The findings of one step, warnings first. Only finished steps (`ok`, `failed`) have
 * any: a pending, running, skipped or cancelled step found nothing yet.
 *
 * `expected` — the fact the step's own «expect» checks. When that check passed, the
 * value is the one the user asked for («служба остановлена» after a stop): no finding
 * is made of it or of the facts telling the same.
 */
export function stepFindings(step: StepLike, expected?: string | null): StepFinding[] {
  if (step.status !== 'ok' && step.status !== 'failed') return [];
  const facts: Facts = new Map(step.facts.map((f) => [f.name, f.value]));
  const out: StepFinding[] = [];
  const warn = (fact: string, s: string) => out.push({ severity: 'warning', text: s, fact });
  const info = (fact: string, s: string) => out.push({ severity: 'info', text: s, fact });

  // Logs (journal, container logs): error lines found.
  const errors = num(facts, 'errors');
  if (errors !== null && errors > 0) warn('errors', t('auto5.runs.diag.errors', { n: errors }));

  // A container that is not there: nothing else about it means anything.
  if (bool(facts, 'found') === false) {
    warn('found', t('auto5.runs.diag.notFound'));
  } else {
    // Services and containers: not running, with the state when it is known.
    if (bool(facts, 'running') === false) {
      const state = text(facts, 'activeState') || text(facts, 'state');
      warn(
        'running',
        state ? t('auto5.runs.diag.notRunningState', { state }) : t('auto5.runs.diag.notRunning'),
      );
    }
    const restarts = num(facts, 'restarts');
    if (restarts !== null && restarts > 0)
      warn('restarts', t('auto5.runs.diag.restarts', { n: restarts }));
    const health = text(facts, 'health').toLowerCase();
    if (health === 'unhealthy') warn('health', t('auto5.runs.diag.unhealthy'));
    else if (health === 'starting') info('health', t('auto5.runs.diag.healthStarting'));
  }

  // Ports: closed ones, or «not all open» when there is no count.
  const closed = num(facts, 'closed');
  if (closed !== null && closed > 0) warn('closed', t('auto5.runs.diag.closed', { n: closed }));
  else if (bool(facts, 'allOpen') === false) warn('allOpen', t('auto5.runs.diag.notAllOpen'));

  // A command that passed with a non-zero exit code (a failed one already says so).
  const exit = num(facts, 'exitCode') ?? step.exitCode;
  if (step.status === 'ok' && exit !== null && exit !== 0)
    warn('exitCode', t('auto5.runs.diag.exitCode', { n: exit }));

  // Packages: a plan with changes is information, not a problem.
  const changes = num(facts, 'changes');
  if (changes !== null && changes > 0)
    info('changes', t('auto5.runs.diag.changes', { n: changes }));

  const wanted = step.status === 'ok' && expected ? related(expected) : [];
  return out
    .filter((f) => !wanted.includes(f.fact))
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'warning' ? -1 : 1));
}

/**
 * The fact each step's «expect» checks, by step id, from the runbook as it is now (the
 * run keeps no copy; a step since removed simply has none).
 */
export function expectedFacts(
  runbook: { steps: readonly Pick<AutoStep, 'id' | 'expect'>[] } | undefined,
): ReadonlyMap<string, string> {
  const m = new Map<string, string>();
  for (const s of runbook?.steps ?? []) if (s.expect) m.set(s.id, s.expect.fact);
  return m;
}

type Expected = ReadonlyMap<string, string> | undefined;

/** Whether a step that ran fine found a problem (its row gets the warning mark). */
export function stepHasWarning(step: StepLike & { stepId: string }, expected?: Expected): boolean {
  return (
    step.status === 'ok' &&
    stepFindings(step, expected?.get(step.stepId)).some((f) => f.severity === 'warning')
  );
}

/** Steps of a server that ran fine but found problems. */
export function targetWarnings(target: Pick<AutoTargetRun, 'steps'>, expected?: Expected): number {
  return target.steps.filter((s) => stepHasWarning(s, expected)).length;
}

/**
 * Steps of a run (or of one server of it) that ran fine but found problems — the
 * «успешно · 1 предупреждение» of the run's header and the history's mark.
 */
export function runWarnings(
  run: Pick<AutoRun, 'targets'>,
  expected?: Expected,
  profileId?: string,
): number {
  let n = 0;
  for (const x of run.targets)
    if (!profileId || x.target.profileId === profileId) n += targetWarnings(x, expected);
  return n;
}
