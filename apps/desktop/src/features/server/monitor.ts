import { create } from 'zustand';
import type { MetricsSample, ServerInventory } from '@jafari-terminal/shared-types';

import { describeError } from '../../ipc/errors';
import { serverApi } from '../../ipc/server';
import { useMetrics } from '../metrics/store';

/**
 * The Overview's live data (ТЗ §4): polled over the remote engine while the
 * Overview is shown, kept per connection for an hour. Rates (CPU, disk,
 * network) come from two successive counter samples — the core parses, this
 * module only subtracts.
 */

/** Poll intervals the user can choose, ms. */
export const INTERVALS = [2000, 5000, 10_000, 30_000] as const;
export const DEFAULT_INTERVAL = 5000;
/** After a first sample (no rates yet) the next one comes this soon. */
export const BASELINE_MS = 1000;
/** The inventory (mounts, users, services) changes slowly. */
export const INVENTORY_MS = 30_000;
/** History kept per connection. */
export const HISTORY_MS = 60 * 60 * 1000;
/** Two samples further apart than this give no rate (a pause, a sleep). */
export const MAX_RATE_GAP_MS = 90_000;
const INTERVAL_KEY = 'jafari-terminal.server.overviewInterval';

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

function readInterval(): number {
  try {
    const v = Number(localStorage.getItem(INTERVAL_KEY));
    return (INTERVALS as readonly number[]).includes(v) ? v : DEFAULT_INTERVAL;
  } catch {
    return DEFAULT_INTERVAL;
  }
}

interface MonitorState {
  bySession: Record<string, ServerMonitor>;
  interval: number;
  setInterval: (ms: number) => void;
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
    interval: readInterval(),
    setInterval: (ms) => {
      set({ interval: ms });
      try {
        localStorage.setItem(INTERVAL_KEY, String(ms));
      } catch {
        // Storage unavailable: the interval lasts for this run.
      }
    },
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

/**
 * Polls while mounted (the Overview is shown) and the window is visible:
 * the counters every `interval`, the inventory every `INVENTORY_MS`. One
 * request at a time; nothing while the window is hidden.
 */
export function startPolling(sessionId: string, interval: number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastInventory = 0;
  let first = true;
  const tick = async () => {
    if (stopped) return;
    if (typeof document === 'undefined' || !document.hidden) {
      const store = useMonitor.getState();
      const jobs = [store.poll(sessionId)];
      if (Date.now() - lastInventory >= INVENTORY_MS) {
        lastInventory = Date.now();
        jobs.push(store.pollInventory(sessionId));
      }
      await Promise.all(jobs);
    }
    // The first sample gives no rates: the second comes a second later.
    const baseline = first && !!monitorOf(useMonitor.getState(), sessionId).last;
    if (baseline) first = false;
    if (!stopped) timer = setTimeout(() => void tick(), baseline ? BASELINE_MS : interval);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
