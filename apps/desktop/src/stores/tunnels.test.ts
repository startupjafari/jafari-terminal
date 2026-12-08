import type { TunnelProfile, TunnelStatus } from '@jafari-terminal/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notify } from '../app/notify';
import { useTunnels } from './tunnels';

vi.mock('../app/notify', () => ({ notify: vi.fn(), notifyBatched: vi.fn() }));

const status = (state: TunnelStatus['state'], revision: number): TunnelStatus => ({
  id: 't1',
  state,
  listening: state === 'running' ? '127.0.0.1:15432' : null,
  runningSince: null,
  reconnects: 0,
  error: state === 'error' ? { code: 'tunnel.reconnect_failed', message: 'x' } : null,
  stats: { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 },
  revision,
});

describe('tunnels store', () => {
  const notified = vi.mocked(notify);
  beforeEach(() => {
    notified.mockReset();
    useTunnels.setState({
      tunnels: [{ id: 't1', name: 'db' } as TunnelProfile],
      statuses: { t1: status('running', 3) },
    });
  });

  it('tells the OS when a tunnel stops on its own, by name, once', () => {
    const { applyStatus } = useTunnels.getState();
    applyStatus(status('reconnecting', 4));
    expect(notified).not.toHaveBeenCalled();
    applyStatus(status('error', 9));
    applyStatus(status('reconnecting', 8)); // stale: dropped
    expect(useTunnels.getState().statuses.t1?.state).toBe('error');
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified).toHaveBeenCalledWith({
      subject: 'tunnel:t1',
      title: 'Туннель остановлен: db',
      body: 'Туннель не смог переподключиться к серверу.',
    });
  });

  it('a stop the user asked for is not news', () => {
    useTunnels.getState().applyStatus(status('stopped', 0));
    expect(notified).not.toHaveBeenCalled();
  });
});
