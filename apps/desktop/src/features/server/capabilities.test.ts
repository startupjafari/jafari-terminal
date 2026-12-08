import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';

import { fakeCapabilities } from '../../test/fakeCore';
import { useCapabilities } from './capabilities';

describe('capabilities store', () => {
  let calls: { refresh: boolean }[] = [];
  let fail = false;
  beforeEach(() => {
    calls = [];
    fail = false;
    useCapabilities.setState({ bySession: {} });
    mockIPC((cmd, args) => {
      if (cmd !== 'server_capabilities') throw `unexpected ${cmd}`;
      calls.push({ refresh: (args as { refresh: boolean }).refresh });
      if (fail) throw { code: 'exec.not_connected', message: 'the SSH session is not connected' };
      return fakeCapabilities({ detectedAt: calls.length });
    });
  });
  afterEach(() => clearMocks());

  it('probes once per connection and refreshes on demand', async () => {
    const s = useCapabilities.getState();
    await s.ensure('s1');
    await s.ensure('s1');
    expect(calls).toEqual([{ refresh: false }]);
    const ready = useCapabilities.getState().bySession.s1;
    expect(ready?.status).toBe('ready');
    await s.refresh('s1');
    expect(calls).toEqual([{ refresh: false }, { refresh: true }]);
  });

  it('keeps the previous answer while refreshing', async () => {
    await useCapabilities.getState().ensure('s1');
    const pending = useCapabilities.getState().refresh('s1');
    const during = useCapabilities.getState().bySession.s1;
    expect(during).toMatchObject({ status: 'loading', caps: { hostname: 'web-01' } });
    await pending;
  });

  it('reports failures in the UI language and retries on the next ensure', async () => {
    fail = true;
    await useCapabilities.getState().ensure('s1');
    expect(useCapabilities.getState().bySession.s1).toEqual({
      status: 'error',
      message: 'SSH-сессия не подключена.',
    });
    fail = false;
    await useCapabilities.getState().ensure('s1');
    expect(useCapabilities.getState().bySession.s1?.status).toBe('ready');
  });

  it('a closed session does not come back from a late answer', async () => {
    const pending = useCapabilities.getState().ensure('s1');
    useCapabilities.getState().drop('s1');
    await pending;
    expect(useCapabilities.getState().bySession.s1).toBeUndefined();
  });
});
