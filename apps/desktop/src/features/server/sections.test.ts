import { describe, expect, it } from 'vitest';

import { fakeCapabilities } from '../../test/fakeCore';
import {
  arrange,
  fitSections,
  normalizePrefs,
  SECTIONS,
  sectionState,
  type SectionDef,
} from './sections';

const NEEDS_DOCKER: SectionDef = {
  id: 'docker',
  label: 'section.overview',
  icon: SECTIONS[0]!.icon,
  View: null,
  needsCapabilities: true,
  unavailable: (c) => (c.docker.daemon ? null : 'reason.failed'),
};

const ALL = [
  'terminal',
  'overview',
  'files',
  'editor',
  'docker',
  'logs',
  'services',
  'processes',
  'storage',
  'network',
  'http',
  'certs',
  'firewall',
  'users',
  'scheduler',
  'packages',
  'k8s',
  'git',
  'db',
  // ── s7c: automation ──
  'automation',
  // ── end s7c ──
];

describe('section registry', () => {
  it('lists only sections that work: the terminal first', () => {
    expect(SECTIONS.map((s) => s.id)).toEqual(ALL);
    expect(SECTIONS[0]!.View).toBeNull();
    // ── st6a: kubernetes ── greyed without kubectl on the server.
    const k8s = SECTIONS.find((s) => s.id === 'k8s')!;
    expect(sectionState(k8s, { status: 'ready', caps: fakeCapabilities() })).toEqual({
      ok: false,
      reason: 'reason.noKubectl',
    });
    const withKubectl = fakeCapabilities({ tools: ['kubectl'] });
    expect(sectionState(k8s, { status: 'ready', caps: withKubectl })).toEqual({ ok: true });
    // ── end st6a ──
  });

  it('normalizes stored prefs: terminal first and never hidden, unknown ids dropped', () => {
    expect(normalizePrefs(null)).toEqual({ order: ALL, hidden: [], pinned: [] });
    expect(
      normalizePrefs({
        order: ['overview', 'gone', 'terminal'],
        hidden: ['terminal', 'overview', 'gone'],
        // A hidden section is not pinned; the terminal needs no pin.
        pinned: ['terminal', 'overview', 'docker', 'gone'],
      }),
    ).toEqual({ order: ALL, hidden: ['overview'], pinned: ['docker'] });
    expect(normalizePrefs('garbage')).toEqual({ order: ALL, hidden: [], pinned: [] });
  });

  it('fits the bar by priority: terminal, the open section, pinned, then in order (ТЗ §8)', () => {
    const bar = ['terminal', 'overview', 'files', 'docker', 'logs'];
    const w = { terminal: 100, overview: 80, files: 70, docker: 80, logs: 70 };
    const keep = { active: null, pinned: [] };
    // Everything fits: 400 + 4 gaps of 4.
    expect([...fitSections(bar, w, 416, 4, keep)]).toEqual(bar);
    // Not the last: the rest stays in order up to the room.
    expect([...fitSections(bar, w, 300, 4, keep)]).toEqual(['terminal', 'overview', 'files']);
    // The open section stays on the bar, ahead of the others.
    expect([...fitSections(bar, w, 300, 4, { active: 'logs', pinned: [] })]).toEqual([
      'terminal',
      'logs',
      'overview',
    ]);
    // Pinned ones come right after it.
    expect([...fitSections(bar, w, 300, 4, { active: 'logs', pinned: ['docker'] })]).toEqual([
      'terminal',
      'logs',
      'docker',
    ]);
    // Too narrow for anything: the first one still shows.
    expect([...fitSections(bar, w, 10, 4, keep)]).toEqual(['terminal']);
  });

  it('puts hidden sections into «Ещё»', () => {
    const { bar, more } = arrange({ order: ['terminal', 'overview'], hidden: ['overview'] });
    expect(bar.map((s) => s.id)).toEqual(['terminal']);
    expect(more.map((s) => s.id)).toEqual(['overview']);
  });

  it('explains why a section cannot open', () => {
    expect(sectionState(NEEDS_DOCKER, undefined)).toEqual({
      ok: false,
      reason: 'reason.detecting',
    });
    expect(sectionState(NEEDS_DOCKER, { status: 'error', message: 'x' })).toEqual({
      ok: false,
      reason: 'reason.failed',
    });
    expect(
      sectionState(NEEDS_DOCKER, { status: 'ready', caps: fakeCapabilities({ posix: false }) }),
    ).toEqual({ ok: false, reason: 'reason.notPosix' });
    const noDaemon = fakeCapabilities({
      docker: { installed: true, daemon: false, serverVersion: null, problem: 'permission' },
    });
    expect(sectionState(NEEDS_DOCKER, { status: 'ready', caps: noDaemon })).toEqual({
      ok: false,
      reason: 'reason.failed',
    });
    expect(sectionState(NEEDS_DOCKER, { status: 'ready', caps: fakeCapabilities() })).toEqual({
      ok: true,
    });
    // During a refresh the previous answer still counts (no blinking).
    expect(sectionState(NEEDS_DOCKER, { status: 'loading', caps: fakeCapabilities() })).toEqual({
      ok: true,
    });
    expect(sectionState(NEEDS_DOCKER, { status: 'loading' })).toEqual({
      ok: false,
      reason: 'reason.detecting',
    });
    // Sections that run nothing do not wait for detection.
    expect(sectionState(SECTIONS[1]!, undefined)).toEqual({ ok: true });
  });

  // ── st3a: Docker + Log Viewer ──
  it('greys Docker out only when it is not installed', () => {
    const docker = SECTIONS.find((s) => s.id === 'docker')!;
    const logs = SECTIONS.find((s) => s.id === 'logs')!;
    const none = fakeCapabilities({
      docker: { installed: false, daemon: false, serverVersion: null, problem: null },
    });
    expect(sectionState(docker, { status: 'ready', caps: none })).toEqual({
      ok: false,
      reason: 'reason.noDocker',
    });
    // No access to the daemon: the section opens and offers sudo.
    const denied = fakeCapabilities({
      docker: { installed: true, daemon: false, serverVersion: null, problem: 'permission' },
    });
    expect(sectionState(docker, { status: 'ready', caps: denied })).toEqual({ ok: true });
    expect(sectionState(logs, { status: 'ready', caps: none })).toEqual({ ok: true });
    expect(
      sectionState(logs, { status: 'ready', caps: fakeCapabilities({ posix: false }) }),
    ).toEqual({
      ok: false,
      reason: 'reason.notPosix',
    });
  });
  // ── end st3a ──

  // ── st6b: git/db ──
  it('greys Git and Databases without their tools', () => {
    const git = SECTIONS.find((x) => x.id === 'git')!;
    const db = SECTIONS.find((x) => x.id === 'db')!;
    const none = fakeCapabilities({ tools: [], gitVersion: null });
    expect(sectionState(git, { status: 'ready', caps: none })).toEqual({
      ok: false,
      reason: 'reason.noGit',
    });
    expect(sectionState(db, { status: 'ready', caps: none })).toEqual({
      ok: false,
      reason: 'reason.noDbClient',
    });
    const some = fakeCapabilities({
      tools: ['git', 'redis-cli'],
      gitVersion: 'git version 2.43.0',
    });
    expect(sectionState(git, { status: 'ready', caps: some })).toEqual({ ok: true });
    expect(sectionState(db, { status: 'ready', caps: some })).toEqual({ ok: true });
  });
  // ── end st6b ──
});

// ── st5: sysadmin sections explain what the server lacks ──
describe('sysadmin sections', () => {
  const byId = (id: string) => SECTIONS.find((s) => s.id === id)!;
  const ready = (over: Parameters<typeof fakeCapabilities>[0]) =>
    ({ status: 'ready', caps: fakeCapabilities(over) }) as const;

  it('needs cron or systemd for the scheduler', () => {
    expect(sectionState(byId('scheduler'), ready({}))).toEqual({ ok: true });
    expect(sectionState(byId('scheduler'), ready({ init: 'openrc', tools: ['crontab'] }))).toEqual({
      ok: true,
    });
    expect(sectionState(byId('scheduler'), ready({ init: 'openrc', tools: [] }))).toEqual({
      ok: false,
      reason: 'reason.noScheduler',
    });
  });

  it('needs a known package manager for packages', () => {
    expect(sectionState(byId('packages'), ready({}))).toEqual({ ok: true });
    expect(sectionState(byId('packages'), ready({ packageManager: null }))).toEqual({
      ok: false,
      reason: 'reason.noPackageManager',
    });
  });
});
// ── end st5 ──
