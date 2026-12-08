import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useUi } from '../../../stores/ui';
import { startPageActivity, usePageActivity } from './activity';
import { monitorDef, type MonitorId } from './intervals';
import { pollerStats, resetPollerStats, startPoller } from './poller';

/**
 * Soak benchmark of the monitors (ТЗ §29, ADR-0033 «Замеры»): N servers,
 * every monitor of every server on at once (an upper bound — in the app one
 * section per tab is shown), 10 simulated minutes per scenario. A "remote
 * command" is one call of a monitor's load (each is one engine command).
 *
 * "before" models the loops of v0.2 wave 1 exactly as they were written:
 * a `setTimeout` chain per monitor that skipped its request while the
 * window was hidden only in the Overview and the network traffic (the rest
 * kept asking), and kept waking up either way; nothing looked at the app's
 * view except the status bar. "after" is the real scheduler.
 *
 * `JT_SOAK_REPORT=1` prints the table (the numbers in the ADR).
 */
const SERVERS = 5;
const MINUTES = 10;
const PER_SERVER: MonitorId[] = [
  'overview',
  'inventory',
  'processes',
  'services',
  'storage',
  'dockerStats',
  'netTraffic',
  'dbActivity',
];
/** Wave-1 loops that skipped the request while `document.hidden`. */
const LEGACY_SKIPS_HIDDEN = new Set<MonitorId>([
  'overview',
  'inventory',
  'netTraffic',
  'statusBar',
]);

type Scenario = 'visible' | 'minimised' | 'home';

interface Count {
  commands: number;
  wakeups: number;
  timersLeft: number;
}

function apply(s: Scenario) {
  usePageActivity.setState({ hidden: s === 'minimised', minimized: s === 'minimised' });
  useUi.setState({ view: s === 'home' ? 'home' : 'terminals' });
}

/** The wave-1 loops (setTimeout chain, a skip check on wake-up). */
async function before(s: Scenario): Promise<Count> {
  apply(s);
  let commands = 0;
  let wakeups = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const loop = (id: MonitorId, skip: () => boolean) => {
    const ms = monitorDef(id).defaultSecs * 1000;
    const tick = () => {
      wakeups += 1;
      if (!skip()) commands += 1;
      timers.push(setTimeout(tick, ms));
    };
    tick();
  };
  const hidden = () => usePageActivity.getState().hidden;
  for (let i = 0; i < SERVERS; i += 1)
    for (const id of PER_SERVER) loop(id, () => LEGACY_SKIPS_HIDDEN.has(id) && hidden());
  // The status bar probe: the active tab only, and only in the terminals view.
  loop('statusBar', () => hidden() || useUi.getState().view !== 'terminals');
  await vi.advanceTimersByTimeAsync(MINUTES * 60_000);
  const timersLeft = vi.getTimerCount();
  timers.forEach(clearTimeout);
  return { commands, wakeups, timersLeft };
}

/** The shared scheduler. */
async function after(s: Scenario): Promise<Count> {
  apply(s);
  resetPollerStats();
  const pollers = [];
  for (let i = 0; i < SERVERS; i += 1)
    for (const id of PER_SERVER)
      pollers.push(
        startPoller({
          key: id,
          interval: () => monitorDef(id).defaultSecs * 1000,
          run: async () => {},
        }),
      );
  pollers.push(
    startPoller({
      key: 'statusBar',
      interval: () => monitorDef('statusBar').defaultSecs * 1000,
      run: async () => {},
    }),
  );
  await vi.advanceTimersByTimeAsync(MINUTES * 60_000);
  const runs = Object.values(pollerStats().runs).reduce((a, b) => a + b, 0);
  const timersLeft = pollerStats().timers;
  pollers.forEach((p) => p.stop());
  // Every poll is one wake-up: no idle timers.
  return { commands: runs, wakeups: runs, timersLeft };
}

let stopView: () => void = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  stopView = startPageActivity();
});
afterEach(() => {
  stopView();
  apply('visible');
  vi.useRealTimers();
});

describe('soak: monitors of 5 servers for 10 minutes', () => {
  it('ask nothing and keep no timers while nobody can see them', async () => {
    const rows: Record<string, Record<string, number>> = {};
    for (const s of ['visible', 'minimised', 'home'] as const) {
      const b = await before(s);
      const a = await after(s);
      rows[s] = {
        'before cmd/min': Math.round(b.commands / MINUTES),
        'after cmd/min': Math.round(a.commands / MINUTES),
        'before wakeups/min': Math.round(b.wakeups / MINUTES),
        'after wakeups/min': Math.round(a.wakeups / MINUTES),
        'before timers': b.timersLeft,
        'after timers': a.timersLeft,
      };
    }
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process
      ?.env;
    if (env?.JT_SOAK_REPORT) console.warn(JSON.stringify(rows, null, 2));
    // Visible: the same pace as before (the defaults did not change).
    expect(rows.visible!['after cmd/min']).toBe(rows.visible!['before cmd/min']);
    // Minimised or on Домой: nothing at all.
    for (const s of ['minimised', 'home']) {
      expect(rows[s]!['after cmd/min']).toBe(0);
      expect(rows[s]!['after wakeups/min']).toBe(0);
      expect(rows[s]!['after timers']).toBe(0);
      expect(rows[s]!['before cmd/min']).toBeGreaterThan(0);
    }
  });

  it('comes back at once when the window does, without a burst', async () => {
    apply('minimised');
    resetPollerStats();
    let commands = 0;
    const pollers = PER_SERVER.map((id) =>
      startPoller({
        key: id,
        interval: () => monitorDef(id).defaultSecs * 1000,
        run: async () => void (commands += 1),
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commands).toBe(0);
    apply('visible');
    await vi.advanceTimersByTimeAsync(0);
    // One poll per monitor (they were all overdue), not the missed minute.
    expect(commands).toBe(PER_SERVER.length);
    pollers.forEach((p) => p.stop());
    expect(pollerStats().pollers).toBe(0);
  });
});
