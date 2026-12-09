import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo, TransferInfo } from '@jafari-terminal/shared-types';

import { useFiles, viewOf } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { installFakeCore } from '../../test/fakeCore';
import { EMPTY, type SftpTab } from '../workspace/layout';
import { SftpTabView } from './SftpTab';

const ssh = (id: string, state: SessionInfo['state']): SessionInfo => ({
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
  title: id,
  state,
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
});

const transfer = (id: string, browserId: string, state: TransferInfo['state']): TransferInfo => ({
  id,
  browserId,
  direction: 'upload',
  localPath: '/home/me/a.txt',
  remotePath: '/srv/a.txt',
  size: 5,
  transferred: 0,
  state,
  policy: 'ask',
  error: null,
  errorCode: null,
  bytesPerSec: 0,
  attempts: 1,
  resumedFrom: 0,
});

/** One SFTP tab `f` to the profile `p1` (the server «web»). */
function setup(sessionId: string | null, sessions: SessionInfo[] = []) {
  const tab: SftpTab = {
    id: 'f',
    kind: 'sftp',
    title: null,
    color: null,
    pinned: false,
    profileId: 'p1',
    sessionId,
  };
  useLayout.setState({ layout: { ...EMPTY, tabs: [tab], activeTab: 'f' }, starting: {} });
  useSessions.setState({
    sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
    remoteTitles: {},
  });
}

const tab = () => useLayout.getState().layout.tabs.find((t) => t.id === 'f') as SftpTab;

/** The tab body as TerminalView shows it: it follows the tab in the store. */
function Shown() {
  const t = useLayout((s) => s.layout.tabs.find((x) => x.id === 'f'));
  return t?.kind === 'sftp' ? <SftpTabView tab={t} /> : null;
}

