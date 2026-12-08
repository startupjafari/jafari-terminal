import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { MetricsSample } from '@jafari-terminal/shared-types';

import { fakeMetrics } from '../../test/fakeCore';
import { useSessions } from '../../stores/sessions';
import { feeding, useMetrics } from '../metrics/store';
import {
  BASELINE_MS,
  HISTORY_MS,
  MAX_RATE_GAP_MS,
  monitorOf,
  sharedInterval,
  startPolling,
  statusSample,
  toPoint,
  trim,
  useMonitor,
  type Point,
} from './monitor';

const sample = (over: Partial<MetricsSample>): MetricsSample => ({ ...fakeMetrics(1), ...over });

describe('monitor rates', () => {
  it('the first sample has levels but no rates', () => {
    const p = toPoint(fakeMetrics(1), null);
    expect(p.cpu).toBeNull();
    expect(p.rx).toBeNull();
    expect(p.mem).toBeCloseTo(37.5);
    expect(p.swap).toBe(0);
    expect(p.load1).toBe(0.84);
  });

  it('two samples give CPU, disk and network rates; virtual interfaces do not count', () => {
    const p = toPoint(fakeMetrics(2), fakeMetrics(1));
    expect(p.cpu).toBeCloseTo(25);
    expect(p.cores).toEqual([25, 25, 25, 25]);
    // 5 s between samples.
    expect(p.read).toBeCloseTo(512_000 / 5);
    expect(p.write).toBeCloseTo(1_024_000 / 5);
    expect(p.rx).toBeCloseTo(5_120_000 / 5);
    expect(p.tx).toBeCloseTo(1_024_000 / 5);
  });

  it('a reset counter, a long gap or a vanished device gives no rate', () => {
    const prev = fakeMetrics(5);
    // Rebooted: counters went down.
    expect(toPoint(fakeMetrics(1), prev).rx).toBeNull();
    // Asleep for longer than the gap allows.
    const late = sample({ ...fakeMetrics(6), at: prev.at + MAX_RATE_GAP_MS + 1 });
    expect(toPoint(late, prev).cpu).toBeNull();
    // A disk that appeared between the two counts in neither.
    const more = fakeMetrics(6);
    more.disks = [...more.disks, { name: 'sdb', readBytes: 9e12, writtenBytes: 0, busyMs: 0 }];
    expect(toPoint(more, prev).read).toBeCloseTo(512_000 / 5);
  });

  it('no swap configured reads as unknown, not 0 %', () => {
    const s = fakeMetrics(1);
    s.mem = { ...s.mem!, swapTotal: 0, swapFree: 0 };
    expect(toPoint(s, null).swap).toBeNull();
  });

  it('keeps an hour of history', () => {
    const pts = [0, 20, HISTORY_MS + 20].map((at) => ({ at }) as Point);
    expect(trim(pts).map((p) => p.at)).toEqual([20, HISTORY_MS + 20]);
  });
});

describe('monitor polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useMonitor.setState({ bySession: {} });
    useMetrics.setState({ bySession: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    clearMocks();
  });

  it('starts from the status bar history, then polls; a failure keeps the chart', async () => {
    useMetrics.setState({
      bySession: {
        s1: {
          samples: [
            {
              // Ten seconds before the first poll: inside the hour.
              at: fakeMetrics(1).at - 10_000,
              cpu: 10,
              mem: 20,
              memUsed: null,
              memTotal: null,
              disk: null,
              diskUsed: null,
              diskSize: null,
              load1: 0.1,
              load5: null,
              load15: null,
              rx: 5,
              tx: 6,
              uptime: null,
            },
          ],
          raw: null,
          info: null,
          rttMs: null,
          failed: false,
          checkedAt: 1,
          top: null,
        },
      },
    });
    let tick = 0;
    let fail = false;
    const seen: string[] = [];
    mockIPC((cmd) => {
      seen.push(cmd);
      if (fail) throw { code: 'remote.timeout', message: 'slow' };
      if (cmd === 'server_metrics') return fakeMetrics((tick += 1));
      if (cmd === 'server_inventory')
        return { at: 1, mounts: [], users: [], services: null, containers: null };
      throw `unexpected ${cmd}`;
    });
    const stop = startPolling('s1', 5000);
    await vi.advanceTimersByTimeAsync(0);
    let m = monitorOf(useMonitor.getState(), 's1');
    expect(m.points.map((p) => p.cpu)).toEqual([10, null]);
    expect(m.inventory).not.toBeNull();
    // The baseline: the second poll a second later gives rates.
    await vi.advanceTimersByTimeAsync(BASELINE_MS);
    m = monitorOf(useMonitor.getState(), 's1');
    expect(m.points[m.points.length - 1]?.cpu).toBeCloseTo(25);
    fail = true;
    await vi.advanceTimersByTimeAsync(5000);
    m = monitorOf(useMonitor.getState(), 's1');
    expect(m.error).toBeTruthy();
    expect(m.points).toHaveLength(3);
    stop();
    const count = seen.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen).toHaveLength(count);
    // The inventory is asked about once per 30 s, not with every poll.
    expect(seen.filter((c) => c === 'server_inventory')).toHaveLength(1);
  });
});

