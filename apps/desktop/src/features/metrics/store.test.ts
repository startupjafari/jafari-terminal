import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The polling rules of ADR-0020 §4 with the IPC, the window and the app
 * stores replaced by small fakes: one probe source, 4 s cadence, active SSH
 * tab of the Terminals view only, paused when minimised, no overlapping
 * requests, cleanup on close, a bounded secret-free localStorage cache.
 */

const win = vi.hoisted(() => ({ minimized: false }));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isMinimized: () => Promise.resolve(win.minimized) }),
}));
vi.mock('../../ipc/api', () => ({ api: { sessionHostProbe: vi.fn() } }));
vi.mock('../../stores/sessions', async () => {
  const { create } = await import('zustand');
  return { useSessions: create(() => ({ sessions: {} as Record<string, unknown> })) };
});
vi.mock('../../stores/layout', async () => {
  const { create } = await import('zustand');
  return { useLayout: create(() => ({ layout: { active: null as string | null } })) };
});
vi.mock('../../stores/ui', async () => {
  const { create } = await import('zustand');
  return { useUi: create(() => ({ view: 'terminals' })) };
});
vi.mock('../../stores/profiles', async () => {
  const { create } = await import('zustand');
  return { useProfiles: create(() => ({ profiles: [] as { id: string }[], loaded: false })) };
});
vi.mock('../workspace/layout', () => ({
  activeTab: () => ({ kind: 'terminal' }),
  activePane: (l: { active: string | null }) => (l.active ? { sessionId: l.active } : null),
}));

type Probe = { output: string; rttMs: number };

/** `metrics` output whose counters grow with `n`. */
function metrics(n: number): string {
  return [
    '@load',
    '0.10 0.20 0.30 1/100 1000',
    '@uptime',
    `${1000 + n * 4} 10`,
    '@cpu',
    `cpu  ${100 + n * 10} 0 0 ${1000 + n * 30} 0 0 0 0`,
    '@mem',
    'MemTotal: 1000 kB',
    'MemAvailable: 250 kB',
    '@disk',
    '/dev/root 100 40 60 40% /',
    '@net',
    `  eth0: ${n * 4000} 1 0 0 0 0 0 0 ${n * 400} 1 0 0 0 0 0 0`,
  ].join('\n');
}

