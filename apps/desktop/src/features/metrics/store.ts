import { create } from 'zustand';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { api } from '../../ipc/api';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import { activePane, activeTab, type LayoutState } from '../workspace/layout';
import { isStale, STALE_MS } from './format';
// ── s7d ──
import { monitorIntervalMs } from '../server/perf/intervals';
// ── end s7d ──
import {
  comparable,
  MAX_RATE_GAP_MS,
  parseInfo,
  parseMetrics,
  parseTop,
  toSample,
  type HostInfo,
  type ProcessRow,
  type RawSample,
  type Sample,
} from './parse';

/**
 * Host metrics without an agent (ADR-0020): the active tab's SSH session is
 * probed every few seconds on its own exec channel (`session_host_probe`), the
 * shell is untouched. Only the active tab is probed, and nothing while the
 * window is hidden or minimised. The last snapshot of every server is kept
 * (localStorage) for the Домой page, which shows it with its age.
 *
 * This store is the one source of host metrics: the status bar chips, the
 * metric popover, the Домой cards and «Требуют внимания» all read what one
 * probe wrote. Every value carries the time it was measured (`Sample.at`,
 * `KnownHost.at`, `top.at`); `checkedAt` says when the host was last asked.
 */

export const POLL_MS = 4000;
/** History kept per session: 15 minutes. */
export const HISTORY_MS = 15 * 60 * 1000;
/**
 * After a probe without a usable predecessor (first one, or after a pause) the
 * next one comes this soon, so CPU and network show a value within a second
 * instead of «—» for a whole poll interval.
 */
export const BASELINE_MS = 1000;
/** A sample older than this is not «now» any more: one constant, in `format.ts`. */
export { STALE_MS };
/** An `info` probe that failed is asked again after this long (not every poll). */
export const INFO_RETRY_MS = 60_000;
/** At most this many servers are remembered for the Домой page (newest kept). */
export const MAX_KNOWN = 100;

export interface HostMetrics {
  /** Newest last; at most `HISTORY_MS` back. */
  samples: Sample[];
  /** Counters of the previous probe (CPU and network rates). */
  raw: RawSample | null;
  info: HostInfo | null;
  /** One network round trip (exec channel open), ms. */
  rttMs: number | null;
  /** The last probe failed (host busy, channel refused): chips show «—». */
  failed: boolean;
  /** When the last probe ended, successful or not (ms since epoch). */
  checkedAt: number | null;
  top: { at: number; rows: ProcessRow[] } | null;
}

/** What the Домой page knows about a server it is not connected to now. */
export interface KnownHost {
  at: number;
  sample: Sample | null;
  info: HostInfo | null;
}

interface MetricsState {
  bySession: Record<string, HostMetrics>;
  /** Last known per profile id (persisted). */
  byProfile: Record<string, KnownHost>;
  /** The session being probed now, or null. */
  target: string | null;
  /** Loads the five busiest processes of `sessionId` (the chip popover). */
  loadTop: (sessionId: string) => Promise<void>;
}

export const KNOWN_KEY = 'jafari-terminal.metrics.known';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What may be kept in localStorage for one server: the chip numbers and the
 * `info` strings, nothing else (no process list — command lines can hold
 * secrets —, no raw counters). Anything malformed is dropped.
 */
function cleanKnown(v: unknown): KnownHost | null {
  if (!isObject(v) || typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
  const sample = isObject(v.sample) && typeof v.sample.at === 'number' ? v.sample : null;
  const info = isObject(v.info) ? v.info : null;
  return {
    at: v.at,
    sample: sample as Sample | null,
    info: info
      ? {
          os: typeof info.os === 'string' ? info.os : null,
          kernel: typeof info.kernel === 'string' ? info.kernel : null,
          cpus: typeof info.cpus === 'number' ? info.cpus : null,
          shell: typeof info.shell === 'string' ? info.shell : null,
          updates:
            isObject(info.updates) &&
            typeof info.updates.total === 'number' &&
            typeof info.updates.security === 'number'
              ? { total: info.updates.total, security: info.updates.security }
              : null,
          hostname: typeof info.hostname === 'string' ? info.hostname : null,
        }
      : null,
  };
}

/** Valid entries only, the `MAX_KNOWN` newest. */
export function boundKnown(known: Record<string, unknown>): Record<string, KnownHost> {
  const entries = Object.entries(known)
    .map(([id, v]) => [id, cleanKnown(v)] as const)
    .filter((e): e is readonly [string, KnownHost] => e[1] !== null)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_KNOWN);
  return Object.fromEntries(entries);
}

