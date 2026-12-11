import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo, SshProfile } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { fakeCapabilities, fakeInventory, fakeMetrics } from '../../test/fakeCore';
import { profile } from '../sidebar/fixtures';
import type { TerminalTab } from '../workspace/layout';
import { useCapabilities } from './capabilities';
import { useMonitor } from './monitor';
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

/**
 * The Overview section loads lazily: on a loaded CI runner its first render took longer
 * than the default 1 s wait (CI, 2026-12-11). Waits on it get 5 s, those tests 20 s.
 */
const SLOW = { timeout: 5000 };

describe('ServerWorkspace', () => {
  beforeEach(() => {
    localStorage.clear();
    useSectionPrefs.getState().reset();
    useCapabilities.setState({ bySession: {} });
    useOperations.setState({ byId: {} });
    useMonitor.setState({ bySession: {} });
    let tick = 0;
    mockIPC((cmd) => {
      if (cmd === 'server_capabilities') return fakeCapabilities();
      if (cmd === 'server_metrics') return fakeMetrics((tick += 1));
      if (cmd === 'server_inventory') return fakeInventory();
      throw `unexpected ${cmd}`;
    });
  });
  afterEach(() => clearMocks());

  it(
    'gives an SSH tab its section bar; Overview shows what the server is',
    { timeout: 20_000 },
    async () => {
      setup({ env: 'production' });
      const bar = screen.getByRole('tablist', { name: 'Разделы сервера' });
      const terminal = within(bar).getByRole('tab', { name: 'Терминал' });
      expect(terminal).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('img', { name: 'Production' })).toHaveTextContent('PROD');

      fireEvent.click(within(bar).getByRole('tab', { name: 'Обзор' }));
      expect(await screen.findByText('Ubuntu 24.04.1 LTS', undefined, SLOW)).toBeInTheDocument();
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
    },
  );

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

  it('shows a failed detection with a retry', { timeout: 20_000 }, async () => {
    let fail = true;
    mockIPC((cmd) => {
      if (cmd === 'server_metrics') return fakeMetrics(1);
      if (cmd === 'server_inventory') return fakeInventory();
      if (cmd !== 'server_capabilities') throw `unexpected ${cmd}`;
      if (fail) throw { code: 'remote.timeout', message: 'the server did not finish in 20 s' };
      return fakeCapabilities();
    });
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Обзор' }));
    expect(
      await screen.findByText('Не удалось определить возможности сервера', undefined, SLOW),
    ).toBeInTheDocument();
    expect(screen.getByText('Сервер не завершил команду вовремя: 20 s.')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Ubuntu 24.04.1 LTS', undefined, SLOW)).toBeInTheDocument();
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

  it('pins a section from the bar settings; hiding it unpins (ТЗ §8)', async () => {
    setup();
    const bar = screen.getByRole('tablist', { name: 'Разделы сервера' });
    fireEvent.pointerDown(within(bar).getByRole('button', { name: 'Ещё' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Настроить разделы…' }));
    const pin = await screen.findByRole('button', { name: 'Закрепить: Docker' });
    expect(pin).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(pin);
    expect(useSectionPrefs.getState().pinned).toEqual(['docker']);
    expect(pin).toHaveAttribute('aria-pressed', 'true');
    act(() => useSectionPrefs.getState().setHidden('docker', true));
    expect(useSectionPrefs.getState().pinned).toEqual([]);
  });

  it('Overview shows the live load: tiles, disks, services, processes', async () => {
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Обзор' }));
    const live = await screen.findByRole('region', { name: 'Нагрузка' });
    // Two polls (the second a second after the first) give rates: 25 % CPU.
    await waitFor(
      () => expect(within(live).getByRole('button', { name: /CPU\s*25%/ })).toBeVisible(),
      {
        timeout: 3000,
      },
    );
    expect(within(live).getByRole('button', { name: /Память\s*38%/ })).toBeInTheDocument();
    // Virtual interfaces (docker0) are not counted twice.
    expect(
      within(live).getByRole('button', { name: /Сеть: приём\s*1000 КБ\/с/ }),
    ).toBeInTheDocument();
    expect(within(live).getByRole('meter', { name: '/var/lib/docker' })).toHaveAttribute(
      'aria-valuenow',
      '93',
    );
    expect(within(live).getAllByRole('meter', { name: /^Ядро \d$/ })).toHaveLength(4);
    // v4: services sit in the Inventory card and the top processes in their own panel,
    // both below the load band.
    const inventory = await screen.findByRole('region', {
      name: 'Пользователи, службы, контейнеры',
    });
    expect(await within(inventory).findByText('backup.service')).toBeInTheDocument();
    expect(within(inventory).getByText('4 работают из 5')).toBeInTheDocument();
    const top = screen.getByRole('region', { name: 'Самые занятые процессы' });
    expect(await within(top).findByText('nginx: worker process')).toBeInTheDocument();
  });

  it('hybrid mode keeps the terminal and puts a section beside it', async () => {
    setup();
    act(() => useLayout.getState().setServerView('t1', { mode: 'hybrid', section: 'overview' }));
    // The terminal is shown, not hidden, and the bar has no button for it.
    expect(screen.getByTestId('terminal').closest('.invisible')).toBeNull();
    const bar = screen.getByRole('tablist', { name: 'Разделы сервера' });
    expect(within(bar).queryByRole('tab', { name: 'Терминал' })).toBeNull();
    expect(within(bar).getByRole('tab', { name: 'Обзор' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(
      screen.getByRole('tabpanel', { name: 'Раздел рядом с терминалом: Обзор' }),
    ).toBeInTheDocument();
    // The side column is resizable from the keyboard, its width kept.
    const sep = screen.getByRole('separator', { name: 'Ширина боковой колонки' });
    const before = Number(sep.getAttribute('aria-valuenow'));
    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(Number(sep.getAttribute('aria-valuenow'))).toBe(before + 24);
    expect(localStorage.getItem('jafari-terminal.server.hybridWidth')).toBe(String(before + 24));
    // ── s7d: the width is the tab's own (kept in the workspace) ──
    const tabView = () => (useLayout.getState().layout.tabs[0] as TerminalTab).server;
    expect(tabView()?.sideWidth).toBe(before + 24);
    // The files are under the terminal; collapsing them is kept per tab too.
    const files = screen.getByRole('region', { name: 'Файлы под терминалом' });
    fireEvent.click(within(files).getByRole('button', { name: 'Скрыть файлы под терминалом' }));
    expect(tabView()?.filesClosed).toBe(true);
    fireEvent.click(within(files).getByRole('button', { name: 'Показать файлы под терминалом' }));
    const filesSep = screen.getByRole('separator', { name: 'Высота панели файлов' });
    fireEvent.keyDown(filesSep, { key: 'ArrowUp' });
    expect(tabView()?.filesHeight).toBe(264);
    // Picking «Терминал» as the section in hybrid shows the Overview beside it.
    act(() => useLayout.getState().setServerView('t1', { section: 'terminal' }));
    expect(
      screen.getByRole('tabpanel', { name: 'Раздел рядом с терминалом: Обзор' }),
    ).toBeInTheDocument();
    // The files in the column: not twice.
    act(() => useLayout.getState().setServerView('t1', { section: 'files' }));
    expect(screen.queryByRole('region', { name: 'Файлы под терминалом' })).toBeNull();
    // ── end s7d ──
  });

  it('the mode menu offers classic, visual and hybrid', async () => {
    setup();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Режим' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Гибридный режим/ }));
    await waitFor(() =>
      expect((useLayout.getState().layout.tabs[0] as TerminalTab).server).toEqual({
        // ── s7d: the Overview beside, the files under the terminal ──
        section: 'overview',
        // ── end s7d ──
        mode: 'hybrid',
      }),
    );
  });
});
