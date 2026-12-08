import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogQuery, SessionInfo, StreamEvent } from '@jafari-terminal/shared-types';

import { useSessions } from '../../../stores/sessions';
import { useSudoStore } from '../sudo';

interface Opened {
  sessionId: string;
  query: LogQuery;
  emit: (e: StreamEvent) => void;
  stopped: boolean;
}
const opened: Opened[] = [];

vi.mock('./api', () => ({
  openStream: (sessionId: string, query: LogQuery, onEvent: (e: StreamEvent) => void) => {
    const o: Opened = { sessionId, query, emit: onEvent, stopped: false };
    opened.push(o);
    return Promise.resolve({ id: `st${opened.length}`, stop: () => (o.stopped = true) });
  },
  logsApi: {},
}));

const { useLogs } = await import('./store');

const SESSION: SessionInfo = {
  id: 's1',
  kind: {
    type: 'ssh',
    profileId: 'p1',
    profileName: 'web',
    host: 'web1',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  title: 'web',
  state: 'connected',
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
};

const lines = (...texts: string[]): StreamEvent => ({
  type: 'lines',
  lines: texts.map((text, i) => ({
    seq: i,
    ts: null,
    level: null,
    source: null,
    text,
    err: false,
    truncated: false,
  })),
});

const spec = (title = 'syslog') => ({
  source: { type: 'file' as const, path: '/var/log/syslog' },
  title,
  tail: 500,
  follow: true,
  since: null,
  until: null,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('log tabs and streams', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    opened.length = 0;
    useSessions.setState({ sessions: { s1: SESSION } });
    useLogs.setState({ tabs: {}, order: {}, active: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens a stream with the session sudo choice and fills the buffer', async () => {
    useSudoStore.getState().set('s1', { mode: 'nonInteractive' });
    const id = useLogs.getState().open('s1', spec());
    await flush();
    expect(opened[0]!.query).toMatchObject({
      source: { type: 'file', path: '/var/log/syslog' },
      tail: 500,
      follow: true,
      sudo: { mode: 'nonInteractive' },
    });
    act(() => opened[0]!.emit(lines('one', 'two')));
    const tab = useLogs.getState().tabs[id]!;
    expect(tab.buffer.lines.map((l) => l.text)).toEqual(['one', 'two']);
    expect(tab.streams[0]!.status).toBe('live');
    // The version bump that re-renders the view is throttled.
    const v = useLogs.getState().tabs[id]!.version;
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(useLogs.getState().tabs[id]!.version).toBeGreaterThan(v);
    useSudoStore.getState().drop('s1');
  });

  it('notes dropped lines and the end of a stream', async () => {
    const id = useLogs.getState().open('s1', spec());
    await flush();
    act(() => opened[0]!.emit({ type: 'dropped', lines: 1200, bytes: 99, reason: 'rate' }));
    act(() =>
      opened[0]!.emit({
        type: 'end',
        exitCode: 1,
        cancelled: false,
        error: { code: 'remote.permission_denied', message: 'tail: Permission denied' },
      }),
    );
    const tab = useLogs.getState().tabs[id]!;
    expect(tab.streams[0]).toMatchObject({
      status: 'failed',
      dropped: 1200,
      errorCode: 'remote.permission_denied',
    });
    expect(tab.buffer.lines.map((l) => l.text).join('\n')).toMatch(/1200[\s\S]*Permission denied/);
  });

  it('merges a second source into a tab and stops everything on close', async () => {
    const id = useLogs.getState().open('s1', spec('a'));
    useLogs.getState().addSource(id, spec('b'));
    await flush();
    const tab = useLogs.getState().tabs[id]!;
    expect(tab.sources).toHaveLength(2);
    expect(tab.buffer.merge).toBe(true);
    expect(tab.title).toBe('a + b');
    useLogs.getState().close(id);
    expect(opened.every((o) => o.stopped)).toBe(true);
    expect(useLogs.getState().tabs[id]).toBeUndefined();
    expect(useLogs.getState().order.s1).toEqual([]);
  });

  it('ignores frames of a stream that was restarted', async () => {
    const id = useLogs.getState().open('s1', spec());
    await flush();
    useLogs.getState().restart(id);
    await flush();
    act(() => opened[0]!.emit(lines('stale')));
    act(() => opened[1]!.emit(lines('fresh')));
    expect(useLogs.getState().tabs[id]!.buffer.lines.map((l) => l.text)).toEqual(['fresh']);
    expect(opened[0]!.stopped).toBe(true);
  });

  it('resumes a lost stream after a reconnect, without history', async () => {
    const id = useLogs.getState().open('s1', spec());
    await flush();
    act(() =>
      opened[0]!.emit({
        type: 'end',
        exitCode: null,
        cancelled: false,
        error: { code: 'remote.stream_lost', message: 'lost' },
      }),
    );
    act(() => useSessions.setState({ sessions: { s1: { ...SESSION, state: 'reconnecting' } } }));
    act(() => useSessions.setState({ sessions: { s1: { ...SESSION, state: 'connected' } } }));
    await flush();
    expect(opened).toHaveLength(2);
    expect(opened[1]!.query.tail).toBe(0);
    expect(useLogs.getState().tabs[id]!.buffer.lines.some((l) => l.note)).toBe(true);
  });

  it('closes the tabs of a session that went away', async () => {
    const id = useLogs.getState().open('s1', spec());
    await flush();
    act(() => useSessions.setState({ sessions: {} }));
    expect(useLogs.getState().tabs[id]).toBeUndefined();
    expect(opened[0]!.stopped).toBe(true);
  });
});
