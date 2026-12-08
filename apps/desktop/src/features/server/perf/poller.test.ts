import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '@jafari-terminal/shared-types';

import { defaultSettings } from '../../../test/fakeCore';
import { useSettings } from '../../../stores/settings';
import { useUi } from '../../../stores/ui';
import { POLL_MS } from '../../metrics/store';
import { startPageActivity, usePageActivity } from './activity';
import {
  intervalSecs,
  LEGACY_OVERVIEW_KEY,
  migrateLegacyInterval,
  monitorDef,
  MONITORS,
  resetLegacyMigration,
  withInterval,
} from './intervals';
import { pollerStats, resetPollerStats, startPoller } from './poller';

const settings = (intervals: Record<string, number>): Settings => ({
  ...defaultSettings(),
  monitoring: { intervals, thresholds: {} },
});

beforeEach(() => {
  vi.useFakeTimers();
  resetPollerStats();
  usePageActivity.setState({ hidden: false, minimized: false });
  useUi.setState({ view: 'terminals' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('poller', () => {
  it('polls one at a time, `interval` after each answer', async () => {
    let calls = 0;
    let release: (() => void) | null = null;
    const p = startPoller({
      key: 't',
      interval: () => 1000,
      run: () => {
        calls += 1;
        return new Promise<void>((r) => (release = r));
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    // A slow answer: nothing else is asked meanwhile.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
    expect(pollerStats().inFlight).toBe(1);
    release!();
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    p.stop();
  });

  it('leaves no timer and ignores late answers once stopped', async () => {
    let calls = 0;
    const p = startPoller({ key: 't', interval: () => 500, run: async () => void (calls += 1) });
    await vi.advanceTimersByTimeAsync(1600);
    expect(calls).toBe(4);
    expect(pollerStats().pollers).toBe(1);
    p.stop();
    expect(pollerStats()).toMatchObject({ pollers: 0, timers: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(4);
  });

  it('pauses while the window is hidden, minimised or on another view; resumes at once', async () => {
    const stopView = startPageActivity();
    let calls = 0;
    const p = startPoller({ key: 't', interval: () => 1000, run: async () => void (calls += 1) });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    usePageActivity.setState({ hidden: true });
    expect(pollerStats().timers).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1);
    // Back: overdue, so it polls right away and keeps its rhythm.
    usePageActivity.setState({ hidden: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    usePageActivity.setState({ minimized: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(2);
    usePageActivity.setState({ minimized: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);
    useUi.setState({ view: 'home' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(3);
    useUi.setState({ view: 'terminals' });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(4);
    p.stop();
    stopView();
  });

  it('an essential poll keeps running in the background', async () => {
    let calls = 0;
    const p = startPoller({
      key: 't',
      essential: true,
      interval: () => 1000,
      run: async () => void (calls += 1),
    });
    usePageActivity.setState({ hidden: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toBe(4);
    p.stop();
  });

  it('backs off after a failure and recovers after a success', async () => {
    const at: number[] = [];
    let fail = true;
    const t0 = Date.now();
    const p = startPoller({
      key: 't',
      interval: () => 1000,
      backoff: 3,
      run: async () => {
        at.push(Date.now() - t0);
        if (fail) throw new Error('busy');
      },
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(at).toEqual([0, 3000]);
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(at).toEqual([0, 3000, 6000]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(at).toEqual([0, 3000, 6000, 7000]);
    p.stop();
  });

  it('a paused poll runs once, then only on kick', async () => {
    let calls = 0;
    const p = startPoller({ key: 't', interval: () => null, run: async () => void (calls += 1) });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1);
    p.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    p.stop();
  });
});

describe('monitoring intervals', () => {
  it('one table: defaults within bounds, the status bar default is its probe period', () => {
    for (const m of MONITORS) {
      expect(m.defaultSecs).toBeGreaterThanOrEqual(m.minSecs);
      expect(m.defaultSecs).toBeLessThanOrEqual(m.maxSecs);
      expect(m.choices).toContain(m.defaultSecs);
      expect(m.minSecs).toBeGreaterThanOrEqual(1);
      expect(m.maxSecs).toBeLessThanOrEqual(3600);
    }
    expect(monitorDef('statusBar').defaultSecs * 1000).toBe(POLL_MS);
  });

  it('reads the user value clamped, else the default; stores only changes', () => {
    expect(intervalSecs('overview', null)).toBe(5);
    expect(intervalSecs('overview', settings({ overview: 30 }))).toBe(30);
    expect(intervalSecs('overview', settings({ overview: 1 }))).toBe(2);
    expect(intervalSecs('inventory', settings({ inventory: 99_999 }))).toBe(600);
    const s = settings({ overview: 30 });
    expect(withInterval(s, 'dockerStats', 10)).toEqual({
      intervals: { overview: 30, dockerStats: 10 },
      thresholds: {},
    });
    expect(withInterval(s, 'overview', 5)).toEqual({ intervals: {}, thresholds: {} });
    expect(withInterval(s, 'overview', null)).toEqual({ intervals: {}, thresholds: {} });
  });

  it('moves the Overview interval of before out of localStorage once', async () => {
    vi.useRealTimers();
    resetLegacyMigration();
    localStorage.setItem(LEGACY_OVERVIEW_KEY, '10000');
    const save = vi.fn(async () => {});
    useSettings.setState({ settings: settings({}), save });
    migrateLegacyInterval(useSettings.getState().settings);
    expect(save).toHaveBeenCalledWith({
      monitoring: { intervals: { overview: 10 }, thresholds: {} },
    });
    await vi.waitFor(() => expect(localStorage.getItem(LEGACY_OVERVIEW_KEY)).toBeNull());
    // Only once.
    migrateLegacyInterval(useSettings.getState().settings);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