describe('SFTP tab', () => {
  beforeEach(() => {
    localStorage.clear();
    useFiles.setState({ views: {}, transfers: {}, transfersOpen: true, policy: 'ask' });
    useProfiles.setState({ profiles: [{ id: 'p1', name: 'web' } as never] });
  });

  it('opens SFTP over its SSH session once shown, local and remote side by side', async () => {
    const core = installFakeCore();
    setup('s1', [ssh('s1', 'connected')]);
    render(<Shown />);
    await waitFor(() =>
      expect(core.calls.find((c) => c.cmd === 'sftp_open')?.args).toEqual({ sessionId: 's1' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Путь: Сервер «web»' })).toHaveValue('/srv'),
    );
    expect(screen.getByRole('textbox', { name: 'Путь: Локальный компьютер' })).toHaveValue(
      '/home/me',
    );
    expect(screen.getByRole('grid', { name: 'Файлы: Локальный компьютер' })).toBeInTheDocument();
    expect(core.calls.filter((c) => c.cmd === 'sftp_open')).toHaveLength(1);
  });

  it('a tab without a session rides on a live one to the same server', async () => {
    const core = installFakeCore();
    setup(null, [ssh('s5', 'connected')]);
    render(<Shown />);
    await waitFor(() => expect(tab().sessionId).toBe('s5'));
    await waitFor(() =>
      expect(core.calls.find((c) => c.cmd === 'sftp_open')?.args).toEqual({ sessionId: 's5' }),
    );
  });

  it('a restored tab offers to connect; it then waits for the login in the terminal', async () => {
    const core = installFakeCore();
    setup(null);
    render(<Shown />);
    expect(screen.getByText('Нет подключения к «web»')).toBeInTheDocument();
    expect(core.calls.some((c) => c.cmd === 'sftp_open')).toBe(false);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Подключить' }));
    await waitFor(() => expect(core.calls.some((c) => c.cmd === 'session_open_ssh')).toBe(true));
    await waitFor(() => expect(tab().sessionId).toBeTruthy());
    expect(await screen.findByText('Ожидание SSH-подключения…')).toBeInTheDocument();
    // The login prompts live in the terminal tab: the button goes there.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Показать терминал' }));
    expect(
      useLayout.getState().layout.tabs[useLayout.getState().layout.tabs.length - 1],
    ).toMatchObject({ kind: 'terminal' });
    expect(useLayout.getState().layout.activeTab).not.toBe('f');
  });

  it('shows a lost channel and reopens it', async () => {
    const core = installFakeCore();
    setup('s1', [ssh('s1', 'connected')]);
    useFiles.setState({
      views: {
        f: {
          sessionId: 's1',
          browser: { id: 'b1', sessionId: 's1', home: '/srv' },
          opening: false,
          disconnected: true,
          error: null,
          local: viewOf(useFiles.getState(), 'f').local,
          remote: viewOf(useFiles.getState(), 'f').remote,
        },
      },
    });
    render(<Shown />);
    expect(screen.getByRole('status')).toHaveTextContent('SFTP-соединение потеряно');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Переоткрыть' }));
    await waitFor(() =>
      expect(core.calls.find((c) => c.cmd === 'sftp_reopen')?.args).toEqual({ browserId: 'b1' }),
    );
    // The lost channel is reopened, not replaced by a new one.
    expect(core.calls.some((c) => c.cmd === 'sftp_open')).toBe(false);
  });

  it('reopens the channel by itself when the SSH session comes back', async () => {
    const core = installFakeCore();
    setup('s1', [ssh('s1', 'connected')]);
    render(<Shown />);
    await waitFor(() => expect(viewOf(useFiles.getState(), 'f').browser?.id).toBeTruthy());
    expect(core.calls.some((c) => c.cmd === 'sftp_reopen')).toBe(false);
    act(() => useSessions.setState({ sessions: { s1: ssh('s1', 'reconnecting') } }));
    expect(await screen.findByRole('status')).toHaveTextContent('SSH-сессия отключилась');
    act(() => useSessions.setState({ sessions: { s1: ssh('s1', 'connected') } }));
    await waitFor(() => expect(core.calls.filter((c) => c.cmd === 'sftp_reopen')).toHaveLength(1));
    expect(core.calls.filter((c) => c.cmd === 'sftp_open')).toHaveLength(1);
  });

  it('a failed open offers a retry instead of retrying by itself', async () => {
    let fail = true;
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === 'sftp_open') {
        if (fail) throw { code: 'sftp.unavailable', message: 'subsystem refused' };
        return { id: 'b2', sessionId: 's1', home: '/srv' };
      }
      if (cmd === 'local_home') return '/home/me';
      if (cmd === 'local_list' || cmd === 'sftp_list' || cmd === 'transfers_list') return [];
      return null;
    });
    setup('s1', [ssh('s1', 'connected')]);
    render(<Shown />);
    expect(await screen.findByText('Не удалось открыть SFTP')).toBeInTheDocument();
    expect(calls.filter((c) => c === 'sftp_open')).toHaveLength(1);
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => expect(viewOf(useFiles.getState(), 'f').browser?.id).toBe('b2'));
  });

  it('folds the queue of this tab’s transfers, remembers it, and sends conflict decisions', async () => {
    const core = installFakeCore();
    setup('s1', [ssh('s1', 'connected')]);
    render(<Shown />);
    await waitFor(() => expect(viewOf(useFiles.getState(), 'f').browser?.id).toBe('b1'));
    await waitFor(() => expect(core.calls.some((c) => c.cmd === 'transfers_list')).toBe(true));
    // No transfers of this tab: no queue card at all.
    expect(screen.queryByRole('region', { name: 'Очередь передач' })).toBeNull();
    act(() => {
      useFiles.getState().applyTransfer(transfer('t9', 'b1', 'conflict'));
      useFiles.getState().applyTransfer(transfer('t8', 'other-browser', 'running'));
    });
    const toggle = screen.getByRole('button', { name: 'Передачи (1)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Сохранить обе' }));
    expect(core.calls.find((c) => c.cmd === 'transfer_resolve')?.args).toEqual({
      id: 't9',
      policy: 'rename',
    });

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Сохранить обе' })).toBeNull();
    expect(localStorage.getItem('jafari-terminal.sftp.transfersOpen')).toBe('0');
  });

  it('the splitter between the panels moves with the keyboard and is remembered', () => {
    installFakeCore();
    setup('s1', [ssh('s1', 'connected')]);
    render(<Shown />);
    // The split is a share of the width: equal panels until it is moved.
    // jsdom has no layout, so the room is the 960 px fallback (16 px ≈ 1.67 %).
    const sep = screen.getByRole('separator', { name: 'Граница панелей' });
    expect(sep).toHaveAttribute('aria-valuenow', '50');
    expect(localStorage.getItem('jafari-terminal.split-ratio.sftp-panels')).toBeNull();
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(sep).toHaveAttribute('aria-valuenow', '52');
    expect(localStorage.getItem('jafari-terminal.split-ratio.sftp-panels')).toBe('0.5167');
    // Home: the left panel at its least width (280 of 960 px).
    fireEvent.keyDown(sep, { key: 'Home' });
    expect(sep).toHaveAttribute('aria-valuenow', '29');
    // Enter: back to 50/50, nothing remembered (the split follows the window again).
    fireEvent.keyDown(sep, { key: 'Enter' });
    expect(sep).toHaveAttribute('aria-valuenow', '50');
    expect(localStorage.getItem('jafari-terminal.split-ratio.sftp-panels')).toBeNull();
  });
});
