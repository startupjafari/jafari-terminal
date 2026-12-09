import type { AutoFact, AutoStepRun } from '@jafari-terminal/shared-types';
import { describe, expect, it } from 'vitest';

import { formatStepMs, formatShortTime, warningsLabel } from './runParts';
import {
  expectedFacts,
  runWarnings,
  stepFindings,
  stepHasWarning,
  targetWarnings,
} from './runsDiagnostics';
import { run } from './fixtures';

const step = (
  facts: Record<string, AutoFact['value']>,
  over: Partial<AutoStepRun> = {},
): AutoStepRun => ({
  index: 0,
  stepId: 'a',
  command: 'logs.journal',
  resolved: 'logs.journal',
  status: 'ok',
  reason: null,
  exitCode: 0,
  message: '',
  needsRoot: false,
  facts: Object.entries(facts).map(([name, value]) => ({ name, value })),
  durationMs: 100,
  ...over,
});

const texts = (s: AutoStepRun, expected?: string) =>
  stepFindings(s, expected).map((f) => `${f.severity}: ${f.text}`);

describe('step diagnostics', () => {
  it('flags errors a log read found, though the command itself succeeded', () => {
    const s = step({ ok: true, lines: 1, errors: 1, exitCode: 0 });
    expect(texts(s)).toEqual(['warning: найдены ошибки: 1']);
    expect(stepHasWarning(s)).toBe(true);
    expect(texts(step({ lines: 40, errors: 0 }))).toEqual([]);
  });

  it('reads ports: the closed count, else «not all open»', () => {
    expect(texts(step({ open: 1, closed: 2, allOpen: false }))).toEqual([
      'warning: закрыто портов: 2',
    ]);
    expect(texts(step({ open: 0, closed: 0, allOpen: false }))).toEqual([
      'warning: открыты не все порты',
    ]);
    expect(texts(step({ open: 3, closed: 0, allOpen: true }))).toEqual([]);
  });

  it('reads services: not running (with the state) and restarts', () => {
    expect(
      texts(step({ activeState: 'failed', subState: 'failed', running: false, restarts: 3 })),
    ).toEqual(['warning: не работает: failed', 'warning: перезапусков: 3']);
    expect(texts(step({ activeState: 'active', running: true, restarts: 0 }))).toEqual([]);
  });

  it('reads containers: missing one says only that; health is a warning or information', () => {
    expect(texts(step({ found: false, running: false, state: '', health: '' }))).toEqual([
      'warning: не найден',
    ]);
    expect(
      texts(step({ found: true, running: true, state: 'running', health: 'unhealthy' })),
    ).toEqual(['warning: healthcheck: unhealthy']);
    const starting = step({ found: true, running: true, state: 'running', health: 'starting' });
    expect(texts(starting)).toEqual(['info: healthcheck: запускается']);
    expect(stepHasWarning(starting)).toBe(false);
    expect(texts(step({ found: true, running: false, state: 'exited' }))).toEqual([
      'warning: не работает: exited',
    ]);
  });

  it('treats a package plan with changes as information, warnings first', () => {
    const plan = step({ changes: 4 });
    expect(texts(plan)).toEqual(['info: изменений в плане: 4']);
    expect(stepHasWarning(plan)).toBe(false);
    expect(texts(step({ changes: 2, errors: 1 }))).toEqual([
      'warning: найдены ошибки: 1',
      'info: изменений в плане: 2',
    ]);
  });

  it('warns of a non-zero exit code only when the step still passed', () => {
    expect(texts(step({ exitCode: 1 }))).toEqual(['warning: код выхода 1']);
    expect(texts(step({}, { exitCode: 2 }))).toEqual(['warning: код выхода 2']);
    expect(texts(step({ exitCode: 1 }, { status: 'failed', reason: 'error' }))).toEqual([]);
  });

  it('finds nothing in steps that did not finish', () => {
    for (const status of ['pending', 'running', 'skipped', 'cancelled'] as const)
      expect(texts(step({ errors: 5 }, { status }))).toEqual([]);
  });

  it('keeps a failed step’s findings: they say why the check failed', () => {
    const s = step(
      { running: false, activeState: 'inactive' },
      { status: 'failed', reason: 'expectUnmet' },
    );
    expect(texts(s, 'running')).toEqual(['warning: не работает: inactive']);
    // A failure is counted as a failure, not as a warning.
    expect(stepHasWarning(s)).toBe(false);
  });

  it('says nothing about a value the step’s own passed «expect» asked for', () => {
    const stopped = step({ running: false, activeState: 'inactive', restarts: 1 });
    expect(texts(stopped, 'running')).toEqual(['warning: перезапусков: 1']);
    expect(texts(stopped, 'activeState')).toEqual(['warning: перезапусков: 1']);
    expect(texts(step({ open: 0, closed: 2, allOpen: false }), 'allOpen')).toEqual([]);
    expect(texts(step({ found: false }), 'found')).toEqual([]);
  });

  it('reads the expect checks of the runbook by step id', () => {
    const m = expectedFacts({
      steps: [
        { id: 'a', expect: { fact: 'running', op: 'eq', value: false } },
        { id: 'b', expect: null },
      ],
    });
    expect([...m]).toEqual([['a', 'running']]);
    expect(expectedFacts(undefined).size).toBe(0);
  });
});

describe('run warnings', () => {
  const journal = step({ lines: 1, errors: 1 }, { stepId: 'j' });
  const clean = step({ lines: 3, errors: 0 }, { stepId: 'c' });
  const failed = step({ errors: 2 }, { stepId: 'f', status: 'failed', reason: 'error' });
  const r = run({
    status: 'succeeded',
    targets: [
      { ...run().targets[0]!, status: 'succeeded', steps: [journal, clean, failed] },
      { ...run().targets[1]!, steps: [journal] },
    ],
  });

  it('counts steps that ran fine but found problems, per server and in all', () => {
    expect(targetWarnings(r.targets[0]!)).toBe(1);
    expect(runWarnings(r)).toBe(2);
    expect(runWarnings(r, undefined, 'stage')).toBe(1);
    expect(runWarnings(r, new Map([['j', 'errors']]))).toBe(0);
  });

  it('names the count with the right plural form', () => {
    expect(warningsLabel(1)).toBe('1 предупреждение');
    expect(warningsLabel(3)).toBe('3 предупреждения');
    expect(warningsLabel(5)).toBe('5 предупреждений');
    expect(warningsLabel(21)).toBe('21 предупреждение');
  });
});

describe('run times', () => {
  it('formats step lengths below a second and with a tenth below ten', () => {
    expect(formatStepMs(120)).toBe('120 мс');
    expect(formatStepMs(1234)).toBe('1,2 с');
    expect(formatStepMs(4000)).toBe('4 с');
    expect(formatStepMs(63_000)).toBe('1 мин 3 с');
  });

  it('keeps the year out of this year’s start times', () => {
    const now = new Date(2026, 11, 9, 13, 0).getTime();
    expect(formatShortTime(new Date(2026, 11, 9, 12, 50).getTime(), now)).toBe('09.12, 12:50');
    expect(formatShortTime(new Date(2025, 0, 2, 8, 5).getTime(), now)).toBe('02.01.2025, 08:05');
  });
});