function loadKnown(): Record<string, KnownHost> {
  try {
    const v = localStorage.getItem(KNOWN_KEY);
    const parsed = v ? (JSON.parse(v) as unknown) : null;
    return isObject(parsed) ? boundKnown(parsed) : {};
  } catch {
    return {};
  }
}

/**
 * The Домой cache is written at most this often while a session is probed:
 * every probe (4 s) changes it, and a write each time kept the WebView's
 * storage busy for nothing — the page in memory has the live numbers, the
 * cache only has to survive a restart, and it carries the time of every
 * snapshot. The first snapshot of a run and a forgotten server are written
 * within `SAVE_SOON_MS`; a hidden or closing window writes at once.
 */
export const SAVE_EVERY_MS = 60_000;
export const SAVE_SOON_MS = 1000;

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let unsaved: Record<string, KnownHost> | null = null;
let lastSaved: number | null = null;

function writeKnown() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!unsaved) return;
  const known = unsaved;
  unsaved = null;
  lastSaved = Date.now();
  try {
    localStorage.setItem(KNOWN_KEY, JSON.stringify(boundKnown(known)));
  } catch {
    // Storage full or unavailable: the Домой page shows less, nothing breaks.
  }
}

/** Remembers `known` for the next start; `soon`: a server was forgotten. */
function saveKnown(known: Record<string, KnownHost>, soon = false) {
  unsaved = known;
  const wait =
    soon || lastSaved === null
      ? SAVE_SOON_MS
      : Math.max(SAVE_SOON_MS, lastSaved + SAVE_EVERY_MS - Date.now());
  // A write already planned for earlier takes the newest value with it.
  if (saveTimer !== undefined && !soon) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeKnown, wait);
}

if (typeof window !== 'undefined') {
  // Minimised, hidden or closing: nothing more to wait for.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) writeKnown();
  });
  window.addEventListener('pagehide', writeKnown);
}

const EMPTY_METRICS: HostMetrics = {
  samples: [],
  raw: null,
  info: null,
  rttMs: null,
  failed: false,
  checkedAt: null,
  top: null,
};

/** The session is still known to the UI (it may have closed while a probe ran). */
const alive = (sessionId: string) => !!useSessions.getState().sessions[sessionId];

/** Sessions with a `top` probe in flight: one at a time per session. */
const topInFlight = new Set<string>();

export const useMetrics = create<MetricsState>((set, get) => ({
  bySession: {},
  byProfile: loadKnown(),
  target: null,
  loadTop: async (sessionId) => {
    if (topInFlight.has(sessionId)) return;
    topInFlight.add(sessionId);
    try {
      const probe = await api.sessionHostProbe(sessionId, 'top');
      // Closed meanwhile: do not bring its entry back.
      if (!alive(sessionId)) return;
      const rows = parseTop(probe.output);
      const cur = get().bySession[sessionId] ?? EMPTY_METRICS;
      set({
        bySession: { ...get().bySession, [sessionId]: { ...cur, top: { at: Date.now(), rows } } },
      });
    } catch {
      // No `ps` or the session went away: the popover shows «—».
    } finally {
      topInFlight.delete(sessionId);
    }
  },
}));

/** The newest sample of a session, or null. */
export function latest(m: HostMetrics | undefined): Sample | null {
  return m?.samples[m.samples.length - 1] ?? null;
}