async function setup() {
  vi.resetModules();
  const store = await import('./store');
  const { api } = await import('../../ipc/api');
  const { useSessions } = await import('../../stores/sessions');
  const { useLayout } = await import('../../stores/layout');
  const { useUi } = await import('../../stores/ui');
  const { useProfiles } = await import('../../stores/profiles');
  const probe = vi.mocked(api.sessionHostProbe);
  let n = 0;
  probe.mockImplementation((_id: string, kind: string) => {
    if (kind === 'info') return Promise.resolve<Probe>({ output: '@cpus\n2\n', rttMs: 5 });
    if (kind === 'top')
      return Promise.resolve<Probe>({
        output:
          'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nroot 1 1 1 1 1 ? S 0 0:00 mysql -pS3cret',
        rttMs: 5,
      });
    n += 1;
    return Promise.resolve<Probe>({ output: metrics(n), rttMs: 5 });
  });
  const ssh = (id: string, profileId = 'p1') => ({
    id,
    kind: { type: 'ssh', profileId },
    state: 'connected',
  });
  useSessions.setState({ sessions: { s1: ssh('s1') } } as never);
  useLayout.setState({ layout: { active: 's1' } } as never);
  useUi.setState({ view: 'terminals' } as never);
  const metricsCalls = () => probe.mock.calls.filter((c) => c[1] === 'metrics');
  return { store, probe, metricsCalls, ssh, useSessions, useLayout, useUi, useProfiles };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
  win.minimized = false;
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('metrics polling', () => {
  it('probes the active SSH session every 4 s, each sample with its time', async () => {
    const { store, metricsCalls, probe } = await setup();
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    // `info` once, then the first `metrics`.
    expect(probe.mock.calls.map((c) => c[1])).toEqual(['info', 'metrics']);
    // The first sample has no CPU rate: the next probe comes after 1 s…
    await vi.advanceTimersByTimeAsync(store.BASELINE_MS);
    expect(metricsCalls()).toHaveLength(2);
    // …then every 4 s.
    await vi.advanceTimersByTimeAsync(store.POLL_MS - 1);
    expect(metricsCalls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(metricsCalls()).toHaveLength(3);
    const m = store.useMetrics.getState().bySession.s1!;
    expect(m.samples.map((s) => s.at)).toEqual([
      Date.parse('2026-12-02T10:00:00Z'),
      Date.parse('2026-12-02T10:00:01Z'),
      Date.parse('2026-12-02T10:00:05Z'),
    ]);
    expect(m.samples[0]!.cpu).toBeNull();
    expect(m.samples[2]!.cpu).toBeCloseTo(25);
    expect(m.checkedAt).toBe(m.samples[2]!.at);
    expect(m.info?.cpus).toBe(2);
    expect(store.freshSample(m, Date.now())).toBe(m.samples[2]);
    expect(store.freshSample(m, Date.now() + store.STALE_MS + 1)).toBeNull();
    expect(probe.mock.calls.filter((c) => c[1] === 'info')).toHaveLength(1);
    stop();
  });

  it('probes nothing outside the Terminals view, for local shells or while minimised', async () => {
    const { store, probe, useUi, useSessions } = await setup();
    useUi.setState({ view: 'servers' } as never);
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(10 * store.POLL_MS);
    expect(probe).not.toHaveBeenCalled();

    useSessions.setState({
      sessions: { s1: { id: 's1', kind: { type: 'local' }, state: 'connected' } },
    } as never);
    useUi.setState({ view: 'terminals' } as never);
    await vi.advanceTimersByTimeAsync(10 * store.POLL_MS);
    expect(probe).not.toHaveBeenCalled();
    expect(store.useMetrics.getState().target).toBeNull();
    stop();

    const again = await setup();
    win.minimized = true;
    const stop2 = again.store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(10 * again.store.POLL_MS);
    expect(again.probe).not.toHaveBeenCalled();
    // Restored: probing resumes on the next tick.
    win.minimized = false;
    await vi.advanceTimersByTimeAsync(again.store.POLL_MS);
    expect(again.metricsCalls()).toHaveLength(1);
    stop2();
  });

  it('never has two probes in flight', async () => {
    const { store, probe, useLayout, useSessions, ssh } = await setup();
    let release: (p: Probe) => void = () => {};
    let inFlight = 0;
    let most = 0;
    probe.mockImplementation(() => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      return new Promise<Probe>((resolve) => {
        release = (p) => {
          inFlight -= 1;
          resolve(p);
        };
      });
    });
    useSessions.setState({ sessions: { s1: ssh('s1'), s2: ssh('s2', 'p2') } } as never);
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    // Tab switches and a slow host: still one request at a time.
    useLayout.setState({ layout: { active: 's2' } } as never);
    useLayout.setState({ layout: { active: 's1' } } as never);
    await vi.advanceTimersByTimeAsync(5 * store.POLL_MS);
    expect(inFlight).toBe(1);
    release({ output: '@cpus\n1\n', rttMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    release({ output: metrics(1), rttMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(most).toBe(1);
    stop();
  });

  it('drops a closed session and ignores a probe that lands after the close', async () => {
    const { store, probe, useSessions, metricsCalls } = await setup();
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.useMetrics.getState().bySession.s1).toBeDefined();

    let release: (p: Probe) => void = () => {};
    probe.mockImplementation(() => new Promise<Probe>((r) => (release = r)));
    await vi.advanceTimersByTimeAsync(store.BASELINE_MS);
    useSessions.setState({ sessions: {} } as never);
    expect(store.useMetrics.getState().bySession.s1).toBeUndefined();
    release({ output: metrics(9), rttMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.useMetrics.getState().bySession.s1).toBeUndefined();
    // `top` for a closed session does not bring it back either.
    probe.mockResolvedValue({ output: '', rttMs: 1 });
    await store.useMetrics.getState().loadTop('s1');
    expect(store.useMetrics.getState().bySession.s1).toBeUndefined();
    const calls = metricsCalls().length;
    await vi.advanceTimersByTimeAsync(10 * store.POLL_MS);
    expect(metricsCalls()).toHaveLength(calls);
    expect(store.useMetrics.getState().target).toBeNull();
    stop();
  });

  it('does not show an old CPU value as the current one on the Домой card', async () => {
    const old = Date.parse('2026-11-25T10:00:00Z');
    localStorage.setItem(
      'jafari-terminal.metrics.known',
      JSON.stringify({ p1: { at: old, sample: { at: old, cpu: 99, rx: 1, tx: 1 }, info: null } }),
    );
    const { store } = await setup();
    expect(store.useMetrics.getState().byProfile.p1?.sample?.cpu).toBe(99);
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    const known = store.useMetrics.getState().byProfile.p1!;
    expect(known.at).toBe(Date.now());
    expect(known.sample?.cpu).toBeNull();
    // One second later the live rate is there.
    await vi.advanceTimersByTimeAsync(store.BASELINE_MS);
    expect(store.useMetrics.getState().byProfile.p1?.sample?.cpu).toBeCloseTo(25);
    stop();
  });
});

describe('the Домой cache in localStorage', () => {
  it('keeps chip numbers and host info only — no processes, no counters', async () => {
    const { store } = await setup();
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    await store.useMetrics.getState().loadTop('s1');
    expect(store.useMetrics.getState().bySession.s1?.top?.rows).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    const saved = localStorage.getItem(store.KNOWN_KEY)!;
    expect(saved).toBeTruthy();
    expect(saved).not.toContain('S3cret');
    expect(saved).not.toContain('mysql');
    expect(Object.keys(JSON.parse(saved).p1).sort()).toEqual(['at', 'info', 'sample']);
    stop();
  });

  it('is bounded and drops malformed entries', async () => {
    const { store } = await setup();
    const many: Record<string, unknown> = {};
    for (let i = 0; i < store.MAX_KNOWN + 20; i++)
      many[`p${i}`] = { at: i, sample: null, info: null };
    many.bad1 = { at: 'yesterday' };
    many.bad2 = null;
    many.bad3 = { at: 1e15, sample: 'x', info: { os: 42, cpus: 'many', updates: { total: 1 } } };
    const kept = store.boundKnown(many);
    expect(Object.keys(kept)).toHaveLength(store.MAX_KNOWN);
    expect(kept.bad1).toBeUndefined();
    expect(kept.bad2).toBeUndefined();
    // The newest are kept; wrong types inside an entry become null.
    expect(kept.bad3).toEqual({
      at: 1e15,
      sample: null,
      info: { os: null, kernel: null, cpus: null, shell: null, updates: null, hostname: null },
    });
    expect(kept.p0).toBeUndefined();
    expect(kept[`p${store.MAX_KNOWN + 19}`]).toBeDefined();

    localStorage.setItem(store.KNOWN_KEY, '{not json');
    const reloaded = await setup();
    expect(reloaded.store.useMetrics.getState().byProfile).toEqual({});
  });

  it('is written once a minute while probes run, and at once when the window hides', async () => {
    const { store } = await setup();
    const saved = () => JSON.parse(localStorage.getItem(store.KNOWN_KEY) ?? '{}').p1?.at as number;
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    const start = Date.now();
    // The first snapshot of the run goes out within a second…
    await vi.advanceTimersByTimeAsync(store.SAVE_SOON_MS);
    expect(saved()).toBe(start);
    // …later probes (every 4 s) only once a minute.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(saved()).toBe(start);
    expect(store.useMetrics.getState().byProfile.p1!.at).toBeGreaterThan(start + 25_000);
    await vi.advanceTimersByTimeAsync(store.SAVE_EVERY_MS - 30_000);
    expect(saved()).toBeGreaterThan(start + 55_000);
    // Hidden or closing: the newest snapshot is written right away.
    await vi.advanceTimersByTimeAsync(8_000);
    const latest = store.useMetrics.getState().byProfile.p1!.at;
    expect(saved()).toBeLessThan(latest);
    window.dispatchEvent(new Event('pagehide'));
    expect(saved()).toBe(latest);
    stop();
  });

  it('forgets a deleted server', async () => {
    const { store, useProfiles } = await setup();
    useProfiles.setState({ profiles: [{ id: 'p1' }, { id: 'p2' }], loaded: true } as never);
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.useMetrics.getState().byProfile.p1).toBeDefined();
    useProfiles.setState({ profiles: [{ id: 'p2' }] } as never);
    expect(store.useMetrics.getState().byProfile.p1).toBeUndefined();
    // Its session is still open and probed: the snapshot is not written back.
    await vi.advanceTimersByTimeAsync(2 * store.POLL_MS);
    expect(store.useMetrics.getState().bySession.s1?.samples.length).toBeGreaterThan(1);
    expect(store.useMetrics.getState().byProfile.p1).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(store.KNOWN_KEY)!).p1).toBeUndefined();
    stop();
  });
});

// ── ui3-monitoring ──
describe('one collection per session (ТЗ §11, §37)', () => {
  const sample = (at: number, cpu: number | null) => ({
    at,
    cpu,
    mem: 40,
    memUsed: 400,
    memTotal: 1000,
    disk: 40,
    diskUsed: 40,
    diskSize: 100,
    load1: 0.1,
    load5: 0.2,
    load15: 0.3,
    rx: 10,
    tx: 1,
    uptime: 1000,
  });

  it('takes an attached feed’s samples instead of probing, and probes again when it fails or goes', async () => {
    const { store, probe, metricsCalls, useProfiles } = await setup();
    useProfiles.setState({ profiles: [{ id: 'p1' }], loaded: true } as never);
    const detach = store.attachFeed('s1');
    const stop = store.startMetricsPolling();
    await vi.advanceTimersByTimeAsync(0);
    // `info` once (OS, CPU count), no `metrics` probe of its own.
    expect(probe.mock.calls.map((c) => c[1])).toEqual(['info']);
    store.ingestSample('s1', sample(Date.now(), 12));
    await vi.advanceTimersByTimeAsync(store.POLL_MS * 3);
    expect(metricsCalls()).toHaveLength(0);
    let m = store.useMetrics.getState().bySession.s1!;
    expect(m.samples.map((s) => s.cpu)).toEqual([12]);
    expect(m.info?.cpus).toBe(2);
    expect(store.useMetrics.getState().byProfile.p1?.sample?.cpu).toBe(12);

    // A rate-less first sample does not blank a fresh value.
    store.ingestSample('s1', sample(Date.now(), null));
    expect(store.useMetrics.getState().bySession.s1!.samples).toHaveLength(1);

    // The feed failed: the status bar probes on its own, at once.
    store.setFeedFailed('s1', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(metricsCalls()).toHaveLength(1);
    // Back: no own probes any more.
    store.setFeedFailed('s1', false);
    const before = metricsCalls().length;
    await vi.advanceTimersByTimeAsync(store.POLL_MS * 3);
    expect(metricsCalls()).toHaveLength(before);

    // Gone: probing resumes at once; a late feed answer is dropped.
    detach();
    detach();
    await vi.advanceTimersByTimeAsync(0);
    expect(metricsCalls()).toHaveLength(before + 1);
    const count = store.useMetrics.getState().bySession.s1!.samples.length;
    store.ingestSample('s1', sample(Date.now() + 1, 99));
    m = store.useMetrics.getState().bySession.s1!;
    expect(m.samples).toHaveLength(count);
    stop();
  });

  it('is ref-counted', async () => {
    const { store } = await setup();
    const a = store.attachFeed('s1');
    const b = store.attachFeed('s1');
    a();
    expect(store.feeding('s1')).toBe(true);
    b();
    expect(store.feeding('s1')).toBe(false);
  });
});
// ── end ui3-monitoring ──
