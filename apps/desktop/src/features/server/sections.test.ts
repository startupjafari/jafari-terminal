import { describe, expect, it } from 'vitest';

import { fakeCapabilities } from '../../test/fakeCore';
import { arrange, normalizePrefs, SECTIONS, sectionState, type SectionDef } from './sections';

const NEEDS_DOCKER: SectionDef = {
  id: 'docker',
  label: 'section.overview',
  icon: SECTIONS[0]!.icon,
  View: null,
  needsCapabilities: true,
  unavailable: (c) => (c.docker.daemon ? null : 'reason.failed'),
};

const ALL = SECTIONS.map((s) => s.id);

describe('section registry', () => {
  it('lists only sections that work: the terminal first', () => {
    expect(SECTIONS.map((s) => s.id).slice(0, 4)).toEqual([
      'terminal',
      'overview',
      'files',
      'editor',
    ]);
    expect(SECTIONS[0]!.View).toBeNull();
  });

  it('normalizes stored prefs: terminal first and never hidden, unknown ids dropped', () => {
    expect(normalizePrefs(null)).toEqual({ order: ALL, hidden: [] });
    expect(
      normalizePrefs({
        order: ['overview', 'gone', 'terminal'],
        hidden: ['terminal', 'overview', 'gone'],
      }),
    ).toEqual({ order: ALL, hidden: ['overview'] });
    expect(normalizePrefs('garbage')).toEqual({ order: ALL, hidden: [] });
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
});