describe('chart window', () => {
  it('spans the history there is, from 5 minutes to an hour', async () => {
    const { chartWindow, MIN_WINDOW_MS } = await import('./OverviewLive');
    expect(chartWindow([])).toBe(MIN_WINDOW_MS);
    expect(chartWindow([0, 10_000])).toBe(MIN_WINDOW_MS);
    expect(chartWindow([0, 12 * 60_000 + 1])).toBe(13 * 60_000);
    expect(chartWindow([0, 5 * HISTORY_MS])).toBe(HISTORY_MS);
  });
});

// ── ui3-monitoring ──
describe('the status bar reads the Overview’s polls (one collection per session)', () => {
  const inventory = (at: number) => ({
    at,
    mounts: [{ source: '/dev/sda1', mount: '/', size: 100, used: 40, avail: 60, pct: 40 }],
    users: [],
    services: null,
    containers: null,
  });

  it('maps one poll to the status bar’s sample; an old inventory gives no disk value', () => {
    const cur = fakeMetrics(2);
    const p = toPoint(cur, fakeMetrics(1));
    const s = statusSample(cur, p, inventory(cur.at - 1000), 60_000);
    expect(s).toMatchObject({
      at: cur.at,
      cpu: p.cpu,
      mem: p.mem,
      memTotal: 8 * 1024 ** 3,
      memUsed: 3 * 1024 ** 3,
      disk: 40,
      diskUsed: 40,
      diskSize: 100,
      load1: 0.84,
      load5: 0.6,
      load15: 0.5,
      rx: p.rx,
      tx: p.tx,
      uptime: 86_400 * 3,
    });
    const old = statusSample(cur, p, inventory(cur.at - 120_000), 60_000);
    expect(old.disk).toBeNull();
    expect(statusSample(cur, p, null, 60_000).disk).toBeNull();
  });

  it('polls at the status bar’s pace when that is shorter and it shows this session', () => {
    useMetrics.setState({ target: 's1' });
    expect(sharedInterval('s1', 60_000)).toBe(4000);
    expect(sharedInterval('s1', 2000)).toBe(2000);
    useMetrics.setState({ target: 's2' });
    expect(sharedInterval('s1', 60_000)).toBe(60_000);
    useMetrics.setState({ target: null });
  });

  it('feeds the status bar while polling; nothing lands after stop', async () => {
    vi.useFakeTimers();
    useMonitor.setState({ bySession: {} });
    useMetrics.setState({ bySession: {} });
    useSessions.setState({
      sessions: {
        s1: {
          id: 's1',
          kind: { type: 'ssh', profileId: 'p9' },
          state: 'connected',
        },
      },
    } as never);
    let tick = 0;
    let release: (() => void) | null = null;
    mockIPC((cmd) => {
      if (cmd === 'server_metrics') {
        tick += 1;
        const answer = fakeMetrics(tick);
        if (tick < 3) return answer;
        // The third answer is late: it lands after the view closed.
        return new Promise((r) => (release = () => r(answer)));
      }
      if (cmd === 'server_inventory') return inventory(fakeMetrics(1).at);
      throw `unexpected ${cmd}`;
    });
    const stop = startPolling('s1', 5000);
    expect(feeding('s1')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(BASELINE_MS);
    const samples = useMetrics.getState().bySession.s1?.samples ?? [];
    // The first poll has no rates (skipped only when a fresh sample is shown); the second has.
    expect(samples[samples.length - 1]?.cpu).toBeCloseTo(25);
    expect(samples[samples.length - 1]?.disk).toBe(40);
    await vi.advanceTimersByTimeAsync(5000);
    const points = monitorOf(useMonitor.getState(), 's1').points.length;
    stop();
    expect(feeding('s1')).toBe(false);
    (release as (() => void) | null)?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(monitorOf(useMonitor.getState(), 's1').points).toHaveLength(points);
    useSessions.setState({ sessions: {} } as never);
    vi.useRealTimers();
    clearMocks();
  });
});
// ── end ui3-monitoring ──
