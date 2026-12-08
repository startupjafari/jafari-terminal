import { create } from 'zustand';
import type { MetricsSample, ServerInventory } from '@jafari-terminal/shared-types';

import { describeError } from '../../ipc/errors';
import { serverApi } from '../../ipc/server';
import { useMetrics } from '../metrics/store';
// ── s7d ──
import { monitorIntervalMs } from './perf/intervals';
import { startPoller } from './perf/poller';
// ── end s7d ──

/**
 * The Overview's live data (ТЗ §4): polled over the remote engine while the
 * Overview is shown, kept per connection for an hour. Rates (CPU, disk,
 * network) come from two successive counter samples — the core parses, this
 * module only subtracts.
 */

// ── s7d: intervals live in Settings → Мониторинг (perf/intervals.ts) ──
/** After a first sample (no rates yet) the next one comes this soon. */
export const BASELINE_MS = 1000;
// ── end s7d ──
/** History kept per connection. */
export const HISTORY_MS = 60 * 60 * 1000;
/** Two samples further apart than this give no rate (a pause, a sleep). */
export const MAX_RATE_GAP_MS = 90_000;

/** One point of the charts. Null — not measured (a gap in the line). */
export interface Point {
  at: number;
  /** Percent busy since the previous sample. */
  cpu: number | null;
  /** Per core, percent. */
  cores: (number | null)[];
  mem: number | null;
  swap: number | null;
  load1: number | null;
  /** Bytes per second over all whole disks. */
  read: number | null;
  write: number | null;
  /** Bytes per second over real (non-virtual) interfaces. */
  rx: number | null;
  tx: number | null;
}

const busy = (cur: { idle: number; total: number }, prev: { idle: number; total: number }) => {
  const total = cur.total - prev.total;
  const idle = cur.idle - prev.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  return Math.min(100, Math.max(0, ((total - idle) / total) * 100));
};

const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : null);

/** A counter's rate per second, or null after a reset (reboot, wrap) or a long gap. */
function perSecond(cur: number, prev: number, ms: number): number | null {
  if (ms <= 0 || ms > MAX_RATE_GAP_MS || cur < prev) return null;
  return ((cur - prev) * 1000) / ms;
}

function sum<T>(xs: T[], f: (x: T) => number): number {
  return xs.reduce((a, x) => a + f(x), 0);
}

/** A chart point from a sample and the one before it (null: the first sample). */
export function toPoint(cur: MetricsSample, prev: MetricsSample | null): Point {
  const ms = prev ? cur.at - prev.at : 0;
  const usable = !!prev && ms > 0 && ms <= MAX_RATE_GAP_MS;
  const rate = (f: (s: MetricsSample) => number) =>
    usable && prev ? perSecond(f(cur), f(prev), ms) : null;
  // Disks and interfaces matched by name: one that appeared or vanished
  // between two samples does not count in either.
  const disks = (s: MetricsSample, names: Set<string>) => s.disks.filter((d) => names.has(d.name));
  const nets = (s: MetricsSample, names: Set<string>) =>
    s.net.filter((n) => !n.virtual && names.has(n.name));
  const diskNames = new Set(
    cur.disks.map((d) => d.name).filter((n) => prev?.disks.some((d) => d.name === n)),
  );
  const netNames = new Set(
    cur.net.map((d) => d.name).filter((n) => prev?.net.some((d) => d.name === n)),
  );
  const mem = cur.mem;
  return {
    at: cur.at,
    cpu: usable && prev?.cpu && cur.cpu ? busy(cur.cpu, prev.cpu) : null,
    cores: cur.cores.map((c, i) => {
      const p = usable ? prev?.cores[i] : undefined;
      return p ? busy(c, p) : null;
    }),
    mem: mem ? pct(mem.total - mem.available, mem.total) : null,
    swap: mem && mem.swapTotal > 0 ? pct(mem.swapTotal - mem.swapFree, mem.swapTotal) : null,
    load1: cur.load?.[0] ?? null,
    read: rate((s) => sum(disks(s, diskNames), (d) => d.readBytes)),
    write: rate((s) => sum(disks(s, diskNames), (d) => d.writtenBytes)),
    rx: rate((s) => sum(nets(s, netNames), (n) => n.rx)),
    tx: rate((s) => sum(nets(s, netNames), (n) => n.tx)),
  };
}

