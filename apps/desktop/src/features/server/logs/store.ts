import { create } from 'zustand';
import type { LogSource, StreamEvent, TimeSpec } from '@jafari-terminal/shared-types';

import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { useSessions } from '../../../stores/sessions';
// ── s7a: links ──
import { openServerSection } from '../navigate';
// ── end s7a ──
import { sudoOf, useSudo } from '../sudo';
import { openStream, type StreamHandle } from './api';
import { LogBuffer } from './buffer';

/** One source of a tab and how it is read. */
export interface SourceSpec {
  source: LogSource;
  title: string;
  /** Lines of history first. */
  tail: number;
  follow: boolean;
  since: TimeSpec | null;
  until: TimeSpec | null;
}

export type StreamStatus = 'starting' | 'live' | 'done' | 'stopped' | 'failed';

export interface StreamState {
  status: StreamStatus;
  error: string | null;
  errorCode: string | null;
  /** Lines the core skipped (rate cap, backlog). */
  dropped: number;
}

export interface LogTab {
  id: string;
  sessionId: string;
  title: string;
  sources: SourceSpec[];
  streams: StreamState[];
  buffer: LogBuffer;
  /** Bumped when the buffer changed (throttled). */
  version: number;
}

interface LogsState {
  tabs: Record<string, LogTab>;
  /** Tab order per session. */
  order: Record<string, string[]>;
  active: Record<string, string | undefined>;
  open: (sessionId: string, spec: SourceSpec) => string;
  /** Adds a source to a tab: its lines merge in by time. */
  addSource: (tabId: string, spec: SourceSpec) => void;
  close: (tabId: string) => void;
  setActive: (sessionId: string, tabId: string) => void;
  /** Stops every stream of the tab (what was read stays). */
  stop: (tabId: string) => void;
  /** Reads the tab's sources again from scratch. */
  restart: (tabId: string) => void;
  clear: (tabId: string) => void;
  /** Follows source `i` again after a reconnect (no history: it was read). */
  resume: (tabId: string, i: number) => void;
}

/** Running streams, outside the store: handles are not state. */
const handles = new Map<string, (StreamHandle | null)[]>();
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** How often a busy stream re-renders the viewer. */
const FLUSH_MS = 150;

let nextId = 0;

