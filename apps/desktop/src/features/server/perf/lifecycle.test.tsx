import { act, render, screen } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { useSessions } from '../../../stores/sessions';
import { useUi } from '../../../stores/ui';
import { fakeCapabilities } from '../../../test/fakeCore';
import { isStale, useCapabilities } from '../capabilities';
import { usePageActivity } from './activity';
import { cached, cachedKeys, invalidate } from './cache';
import { pollerStats, resetPollerStats } from './poller';
import { useServerPoll } from './useServerPoll';

const session = (state: SessionInfo['state'], id = 's1'): SessionInfo => ({
  id,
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
  state,
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
});

const setState = (state: SessionInfo['state'] | null) =>
  act(() => useSessions.setState({ sessions: state ? { s1: session(state) } : {} }));

function Monitor({ load }: { load: () => Promise<number> }) {
  const { data, error } = useServerPoll('s1', 'test', load, 1000, (e) => String(e));
  return (
    <p>
      data={String(data)} error={String(error)}
    </p>
  );
}

beforeEach(() => {
  resetPollerStats();
  usePageActivity.setState({ hidden: false, minimized: false });
  useUi.setState({ view: 'terminals' });
  useSessions.setState({ sessions: { s1: session('connected') } });
});

afterEach(() => {
  vi.useRealTimers();
  clearMocks();
});

describe('a monitor over a session’s life (ТЗ §29)', () => {
  it('stops when the session drops or closes, restarts once on reconnect without the old error', async () => {
    vi.useFakeTimers();
    let n = 0;
    let fail = false;
    const load = vi.fn(async () => {
      if (fail) throw 'exec.not_connected';
      return (n += 1);
    });
    render(<Monitor load={load} />);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(load).toHaveBeenCalledTimes(3);
    expect(pollerStats().pollers).toBe(1);

    // The connection fails mid-poll, then drops: no poller, no timer.
    fail = true;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText(/error=exec\.not_connected/)).toBeInTheDocument();
    setState('reconnecting');
    expect(pollerStats()).toMatchObject({ pollers: 0, timers: 0 });
    const calls = load.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(load).toHaveBeenCalledTimes(calls);

    // Back: one poller (not two), polling at once; the old error is gone.
    fail = false;
    setState('connected');
    expect(pollerStats().pollers).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText(/error=null/)).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(calls + 1);

    // Closed: nothing keeps running.
    setState(null);
    expect(pollerStats()).toMatchObject({ pollers: 0, timers: 0, inFlight: 0 });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(load).toHaveBeenCalledTimes(calls + 1);
  });

  it('unmounting the view (another section, another tab) leaves no timer', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => 1);
    const view = render(<Monitor load={load} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(pollerStats().timers).toBe(1);
    view.unmount();
    expect(pollerStats()).toMatchObject({ pollers: 0, timers: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('rarely changing data (ТЗ §29)', () => {
  it('is cached per connection, refreshed on demand, dropped when the connection drops', async () => {
    let calls = 0;
    const fetch = async () => (calls += 1);
    expect(await cached('s1', 'repos', 60_000, fetch)).toBe(1);
    expect(await cached('s1', 'repos', 60_000, fetch)).toBe(1);
    // Two at once share one command.
    const [a, b] = await Promise.all([
      cached('s1', 'other', 60_000, fetch),
      cached('s1', 'other', 60_000, fetch),
    ]);
    expect([a, b]).toEqual([2, 2]);
    expect(await cached('s1', 'repos', 60_000, fetch, true)).toBe(3);
    expect(cachedKeys('s1').sort()).toEqual(['other', 'repos']);
    invalidate('s1', 'other');
    expect(cachedKeys('s1')).toEqual(['repos']);
    setState('reconnecting');
    expect(cachedKeys('s1')).toEqual([]);
  });

  it('does not keep a failure', async () => {
    let fail = true;
    const fetch = async () => {
      if (fail) throw new Error('busy');
      return 'ok';
    };
    await expect(cached('s1', 'k', 60_000, fetch)).rejects.toThrow('busy');
    fail = false;
    expect(await cached('s1', 'k', 60_000, fetch)).toBe('ok');
  });

  it('capabilities are probed again after a reconnect, the old answer shown meanwhile', async () => {
    const calls: boolean[] = [];
    mockIPC((cmd, args) => {
      if (cmd !== 'server_capabilities') throw `unexpected ${cmd}`;
      calls.push((args as { refresh: boolean }).refresh);
      return fakeCapabilities({ detectedAt: calls.length });
    });
    useCapabilities.setState({ bySession: {} });
    useCapabilities.getState().drop('s1');
    await useCapabilities.getState().ensure('s1');
    await useCapabilities.getState().ensure('s1');
    expect(calls).toEqual([false]);
    setState('reconnecting');
    expect(isStale('s1')).toBe(true);
    setState('connected');
    const pending = useCapabilities.getState().ensure('s1');
    expect(useCapabilities.getState().bySession.s1).toMatchObject({
      status: 'loading',
      caps: { detectedAt: 1 },
    });
    await pending;
    expect(calls).toEqual([false, true]);
    expect(isStale('s1')).toBe(false);
  });
});
