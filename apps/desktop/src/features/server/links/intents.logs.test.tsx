import { render, waitFor } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogQuery, SessionInfo, StreamEvent } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { fakeCapabilities } from '../../../test/fakeCore';
import { useCapabilities } from '../capabilities';
import { forgetTabIntents, openServerSection, pendingIntent } from '../navigate';

// The Log Viewer consumes what a link asks for (ADR-0030): a pod's log,
// a unit's journal; a second link to the same source reuses its tab.

const streams: { query: LogQuery; emit: (e: StreamEvent) => void; stopped: boolean }[] = [];

vi.mock('../logs/api', () => ({
  openStream: (_s: string, query: LogQuery, onEvent: (e: StreamEvent) => void) => {
    const st = { query, emit: onEvent, stopped: false };
    streams.push(st);
    return Promise.resolve({ id: `st${streams.length}`, stop: () => (st.stopped = true) });
  },
  logsApi: {
    sources: () =>
      Promise.resolve({
        journal: 'full',
        journalUsage: null,
        files: [],
        filesTruncated: false,
        collectedAt: 1,
      }),
    journalUnits: () => Promise.resolve(['nginx.service']),
    export: () => Promise.resolve(),
  },
}));

const { default: LogsSection } = await import('../logs/LogsSection');
const { useLogs } = await import('../logs/store');

const SSH: SessionInfo = {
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

function show() {
  return render(
    <TooltipProvider>
      <LogsSection sessionId="s1" tabId="t1" />
    </TooltipProvider>,
  );
}

const tabsOf = () => (useLogs.getState().order.s1 ?? []).map((id) => useLogs.getState().tabs[id]!);

beforeEach(() => {
  streams.length = 0;
  useSessions.setState({ sessions: { s1: SSH } });
  useCapabilities.setState({ bySession: { s1: { status: 'ready', caps: fakeCapabilities() } } });
  useLogs.setState({ tabs: {}, order: {}, active: {} });
  mockIPC(() => null);
});
afterEach(() => {
  clearMocks();
  forgetTabIntents('t1');
});

describe('logs intents', () => {
  it('a pod link follows the pod’s log; the same link again reuses the tab', async () => {
    const pod = {
      type: 'pod' as const,
      context: 'k3s',
      namespace: 'shop',
      pod: 'web-7d9f',
      container: 'nginx',
    };
    openServerSection('t1', { section: 'logs', source: pod });
    const view = show();
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(streams[0]!.query).toMatchObject({
      source: {
        type: 'pod',
        context: 'k3s',
        namespace: 'shop',
        pod: 'web-7d9f',
        container: 'nginx',
      },
      follow: true,
    });
    expect(pendingIntent('t1')).toBeNull();
    expect(tabsOf()).toHaveLength(1);
    view.unmount();

    openServerSection('t1', { section: 'logs', source: pod });
    show();
    await waitFor(() => expect(pendingIntent('t1')).toBeNull());
    expect(tabsOf()).toHaveLength(1);
  });

  it('a unit link opens its journal with the unit filter', async () => {
    openServerSection('t1', {
      section: 'logs',
      source: { type: 'journal', unit: 'nginx.service' },
    });
    show();
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(streams[0]!.query.source).toMatchObject({ type: 'journal', unit: 'nginx.service' });
    expect(tabsOf()[0]!.title).toContain('nginx');
  });
});
