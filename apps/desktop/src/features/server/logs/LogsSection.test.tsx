import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogQuery, LogSources, SessionInfo, StreamEvent } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { fakeCapabilities } from '../../../test/fakeCore';
import { useCapabilities } from '../capabilities';

const streams: { query: LogQuery; emit: (e: StreamEvent) => void; stopped: boolean }[] = [];
const exported: { path: string; text: string }[] = [];

const SOURCES: LogSources = {
  journal: 'full',
  journalUsage: 'Archived and active journals take up 1.2G in the file system.',
  files: [
    {
      path: '/var/log/syslog',
      size: 1_048_576,
      modified: 1,
      readable: true,
      compressed: false,
      binary: false,
    },
    {
      path: '/var/log/auth.log',
      size: 2048,
      modified: 1,
      readable: false,
      compressed: false,
      binary: false,
    },
    {
      path: '/var/log/btmp',
      size: 0,
      modified: 1,
      readable: false,
      compressed: false,
      binary: true,
    },
  ],
  filesTruncated: false,
  collectedAt: 1,
};

vi.mock('./api', () => ({
  openStream: (_s: string, query: LogQuery, onEvent: (e: StreamEvent) => void) => {
    const st = { query, emit: onEvent, stopped: false };
    streams.push(st);
    return Promise.resolve({ id: `st${streams.length}`, stop: () => (st.stopped = true) });
  },
  logsApi: {
    sources: () => Promise.resolve(SOURCES),
    journalUnits: () => Promise.resolve(['cron.service', 'nginx.service']),
    export: (path: string, text: string) => {
      exported.push({ path, text });
      return Promise.resolve();
    },
  },
}));
vi.mock('../../../ipc/dialog', () => ({ saveFile: () => Promise.resolve('/home/me/web.log') }));

const { default: LogsSection } = await import('./LogsSection');
const { useLogs } = await import('./store');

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

const at = (s: number) => Date.UTC(2026, 11, 7, 10, 0, s);

function emitLines(i: number) {
  act(() =>
    streams[i]!.emit({
      type: 'lines',
      lines: [
        {
          seq: 0,
          ts: at(1),
          level: 'info',
          source: 'nginx[12]',
          text: 'GET /health 200',
          err: false,
          truncated: false,
        },
        {
          seq: 1,
          ts: at(2),
          level: 'error',
          source: 'app[7]',
          text: 'db timeout after 30s',
          err: false,
          truncated: false,
        },
        {
          seq: 2,
          ts: at(3),
          level: null,
          source: null,
          text: '{"level":"x","user":"bob","n":3}',
          err: false,
          truncated: false,
        },
      ],
    }),
  );
}

function setup() {
  return render(
    <TooltipProvider>
      <LogsSection sessionId="s1" tabId="t1" />
    </TooltipProvider>,
  );
}

describe('LogsSection', () => {
  beforeEach(() => {
    streams.length = 0;
    exported.length = 0;
    useSessions.setState({ sessions: { s1: SSH } });
    useCapabilities.setState({ bySession: { s1: { status: 'ready', caps: fakeCapabilities() } } });
    useLogs.setState({ tabs: {}, order: {}, active: {} });
    mockIPC((cmd) => {
      if (cmd === 'docker_containers' || cmd === 'docker_compose_projects') return [];
      throw `unexpected ${cmd}`;
    });
  });
  afterEach(() => clearMocks());

  it('lists the sources; a file opens as a live tab', async () => {
    setup();
    expect(await screen.findByText('syslog')).toBeInTheDocument();
    // Binary logs are not offered; unreadable ones say they need sudo.
    expect(screen.queryByText('btmp')).toBeNull();
    expect(screen.getByText('auth.log').closest('[role="button"]')).toHaveAttribute(
      'title',
      expect.stringContaining('нужен sudo'),
    );
    fireEvent.click(screen.getByText('syslog'));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(streams[0]!.query).toMatchObject({
      source: { type: 'file', path: '/var/log/syslog' },
      tail: 500,
      follow: true,
      since: null,
    });
    emitLines(0);
    const log = await screen.findByRole('log');
    expect(await within(log).findByText('db timeout after 30s')).toBeInTheDocument();
    expect(within(log).getByText('ERROR')).toHaveClass('text-destructive');
    // JSON is coloured: its keys are separate spans.
    expect(within(log).getByText('"user"')).toBeInTheDocument();
    expect(screen.getByText('Показано 3 из 3')).toBeInTheDocument();
  });

  it('filters by text, regular expression and level, and exports what is shown', async () => {
    setup();
    fireEvent.click(await screen.findByText('syslog'));
    await waitFor(() => expect(streams).toHaveLength(1));
    emitLines(0);
    await screen.findByText('Показано 3 из 3');
    const search = screen.getByRole('searchbox', { name: 'Поиск' });
    fireEvent.change(search, { target: { value: 'TIMEOUT' } });
    expect(await screen.findByText('Показано 1 из 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Регулярное выражение' }));
    fireEvent.change(search, { target: { value: '^GET|timeout' } });
    expect(await screen.findByText('Показано 2 из 3')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    // Levels are a menu of check items in the one toolbar.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Уровни' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'ERROR' }));
    expect(await screen.findByText('Показано 2 из 3')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(await screen.findByRole('button', { name: 'Уровни: 6/7' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Экспорт в файл' }));
    await waitFor(() => expect(exported).toHaveLength(1));
    expect(exported[0]!.path).toBe('/home/me/web.log');
    expect(exported[0]!.text).toContain('INFO [nginx[12]] GET /health 200');
    expect(exported[0]!.text).not.toContain('db timeout');
  });

  it('pause freezes the view while lines keep coming', async () => {
    setup();
    fireEvent.click(await screen.findByText('syslog'));
    await waitFor(() => expect(streams).toHaveLength(1));
    emitLines(0);
    await screen.findByText('Показано 3 из 3');
    fireEvent.click(screen.getByRole('button', { name: 'Пауза' }));
    act(() =>
      streams[0]!.emit({
        type: 'lines',
        lines: [
          {
            seq: 9,
            ts: at(9),
            level: 'warn',
            source: null,
            text: 'later',
            err: false,
            truncated: false,
          },
        ],
      }),
    );
    expect(await screen.findByText(/новых строк: 1/)).toBeInTheDocument();
    expect(screen.queryByText('later')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    expect(await screen.findByText('later')).toBeInTheDocument();
  });

  it('opens the journal of one service by priority, and closes the tab with its stream', async () => {
    setup();
    await screen.findByText('syslog');
    const unit = screen.getByPlaceholderText('nginx.service');
    fireEvent.change(unit, { target: { value: 'nginx.service' } });
    fireEvent.click(screen.getByRole('button', { name: 'Открыть журнал' }));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(streams[0]!.query.source).toEqual({
      type: 'journal',
      unit: 'nginx.service',
      priority: null,
    });
    const tab = await screen.findByRole('tab', { name: /nginx\.service/ });
    expect(tab).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть журнал' }));
    expect(streams[0]!.stopped).toBe(true);
    expect(await screen.findByText('Журнал не выбран')).toBeInTheDocument();
  });
});
