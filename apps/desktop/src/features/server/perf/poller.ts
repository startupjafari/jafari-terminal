import { onPageActivity, pageActive } from './activity';

/**
 * The one scheduler every server monitor runs on (ТЗ §29): Overview
 * counters, Docker stats, the process table, network traffic, database
 * activity …
 *
 * - One request at a time: the next starts `interval` after the answer, so
 *   a slow server is never asked faster than it answers.
 * - Background (the default): nothing runs — not even a timer — while the
 *   window is hidden or minimised or shows another view; when it comes back
 *   an overdue poll runs at once, otherwise it keeps its rhythm.
 * - A failure waits `backoff` times longer before the next try.
 * - `stop()` clears the timer and ignores a late answer: nothing is left
 *   running after a section closes or its session ends.
 */
export interface PollOptions {
  /** Which monitor (statistics and tests). */
  key: string;
  /** One poll; a rejection counts as a failure. */
  run: () => Promise<unknown>;
  /** Ms until the next poll after an answer; null — paused (manual only). */
  interval: () => number | null;
  /** The interval is multiplied by this after a failure (1: same pace). */
  backoff?: number;
  /** Runs even while nobody can see it (default false: paused then). */
  essential?: boolean;
}

export interface Poller {
  /** Polls now (manual refresh); right after the one in flight, if any. */
  kick: () => void;
  /** The interval changed: re-plan the next poll. */
  reschedule: () => void;
  stop: () => void;
}

interface Live {
  key: string;
  timer: boolean;
  inFlight: boolean;
}

const live = new Set<Live>();
const runs: Record<string, number> = {};

/** What the scheduler is doing now (tests, the soak benchmark, diagnostics). */
export function pollerStats(): {
  pollers: number;
  timers: number;
  inFlight: number;
  runs: Record<string, number>;
} {
  let timers = 0;
  let inFlight = 0;
  for (const l of live) {
    if (l.timer) timers += 1;
    if (l.inFlight) inFlight += 1;
  }
  return { pollers: live.size, timers, inFlight, runs: { ...runs } };
}

export function resetPollerStats(): void {
  for (const k of Object.keys(runs)) delete runs[k];
}

export function startPoller(o: PollOptions): Poller {
  const state: Live = { key: o.key, timer: false, inFlight: false };
  live.add(state);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let failed = false;
  let again = false;
  const active = () => o.essential === true || pageActive();

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    state.timer = false;
  };

  const schedule = () => {
    clear();
    if (stopped || state.inFlight || !active()) return;
    const interval = o.interval();
    if (interval === null && lastAt !== Number.NEGATIVE_INFINITY) return;
    const wait = interval === null ? 0 : interval * (failed ? (o.backoff ?? 1) : 1);
    const delay = Math.max(0, lastAt + wait - Date.now());
    timer = setTimeout(() => void tick(), delay);
    state.timer = true;
  };

  const tick = async () => {
    clear();
    if (stopped) return;
    state.inFlight = true;
    runs[o.key] = (runs[o.key] ?? 0) + 1;
    try {
      await o.run();
      failed = false;
    } catch {
      failed = true;
    } finally {
      state.inFlight = false;
      lastAt = Date.now();
    }
    if (stopped) return;
    if (again) {
      again = false;
      void tick();
    } else schedule();
  };

  const unsubscribe = o.essential ? () => {} : onPageActivity(() => schedule());
  schedule();

  return {
    kick: () => {
      if (stopped) return;
      if (state.inFlight) {
        again = true;
        return;
      }
      void tick();
    },
    reschedule: schedule,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clear();
      unsubscribe();
      live.delete(state);
    },
  };
}
