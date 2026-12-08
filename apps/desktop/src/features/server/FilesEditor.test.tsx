import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useFiles } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { installFakeCore } from '../../test/fakeCore';
import { docsOf, useServerEditor } from '../files/editor/store';
import { profile } from '../sidebar/fixtures';
import type { TerminalTab } from '../workspace/layout';
import { useBookmarks } from './bookmarks';
import { useCapabilities } from './capabilities';
import { serverFilesView } from './files';
import { useMonitor } from './monitor';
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

function setup(section: string) {
  const tab: TerminalTab = {
    id: 't1',
    kind: 'terminal',
    title: null,
    color: null,
    pinned: false,
    root: { type: 'leaf', paneId: 'p' },
    activePane: 'p',
    server: { section, mode: 'visual' },
  };
  useLayout.setState({
    layout: {
      tabs: [tab],
      activeTab: 't1',
      panes: { p: { id: 'p', spec: { type: 'ssh', profileId: 'p1' }, sessionId: 's1' } },
    },
  });
  useSessions.setState({ sessions: { s1: SSH } });
  useProfiles.setState({ profiles: [profile({ id: 'p1', name: 'web' })] });
  const Host = () => {
    const t = useLayout((s) => s.layout.tabs[0] as TerminalTab);
    return (
      <TooltipProvider>
        <ServerWorkspace tab={t}>
          <div data-testid="terminal" />
        </ServerWorkspace>
      </TooltipProvider>
    );
  };
  return render(<Host />);
}

describe('server files and editor', () => {
  beforeEach(() => {
    localStorage.clear();
    useFiles.setState({ views: {}, transfers: {}, transfersOpen: false, policy: 'ask' });
    useServerEditor.setState({ bySession: {} });
    useCapabilities.setState({ bySession: {} });
    useMonitor.setState({ bySession: {} });
    useBookmarks.setState({ byProfile: {} });
  });

  it('opens SFTP over the tab’s session; F4 on a file opens it in the editor tab', async () => {
    const core = installFakeCore();
    setup('files');
    // The server's own browser, over the tab's SSH session (no second login).
    // ── s7d: the lazy section takes over 1 s to load when the whole suite runs ──
    const remote = await screen.findByRole('region', { name: 'Сервер «web»' }, { timeout: 5000 });
    // ── end s7d ──
    const row = await within(remote).findByRole('row', { name: /nginx\.conf/ });
    expect(
      core.calls.some(
        (c) => c.cmd === 'sftp_open' && (c.args as { sessionId?: string }).sessionId === 's1',
      ),
    ).toBe(true);
    // The folder goes into the server's bookmarks.
    fireEvent.pointerDown(within(remote).getByRole('button', { name: 'Закладки' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Добавить папку в закладки' }));
    expect(useBookmarks.getState().byProfile.p1).toEqual(['/srv']);
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: 'F4' });
    // The editor section shows, with the file as a tab and its text loaded.
    await waitFor(() =>
      expect((useLayout.getState().layout.tabs[0] as TerminalTab).server?.section).toBe('editor'),
    );
    expect(await screen.findByRole('tab', { name: 'nginx.conf' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByText('listen 80;', { exact: false })).toBeInTheDocument();
    expect(docsOf(useServerEditor.getState(), 's1').docs[0]?.path).toBe('/srv/nginx.conf');
    expect(useFiles.getState().views[serverFilesView('s1')]?.browser?.id).toBe('b1');
  });

  it('the empty editor opens a file by its path, or goes to the files', async () => {
    installFakeCore();
    setup('editor');
    expect(await screen.findByText('Нет открытых файлов')).toBeInTheDocument();
    const input = screen.getByRole('textbox', { name: 'Путь к файлу на сервере' });
    const open = screen.getByRole('button', { name: 'Открыть' });
    fireEvent.change(input, { target: { value: 'relative/path' } });
    expect(open).toBeDisabled();
    fireEvent.change(input, { target: { value: '/etc/hosts' } });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    expect(await screen.findByRole('tab', { name: 'hosts' })).toBeInTheDocument();

    // Closing a tab without changes asks nothing.
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Закрыть: hosts' })));
    expect(await screen.findByText('Нет открытых файлов')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Перейти к файлам' }));
    expect((useLayout.getState().layout.tabs[0] as TerminalTab).server?.section).toBe('files');
  });
});