export const useLogs = create<LogsState>((set, get) => {
  const patchStream = (tabId: string, i: number, patch: Partial<StreamState>) =>
    set((s) => {
      const tab = s.tabs[tabId];
      if (!tab) return s;
      const streams = tab.streams.map((x, k) => (k === i ? { ...x, ...patch } : x));
      return { tabs: { ...s.tabs, [tabId]: { ...tab, streams, version: tab.version + 1 } } };
    });

  const bump = (tabId: string) => {
    if (flushTimers.has(tabId)) return;
    flushTimers.set(
      tabId,
      setTimeout(() => {
        flushTimers.delete(tabId);
        set((s) => {
          const tab = s.tabs[tabId];
          return tab ? { tabs: { ...s.tabs, [tabId]: { ...tab, version: tab.version + 1 } } } : s;
        });
      }, FLUSH_MS),
    );
  };

  /** Which start of a stream is current: a stale stream's late frames are ignored. */
  const generation = new Map<string, number>();

  const onEvent = (tabId: string, i: number, gen: number, e: StreamEvent) => {
    const tab = get().tabs[tabId];
    if (!tab || generation.get(`${tabId}:${i}`) !== gen) return;
    const now = Date.now();
    switch (e.type) {
      case 'lines':
        tab.buffer.push(i, e.lines, now);
        if (tab.streams[i]?.status === 'starting') patchStream(tabId, i, { status: 'live' });
        bump(tabId);
        break;
      case 'dropped':
        tab.buffer.note(
          i,
          e.reason === 'rate'
            ? t('logs.droppedRate', { n: e.lines })
            : t('logs.droppedBacklog', { n: e.lines }),
          'warn',
          now,
        );
        patchStream(tabId, i, { dropped: (tab.streams[i]?.dropped ?? 0) + e.lines });
        break;
      case 'end': {
        const failed = !!e.error;
        if (failed)
          tab.buffer.note(i, `${t('logs.streamFailed')}: ${e.error!.message}`, 'error', now);
        else if (tab.sources[i]?.follow && !e.cancelled)
          tab.buffer.note(i, t('logs.streamEnded'), null, now);
        handles.get(tabId)?.splice(i, 1, null);
        patchStream(tabId, i, {
          status: failed ? 'failed' : e.cancelled ? 'stopped' : 'done',
          error: e.error?.message ?? null,
          errorCode: e.error?.code ?? null,
        });
        break;
      }
    }
  };

  const start = (tabId: string, i: number, override?: Partial<SourceSpec>) => {
    const tab = get().tabs[tabId];
    const spec = tab?.sources[i];
    if (!tab || !spec) return;
    const key = `${tabId}:${i}`;
    const gen = (generation.get(key) ?? 0) + 1;
    generation.set(key, gen);
    const q = { ...spec, ...override };
    patchStream(tabId, i, { status: 'starting', error: null, errorCode: null });
    openStream(
      tab.sessionId,
      {
        source: q.source,
        tail: q.tail,
        follow: q.follow,
        since: q.since,
        until: q.until,
        sudo: sudoOf(useSudo.getState(), tab.sessionId),
      },
      (e) => onEvent(tabId, i, gen, e),
    ).then(
      (h) => {
        const list = handles.get(tabId) ?? [];
        // Closed meanwhile, or restarted: stop this one.
        if (!get().tabs[tabId] || generation.get(key) !== gen) {
          h.stop();
          return;
        }
        list[i] = h;
        handles.set(tabId, list);
      },
      (err: unknown) => {
        if (generation.get(key) !== gen) return;
        const e = toIpcError(err);
        get().tabs[tabId]?.buffer.note(
          i,
          `${t('logs.streamFailed')}: ${describeError(e)}`,
          'error',
          Date.now(),
        );
        patchStream(tabId, i, { status: 'failed', error: describeError(e), errorCode: e.code });
      },
    );
  };

  const stopAll = (tabId: string) => {
    for (const h of handles.get(tabId) ?? []) h?.stop();
    handles.delete(tabId);
  };

  return {
    tabs: {},
    order: {},
    active: {},
    open: (sessionId, spec) => {
      nextId += 1;
      const id = `log${nextId}`;
      const tab: LogTab = {
        id,
        sessionId,
        title: spec.title,
        sources: [spec],
        streams: [{ status: 'starting', error: null, errorCode: null, dropped: 0 }],
        buffer: new LogBuffer(false),
        version: 0,
      };
      set((s) => ({
        tabs: { ...s.tabs, [id]: tab },
        order: { ...s.order, [sessionId]: [...(s.order[sessionId] ?? []), id] },
        active: { ...s.active, [sessionId]: id },
      }));
      start(id, 0);
      return id;
    },
    addSource: (tabId, spec) => {
      const tab = get().tabs[tabId];
      if (!tab) return;
      // From now on lines are kept in time order.
      const buffer = new LogBuffer(true);
      buffer.lines = tab.buffer.lines;
      buffer.chars = tab.buffer.chars;
      buffer.evicted = tab.buffer.evicted;
      set((s) => ({
        tabs: {
          ...s.tabs,
          [tabId]: {
            ...tab,
            title: `${tab.title} + ${spec.title}`,
            sources: [...tab.sources, spec],
            streams: [
              ...tab.streams,
              { status: 'starting', error: null, errorCode: null, dropped: 0 },
            ],
            buffer,
            version: tab.version + 1,
          },
        },
      }));
      start(tabId, tab.sources.length);
    },
    close: (tabId) => {
      const tab = get().tabs[tabId];
      if (!tab) return;
      stopAll(tabId);
      clearTimeout(flushTimers.get(tabId));
      flushTimers.delete(tabId);
      set((s) => {
        const tabs = { ...s.tabs };
        delete tabs[tabId];
        const order = (s.order[tab.sessionId] ?? []).filter((x) => x !== tabId);
        const active =
          s.active[tab.sessionId] === tabId ? order[order.length - 1] : s.active[tab.sessionId];
        return {
          tabs,
          order: { ...s.order, [tab.sessionId]: order },
          active: { ...s.active, [tab.sessionId]: active },
        };
      });
    },
    setActive: (sessionId, tabId) => set((s) => ({ active: { ...s.active, [sessionId]: tabId } })),
    stop: (tabId) => stopAll(tabId),
    restart: (tabId) => {
      const tab = get().tabs[tabId];
      if (!tab) return;
      stopAll(tabId);
      tab.buffer.clear();
      tab.sources.forEach((_, i) => start(tabId, i));
    },
    clear: (tabId) => {
      const tab = get().tabs[tabId];
      if (!tab) return;
      tab.buffer.clear();
      bump(tabId);
    },
    resume: (tabId, i) => start(tabId, i, { tail: 0, since: null }),
  };
});

