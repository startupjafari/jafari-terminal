import { describe, expect, it } from 'vitest';

import { en } from '../../shared/i18n/en';
import { ru } from '../../shared/i18n/ru';
import { profile, run, runbook, sshSession } from './fixtures';
import { KNOWN_COMMANDS, codeLabel, commandLabel, fieldLabel } from './labels';
import {
  connectedServers,
  parseList,
  parseValue,
  rerunTargets,
  runArgs,
  runCounts,
  runDuration,
  runTouches,
  stepFromDraft,
  toInput,
  typedFromArgs,
  withStep,
} from './model';

describe('automation model', () => {
  it('parses lists and typed values', () => {
    expect(parseList('web, cache\n db  ')).toEqual(['web', 'cache', 'db']);
    expect(parseValue('number', '42')).toBe(42);
    expect(parseValue('number', '4.5')).toBeNull();
    expect(parseValue('number', 'x')).toBeNull();
    expect(parseValue('bool', 'true')).toBe(true);
    expect(parseValue('list', 'a b')).toEqual(['a', 'b']);
    expect(parseValue('text', ' nginx ')).toBe(' nginx ');
  });

  it('collects run arguments, defaults and what is missing', () => {
    const params = [
      { name: 'unit', label: '', kind: 'text' as const, default: null },
      { name: 'wait', label: '', kind: 'number' as const, default: 5 },
      { name: 'n', label: '', kind: 'number' as const, default: null },
    ];
    expect(runArgs(params, { unit: 'nginx', n: 'x' })).toEqual({
      args: { unit: 'nginx' },
      missing: [],
      invalid: ['n'],
    });
    // A default stands in for a blank; no default and no value is missing.
    expect(runArgs(params, { wait: '' })).toEqual({
      args: {},
      missing: ['unit', 'n'],
      invalid: [],
    });
  });

  it('offers one target per connected server, by name', () => {
    const sessions = {
      a: sshSession('a', 'web', 1),
      b: sshSession('b', 'web', 2),
      c: { ...sshSession('c', 'db', 3), state: 'connecting' },
      d: sshSession('d', 'api', 4),
    } as never;
    const servers = connectedServers(sessions, [profile('web', 'production'), profile('api')]);
    // Two tabs to one server are one target; a server still connecting is none.
    expect(servers.map((s) => [s.sessionId, s.name, s.environment])).toEqual([
      ['d', 'api', 'none'],
      ['a', 'web', 'production'],
    ]);
  });

  it('runs again on the servers connected now and names the others', () => {
    const r = run();
    const servers = connectedServers({ x: sshSession('x', 'prod') } as never, [profile('prod')]);
    const { sessionIds, missing } = rerunTargets(r, servers);
    expect(sessionIds).toEqual(['x']);
    expect(missing.map((m) => m.profileName)).toEqual(['stage']);
    expect(typedFromArgs(r.params)).toEqual({ unit: 'nginx.service' });
  });

  it('counts and times runs', () => {
    const r = run();
    expect(runCounts(r)).toEqual({ ok: 1, failed: 1, total: 2 });
    expect(runDuration(r, 99_999)).toBe(3_000);
    expect(runDuration({ ...r, finishedAt: null }, 5_000)).toBe(4_000);
    expect(runTouches(r, 'stage')).toBe(true);
    expect(runTouches(r, 'other')).toBe(false);
  });

  it('turns a module action into a step of a new or existing runbook', () => {
    const step = stepFromDraft({
      command: 'docker.restart',
      fields: { containers: ['web'] },
      sudo: true,
    });
    expect(step).toMatchObject({
      command: 'docker.restart',
      fields: { containers: { type: 'value', value: ['web'] } },
      sudo: true,
      when: { type: 'always' },
      continueOnFailure: false,
    });
    const rb = runbook();
    const input = withStep(toInput(rb), step);
    expect(input.steps.map((s) => s.command)).toEqual(['services.restart', 'docker.restart']);
    // The stored runbook is not changed in place.
    expect(rb.steps).toHaveLength(1);
  });
});

describe('automation labels', () => {
  it('has strings for every catalog step in both languages', () => {
    for (const id of KNOWN_COMMANDS) {
      expect(ru, id).toHaveProperty([`auto.cmd.${id}`]);
      expect(en, id).toHaveProperty([`auto.cmd.${id}`]);
    }
    expect(commandLabel('services.restart')).toBe('Перезапустить службу');
    // A step the UI does not know yet falls back to the registry label.
    expect(commandLabel('x.new', [{ command: 'x.new', label: 'New thing' } as never])).toBe(
      'New thing',
    );
    expect(fieldLabel('unit')).toBe('Служба (юнит)');
    expect(fieldLabel('mystery')).toBe('mystery');
  });

  it('says the core refusals in words', () => {
    expect(codeLabel('automation.name_mismatch')).toBe('Название введено неверно');
    expect(codeLabel('automation.plan_expired')).toMatch(/устарел/);
    expect(codeLabel('something.else')).toBeNull();
  });
});