/**
 * The newest sample if it is current (younger than `STALE_MS` and the last
 * probe did not fail), else null — for places that must not present old
 * numbers as live.
 */
export function freshSample(m: HostMetrics | undefined, now = Date.now()): Sample | null {
  const s = latest(m);
  return s && !m?.failed && !isStale(s.at, now) ? s : null;
}

/** The profile id behind an SSH session, or null (local shells, unknown ids). */
export function profileOf(sessionId: string): string | null {
  const kind = useSessions.getState().sessions[sessionId]?.kind;
  return kind?.type === 'ssh' ? kind.profileId : null;
}

/** The session the active tab shows: an SFTP tab's, or the focused pane's. */
export function activeTabSession(layout: LayoutState): string | null {
  const tab = activeTab(layout);
  if (tab?.kind === 'sftp') return tab.sessionId;
  return activePane(layout)?.sessionId ?? null;
}

/** The session the status bar should probe now, or null. */
function wantedTarget(): string | null {
  if (useUi.getState().view !== 'terminals') return null;
  const id = activeTabSession(useLayout.getState().layout);
  if (!id) return null;
  const s = useSessions.getState().sessions[id];
  return s?.kind.type === 'ssh' && s.state === 'connected' ? id : null;
}

async function minimised(): Promise<boolean> {
  if (typeof document !== 'undefined' && document.hidden) return true;
  try {
    return await getCurrentWindow().isMinimized();
  } catch {
    return false;
  }
}

/**
 * When each session's `info` probe last failed (absent: never asked, or it
 * succeeded). Asked once per session; a failure is retried after
 * `INFO_RETRY_MS`, not on every poll.
 */
const infoFailedAt = new Map<string, number>();
const infoAsked = new Set<string>();

/** The session's entry as it is now (a `loadTop` may have landed meanwhile). */
const entry = (sessionId: string): HostMetrics =>
  useMetrics.getState().bySession[sessionId] ?? EMPTY_METRICS;

/**
 * Whether the server's snapshot may be remembered: it still exists (a session
 * can outlive its deleted profile). Before the list has loaded, assume yes.
 */
function profileKept(profileId: string): boolean {
  const p = useProfiles.getState();
  return !p.loaded || p.profiles.some((x) => x.id === profileId);
}

/** Forgets everything probed for a session (it closed). */
function forgetSession(sessionId: string) {
  infoAsked.delete(sessionId);
  infoFailedAt.delete(sessionId);
  topInFlight.delete(sessionId);
}

/**
 * Asks the session's `info` once (OS, CPU count, host name); a failure is
 * retried after `INFO_RETRY_MS`. Returns what is known now.
 */
async function askInfo(sessionId: string): Promise<HostInfo | null> {
  let info = entry(sessionId).info;
  const failedAt = infoFailedAt.get(sessionId);
  const ask =
    !info &&
    (!infoAsked.has(sessionId) ||
      (failedAt !== undefined && Date.now() - failedAt >= INFO_RETRY_MS));
  if (ask) {
    infoAsked.add(sessionId);
    try {
      info = parseInfo((await api.sessionHostProbe(sessionId, 'info')).output);
      infoFailedAt.delete(sessionId);
    } catch {
      info = null;
      if (alive(sessionId)) infoFailedAt.set(sessionId, Date.now());
    }
  }
  return info;
}

/**
 * Appends a measured sample to the session's history (and the server's
 * remembered snapshot for the Домой page). `patch` carries what else the
 * measurement brought (counters, info, round trip).
 */
