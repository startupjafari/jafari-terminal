import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DiagRequest, DiagResult } from '@jafari-terminal/shared-types';

import { setConfirmHandlerForTesting, type ConfirmRequest } from '../../../app/confirm';
import { NetDiagnosticsView } from './NetDiagnosticsView';
import { useNetUi } from './store';

const RESULT: DiagResult = {
  id: 'r1',
  request: { tool: 'ping', host: 'example.com', count: 4 },
  source: 'local',
  server: null,
  startedAt: 0,
  durationMs: 10,
  toolUsed: 'ping',
  failure: null,
  ping: {
    address: '93.184.216.34',
    transmitted: 4,
    received: 4,
    lossPercent: 0,
    minMs: 1,
    avgMs: 1.5,
    maxMs: 2,
    replies: [],
  },
  trace: null,
  dns: null,
  ports: null,
  route: null,
  tls: null,
  raw: '',
};

function fake(history: DiagResult[]) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    switch (cmd) {
      case 'net_diag_history':
        return history;
      case 'net_diagnose':
        return RESULT;
      default:
        return null;
    }
  });
  return calls;
}

beforeEach(() => {
  useNetUi.setState({ tab: {}, diag: {}, shown: {}, http: {} });
});
afterEach(() => setConfirmHandlerForTesting(null));

describe('network diagnostics on panels', () => {
  it('runs the check from the primary button in the parameters panel header', async () => {
    const calls = fake([]);
    const user = userEvent.setup();
    render(<NetDiagnosticsView sessionId="s1" tabId="t1" />);
    const params = screen.getByRole('region', { name: 'Параметры проверки' });
    const run = within(params).getByRole('button', { name: 'Проверить' });
    expect(run).toBeDisabled();
    await user.type(within(params).getByLabelText('Хост или IP'), 'example.com');
    await user.click(run);
    await waitFor(() => expect(calls.some((c) => c.cmd === 'net_diagnose')).toBe(true));
    const req = calls.find((c) => c.cmd === 'net_diagnose')!.args.request as DiagRequest;
    expect(req).toEqual({ tool: 'ping', host: 'example.com', count: 4 });
    // The result lands in its own panel.
    const results = screen.getByRole('region', { name: 'Результат проверки' });
    expect(await within(results).findByText('Готово')).toBeInTheDocument();
  });

  it('asks before clearing the history of checks, and keeps it on «no»', async () => {
    const calls = fake([RESULT]);
    const user = userEvent.setup();
    const asked: ConfirmRequest[] = [];
    setConfirmHandlerForTesting((req) => {
      asked.push(req);
      return false;
    });
    render(<NetDiagnosticsView sessionId="s1" tabId="t1" />);
    const history = screen.getByRole('region', { name: 'История проверок' });
    await user.click(await within(history).findByRole('button', { name: /Очистить историю/ }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatchObject({ kind: 'destructive', action: 'Очистить' });
    expect(calls.some((c) => c.cmd === 'net_diag_history_clear')).toBe(false);

    setConfirmHandlerForTesting(() => true);
    await user.click(within(history).getByRole('button', { name: /Очистить историю/ }));
    await waitFor(() => expect(calls.some((c) => c.cmd === 'net_diag_history_clear')).toBe(true));
  });
});