/** Points no older than `HISTORY_MS` before the newest. */
export function trim(points: Point[]): Point[] {
  const end = points[points.length - 1]?.at ?? 0;
  const i = points.findIndex((p) => p.at >= end - HISTORY_MS);
  return i <= 0 ? points : points.slice(i);
}

export interface ServerMonitor {
  points: Point[];
  last: MetricsSample | null;
  inventory: ServerInventory | null;
  /** The last poll failed: why (the charts keep what they have). */
  error: string | null;
  inventoryError: string | null;
}

const EMPTY: ServerMonitor = Object.freeze({
  points: [],
  last: null,
  inventory: null,
  error: null,
  inventoryError: null,
}) as ServerMonitor;

export function monitorOf(s: { bySession: Record<string, ServerMonitor> }, id: string) {
  return s.bySession[id] ?? EMPTY;
}

interface MonitorState {
  bySession: Record<string, ServerMonitor>;
  /** One poll of the counters. */
  poll: (sessionId: string) => Promise<void>;
  pollInventory: (sessionId: string) => Promise<void>;
  forget: (sessionId: string) => void;
}

/**
 * The status bar's probe already keeps 15 minutes of CPU, memory, load and
 * network for the active tab (features/metrics): the Overview starts from
 * that instead of an empty chart.
 */
export function seedFrom(sessionId: string): Point[] {
  const samples = useMetrics.getState().bySession[sessionId]?.samples ?? [];
  return samples.map((s) => ({
    at: s.at,
    cpu: s.cpu,
    cores: [],
    mem: s.mem,
    swap: null,
    load1: s.load1,
    read: null,
    write: null,
    rx: s.rx,
    tx: s.tx,
  }));
}

export const useMonitor = create<MonitorState>((set, get) => {
  const patch = (id: string, f: (m: ServerMonitor) => ServerMonitor) =>
    set((s) => ({ bySession: { ...s.bySession, [id]: f(monitorOf(s, id)) } }));
  return {
    bySession: {},
    poll: async (sessionId) => {
      try {
        const sample = await serverApi.metrics(sessionId);
        patch(sessionId, (m) => {
          const base = m.points.length ? m.points : seedFrom(sessionId);
          const point = toPoint(sample, m.last);
          return { ...m, last: sample, points: trim([...base, point]), error: null };
        });
      } catch (e) {
        patch(sessionId, (m) => ({ ...m, error: describeError(e) }));
      }
    },
    pollInventory: async (sessionId) => {
      try {
        const inventory = await serverApi.inventory(sessionId);
        patch(sessionId, (m) => ({ ...m, inventory, inventoryError: null }));
      } catch (e) {
        patch(sessionId, (m) => ({ ...m, inventoryError: describeError(e) }));
      }
    },
    forget: (sessionId) => {
      if (!get().bySession[sessionId]) return;
      set((s) => {
        const rest = { ...s.bySession };
        delete rest[sessionId];
        return { bySession: rest };
      });
    },
  };
});

// ── s7d: on the shared scheduler ──
/**
 * Polls while mounted (the Overview is shown) and someone can see it: the
 * counters every `interval` ms, the inventory at its own (slower) interval
 * from Settings. One request of each at a time; nothing — not even a
 * timer — while the window is hidden or another view is in front.
 */
export function startPolling(sessionId: string, interval: number): () => void {
  /** Answers since start: the first gives no rates, so the second comes soon. */
  let samples = 0;
  const counters = startPoller({
    key: 'overview',
    interval: () => (samples === 1 ? BASELINE_MS : interval),
    run: async () => {
      await useMonitor.getState().poll(sessionId);
      if (monitorOf(useMonitor.getState(), sessionId).last) samples += 1;
    },
  });
  const inventory = startPoller({
    key: 'inventory',
    interval: () => monitorIntervalMs('inventory'),
    run: () => useMonitor.getState().pollInventory(sessionId),
  });
  return () => {
    counters.stop();
    inventory.stop();
  };
}
// ── end s7d ──