function record(sessionId: string, sample: Sample, patch: Partial<HostMetrics>) {
  const cur = entry(sessionId);
  const from = sample.at - HISTORY_MS;
  const samples = [...cur.samples.filter((s) => s.at >= from), sample];
  const next: HostMetrics = {
    ...cur,
    ...patch,
    samples,
    failed: false,
    checkedAt: sample.at,
  };
  const bySession = { ...useMetrics.getState().bySession, [sessionId]: next };
  const profileId = profileOf(sessionId);
  if (profileId && profileKept(profileId)) {
    // A probe without a rate (the first one) keeps the server's previous
    // CPU/network — but only from moments ago (another tab on the same
    // server, a quick reconnect), never last week's value as «now».
    const prev = useMetrics.getState().byProfile[profileId]?.sample;
    const recent = prev && sample.at - prev.at <= MAX_RATE_GAP_MS;
    const merged: Sample =
      sample.cpu === null && recent
        ? { ...sample, cpu: prev.cpu, rx: prev.rx, tx: prev.tx }
        : sample;
    const byProfile = {
      ...useMetrics.getState().byProfile,
      [profileId]: { at: sample.at, sample: merged, info: next.info },
    };
    useMetrics.setState({ bySession, byProfile });
    saveKnown(byProfile);
  } else {
    useMetrics.setState({ bySession });
  }
}

/**
 * Probes `sessionId` once. Returns true when the sample had no usable
 * predecessor, so CPU/network rates need another probe soon (`BASELINE_MS`).
 */
async function probeOnce(sessionId: string): Promise<boolean> {
  const info = await askInfo(sessionId);
  try {
    const probe = await api.sessionHostProbe(sessionId, 'metrics');
    // The session ended while the probe ran: nothing to keep.
    if (!alive(sessionId)) return false;
    const cur = entry(sessionId);
    const raw = parseMetrics(probe.output, Date.now());
    const sample = toSample(raw, cur.raw);
    record(sessionId, sample, { raw, info: info ?? cur.info, rttMs: probe.rttMs });
    return raw.cpu !== null && !comparable(raw, cur.raw);
  } catch {
    // Busy host, refused channel, session gone: chips show «—», nothing logged.
    if (!alive(sessionId)) return false;
    const bySession = {
      ...useMetrics.getState().bySession,
      [sessionId]: { ...entry(sessionId), info, failed: true, checkedAt: Date.now() },
    };
    useMetrics.setState({ bySession });
    return false;
  }
}

/** `info` only (a feed brings the numbers): stored when it is new. */
async function askInfoInto(sessionId: string): Promise<void> {
  const had = entry(sessionId).info;
  const info = await askInfo(sessionId);
  if (!info || had || !alive(sessionId)) return;
  const bySession = {
    ...useMetrics.getState().bySession,
    [sessionId]: { ...entry(sessionId), info },
  };
  useMetrics.setState({ bySession });
}

// ── ui3-monitoring: one collection per session (ТЗ §11, §37) ──
/**
 * Another collector of the same host: the Overview polls the session's
 * counters over the remote engine anyway. While one is attached and
 * answering, the status bar takes its samples from it (`ingestSample`)
 * instead of opening its own exec channel — one collection per session, not
 * two. Ref-counted; a failing feed hands the work back to the status bar's
 * own probe until it answers again.
 */
const feeds = new Map<string, { refs: number; failed: boolean }>();
const feedListeners = new Set<() => void>();
const feedChanged = () => feedListeners.forEach((f) => f());

/** Attaches a feed of `sessionId`; returns the detach function (idempotent). */
export function attachFeed(sessionId: string): () => void {
  const f = feeds.get(sessionId) ?? { refs: 0, failed: false };
  f.refs += 1;
  feeds.set(sessionId, f);
  feedChanged();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const cur = feeds.get(sessionId);
    if (!cur) return;
    cur.refs -= 1;
    if (cur.refs <= 0) feeds.delete(sessionId);
    feedChanged();
  };
}

/** The feed of `sessionId` failed (or answered again). */
export function setFeedFailed(sessionId: string, failed: boolean): void {
  const f = feeds.get(sessionId);
  if (!f || f.failed === failed) return;
  f.failed = failed;
  feedChanged();
}

/** Whether `sessionId` is measured by a working feed (the status bar does not probe it). */
export function feeding(sessionId: string): boolean {
  const f = feeds.get(sessionId);
  return !!f && !f.failed;
}