/** Streams that ended because the connection dropped: resumed after a reconnect. */
const LOST = new Set(['remote.stream_lost', 'ssh.disconnected', 'exec.not_connected']);

let lastStates: Record<string, string> = {};
useSessions.subscribe((s) => {
  const prev = lastStates;
  lastStates = Object.fromEntries(Object.entries(s.sessions).map(([id, x]) => [id, x.state]));
  const logs = useLogs.getState();
  for (const tab of Object.values(logs.tabs)) {
    const state = lastStates[tab.sessionId];
    if (!state) {
      // The session closed: so do its log tabs.
      logs.close(tab.id);
      continue;
    }
    if (state === 'connected' && prev[tab.sessionId] && prev[tab.sessionId] !== 'connected') {
      tab.streams.forEach((st, i) => {
        if (
          st.status === 'failed' &&
          st.errorCode &&
          LOST.has(st.errorCode) &&
          tab.sources[i]?.follow
        ) {
          tab.buffer.note(i, t('logs.resumed'), 'warn', Date.now());
          logs.resume(tab.id, i);
        }
      });
    }
  }
});

/**
 * Opens `source` in a new Log Viewer tab of `sessionId` and shows the Log
 * Viewer in terminal tab `tabId` (Docker «Журнал», Compose «Общий журнал»).
 */
export function openLogs(tabId: string, sessionId: string, source: LogSource, title: string) {
  // ── s7a: links ── (the section is shown through the navigation contract)
  openLogTab(sessionId, source, title);
  openServerSection(tabId, { section: 'logs' });
  // ── end s7a ──
}

// ── s7a: links ──
/**
 * Shows `source` in the Log Viewer of `sessionId`: the tab already following
 * exactly this source when there is one (a second click on «Журнал» does not
 * start a second stream), else a new tab with 500 lines of history, live.
 */
export function openLogTab(sessionId: string, source: LogSource, title: string): string {
  const logs = useLogs.getState();
  const key = sourceKey(source);
  const existing = (logs.order[sessionId] ?? [])
    .map((id) => logs.tabs[id])
    .find(
      (tab) =>
        tab &&
        tab.sources.length === 1 &&
        sourceKey(tab.sources[0]!.source) === key &&
        (tab.streams[0]?.status === 'live' || tab.streams[0]?.status === 'starting'),
    );
  if (existing) {
    logs.setActive(sessionId, existing.id);
    return existing.id;
  }
  return logs.open(sessionId, {
    source,
    title,
    tail: 500,
    follow: true,
    since: null,
    until: null,
  });
}

/** One string per source, whatever the key order and absent optionals. */
function sourceKey(src: LogSource): string {
  return JSON.stringify(
    Object.entries(src)
      .filter(([, v]) => v !== undefined && v !== null)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
// ── end s7a ──
