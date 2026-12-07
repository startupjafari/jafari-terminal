import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo, SshProfile } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { fakeCapabilities } from '../../test/fakeCore';
import { profile } from '../sidebar/fixtures';
import type { TerminalTab } from '../workspace/layout';
import { useCapabilities } from './capabilities';
import { useOperations } from './operations';
import { useSectionPrefs } from './sections';
import { ServerWorkspace } from './ServerWorkspace';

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

function setup(opts: { session?: Partial<SessionInfo>; env?: SshProfile['environment'] } = {}) {
  const tab: TerminalTab = {
    id: 't1',
    kind: 'terminal',
    title: null,
    color: null,
    pinned: false,
    root: { type: 'leaf', paneId: 'p' },
    activePane: 'p',
  };
  useLayout.setState({
    layout: {
      tabs: [tab],
      activeTab: 't1',
      panes: { p: { id: 'p', spec: { type: 'ssh', profileId: 'p1' }, sessionId: 's1' } },
    },
  });
  useSessions.setState({ sessions: { s1: { ...SSH, ...opts.session } } });
  useProfiles.setState({ profiles: [profile({ id: 'p1', environment: opts.env ?? 'none' })] });
  const Host = () => {
    const t = useLayout((s) => s.layout.tabs[0] as TerminalTab);
    return (
      <TooltipProvider>
        <ServerWorkspace tab={t}>
          <div data-testid="terminal">панели терминала</div>
        </ServerWorkspace>
      </TooltipProvider>
    );
  };
  return render(<Host />);
}

describe('ServerWorkspace', () => {
  beforeEach(() => {
    localStorage.clear();
    useSectionPrefs.getState().reset();
    useCapabilities.setState({ bySession: {} });
    useOperations.setState({ byId: {} });
    mockIPC((cmd) => {
      if (cmd === 'server_capabilities') return fakeCapabilities();
      throw `unexpected ${cmd}`;
    });
  });
  afterEach(() => clearMocks());

  it('gives an SSH tab its section bar; Overview shows what the server is', async () => {
    setup({ env: 'production' });
    const bar = screen.getByRole('tablist', { name: 'Разделы сервера' });
    const terminal = within(bar).getByRole('tab', { name: 'Терминал' });
    expect(terminal).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('img', { name: 'Production' })).toHaveTextContent('PROD');

    fireEvent.click(within(bar).getByRole('tab', { name: 'Обзор' }));
    expect(await screen.findByText('Ubuntu 24.04.1 LTS')).toBeInTheDocument();
    expect(screen.getByText('deploy (uid 1000)')).toBeInTheDocument();
    expect(screen.getByText('демон 27.3.1')).toBeInTheDocument();
    expect(screen.getByText('systemd')).toBeInTheDocument();
    // The terminal is still mounted (its buffer and session live on), just not shown.
    expect(screen.getByTestId('terminal').parentElement).toHaveClass('invisible');
    // The choice is the tab's, kept in the layout (saved with workspaces).
    expect((useLayout.getState().layout.tabs[0] as TerminalTab).server).toEqual({
      section: 'overview',
      mode: 'visual',
    });
  });

  it('classic mode is just the terminal; the connection is untouched', () => {
    setup();
    act(() => useLayout.getState().setServerView('t1', { mode: 'classic' }));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByTestId('terminal')).toBeVisible();
    expect(useSessions.getState().sessions.s1?.state).toBe('connected');
  });

  it('a local tab or a section from a newer build falls back to the terminal', () => {
    setup();
    act(() => useLayout.getState().setServerView('t1', { section: 'kubernetes' }));
    expect(screen.getByRole('tab', { name: 'Терминал' })).toHaveAttribute('aria-selected', 'true');
    act(() =>
      useSessions.setState({
        sessions: { s1: { ...SSH, kind: { type: 'local', shellId: 'bash', shellName: 'Bash' } } },
      }),
    );
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('says when the server is not connected instead of running anything', () => {
    setup({ session: { state: 'disconnected' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Обзор' }));
    expect(screen.getByText('Сервер не подключён')).toBeInTheDocument();
  });

  it('shows a failed detection with a retry', async () => {
    let fail = true;
    mockIPC((cmd) => {
      if (cmd !== 'server_capabilities') throw `unexpected ${cmd}`;
      if (fail) throw { code: 'remote.timeout', message: 'the server did not finish in 20 s' };
      return fakeCapabilities();
    });
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Обзор' }));
    expect(
      await screen.findByText('Не удалось определить возможности сервера'),
    ).toBeInTheDocument();
    expect(screen.getByText('Сервер не завершил команду вовремя: 20 s.')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Ubuntu 24.04.1 LTS')).toBeInTheDocument();
  });

  it('hidden sections move to «Ещё», and the order is the user’s', async () => {
    setup();
    act(() => useSectionPrefs.getState().setHidden('overview', true));
    const bar = screen.getByRole('tablist', { name: 'Разделы сервера' });
    expect(within(bar).queryByRole('tab', { name: 'Обзор' })).toBeNull();
    expect(localStorage.getItem('jafari-terminal.server.sections')).toContain('overview');
    // Not a dead end: it opens from «Ещё».
    fireEvent.pointerDown(within(bar).getByRole('button', { name: 'Ещё' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Обзор' }));
    await waitFor(() =>
      expect((useLayout.getState().layout.tabs[0] as TerminalTab).server?.section).toBe('overview'),
    );
  });
});