/**
 * A sample measured by a feed. Ignored when no working feed is attached
 * (a late answer after the view closed) or the session is gone. A first
 * sample without rates is skipped while a fresh one is on screen: the chips
 * would blink «—» for a second.
 */
export function ingestSample(sessionId: string, sample: Sample): void {
  if (!alive(sessionId) || !feeding(sessionId)) return;
  const cur = entry(sessionId);
  const prev = cur.samples[cur.samples.length - 1];
  if (sample.cpu === null && prev && !cur.failed && !isStale(prev.at, sample.at)) return;
  record(sessionId, sample, {});
}

/** For tests. */
export function resetFeeds(): void {
  feeds.clear();
}
// ── end ui3-monitoring ──

/**
 * Starts probing the active tab's SSH session; returns the stop function.
 * Called once per main window (`App`).
 */
export function startMetricsPolling(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  /** Asked to run while a probe was in flight: run again right after it. */
  let again = false;
  let stopped = false;

  const tick = async () => {
    timer = undefined;
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    let soon = false;
    try {
      const target = wantedTarget();
      if (useMetrics.getState().target !== target) useMetrics.setState({ target });
      if (target && !(await minimised())) {
        // ── ui3-monitoring: the Overview measures this session already ──
        if (feeding(target)) await askInfoInto(target);
        else soon = await probeOnce(target);
        // ── end ui3-monitoring ──
      }
    } finally {
      running = false;
    }
    if (stopped) return;
    if (again) {
      again = false;
      void tick();
    } else {
      // ── s7d: interval from Settings → Мониторинг (POLL_MS by default) ──
      timer = setTimeout(() => void tick(), soon ? BASELINE_MS : monitorIntervalMs('statusBar'));
      // ── end s7d ──
    }
  };

  /** Probe now (the target changed, the window came back). */
  const kick = () => {
    clearTimeout(timer);
    void tick();
  };
  const retarget = () => {
    if (useMetrics.getState().target !== wantedTarget()) kick();
  };
  const onVisible = () => {
    if (!document.hidden) kick();
  };

  // Sessions that ended take their history with them.
  const unSessions = useSessions.subscribe((s, prev) => {
    if (s.sessions !== prev.sessions) {
      const gone = Object.keys(useMetrics.getState().bySession).filter((id) => !s.sessions[id]);
      for (const id of Object.keys(prev.sessions)) if (!s.sessions[id]) forgetSession(id);
      if (gone.length) {
        const bySession = { ...useMetrics.getState().bySession };
        for (const id of gone) delete bySession[id];
        useMetrics.setState({ bySession });
      }
    }
    retarget();
  });
  // A deleted server takes its remembered snapshot (host name, OS) with it.
  const unProfiles = useProfiles.subscribe((s, prev) => {
    if (s.profiles === prev.profiles) return;
    const ids = new Set(s.profiles.map((p) => p.id));
    const removed = prev.profiles.filter((p) => !ids.has(p.id)).map((p) => p.id);
    const known = useMetrics.getState().byProfile;
    if (!removed.some((id) => id in known)) return;
    const byProfile = { ...known };
    for (const id of removed) delete byProfile[id];
    useMetrics.setState({ byProfile });
    saveKnown(byProfile, true);
  });
  const unLayout = useLayout.subscribe((s, prev) => {
    if (s.layout !== prev.layout) retarget();
  });
  const unUi = useUi.subscribe((s, prev) => {
    if (s.view !== prev.view) retarget();
  });
  document.addEventListener('visibilitychange', onVisible);
  // ── ui3-monitoring: a feed came or went — probe (or stop probing) now ──
  feedListeners.add(kick);
  // ── end ui3-monitoring ──
  void tick();

  return () => {
    stopped = true;
    clearTimeout(timer);
    unSessions();
    unProfiles();
    unLayout();
    unUi();
    document.removeEventListener('visibilitychange', onVisible);
    feedListeners.delete(kick);
  };
}
