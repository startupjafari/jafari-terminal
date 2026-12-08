import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionGroup } from '@jafari-terminal/shared-types';

import { useGroups } from '../../stores/groups';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useTunnels } from '../../stores/tunnels';
import { ALL_SERVERS, useUi } from '../../stores/ui';
import { chooseMenuItem, menuLabels, resetMenus } from '../../test/nativeMenu';
import { useEditors } from '../connections/editors';
import { useHistory } from '../connections/history';
import { fakeDataTransfer, group, historyEntry, profile, sshSession, tunnel } from './fixtures';
import { Sidebar } from './Sidebar';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

const PROFILES = [
  profile({ id: 'web', groupId: 'prod' }),
  profile({ id: 'db', groupId: 'prod' }),
  profile({ id: 'stage', groupId: 'dev' }),
];
const GROUPS: ConnectionGroup[] = [
  group({ id: 'prod', name: 'Production' }),
  group({ id: 'dev', name: 'Dev', sortOrder: 1 }),
];

let calls: { cmd: string; args: Record<string, unknown> }[] = [];
const called = (cmd: string) => calls.filter((c) => c.cmd === cmd);

function serve(history = [historyEntry({ id: 'h1', profileId: 'stage', startedAt: 5 })]) {
  calls = [];
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: a });
    switch (cmd) {
      case 'tunnels_list':
        return [tunnel({ id: 'pg', name: 'Postgres' })];
      case 'tunnel_statuses':
        return [];
      case 'history_list':
        return history;
      case 'profiles_list':
        return PROFILES;
      case 'profile_update':
        return { ...PROFILES[0], ...(a.input as object), id: a.id };
      case 'groups_reorder':
        return (a.ids as string[]).map((id, i) => ({
          ...GROUPS.find((g) => g.id === id)!,
          sortOrder: i,
        }));
      default:
        return null;
    }
  });
}

async function renderSidebar() {
  render(<Sidebar />);
  const tree = screen.getByRole('tree', { name: 'Серверы и туннели' });
  // Tunnels and history arrive from the core.
  await within(tree).findByRole('treeitem', { name: 'Postgres' });
  await waitFor(() => expect(useHistory.getState().rows).not.toBeNull());
  const item = (name: string) => within(tree).getAllByRole('treeitem', { name })[0]!;
  return { tree, item };
}

describe('Sidebar', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMenus();
    serve();
    useProfiles.setState({ profiles: PROFILES, loaded: true });
    useGroups.setState({ groups: GROUPS, loaded: true });
    useTunnels.setState({ tunnels: [], statuses: {} });
    useHistory.setState({ rows: null, loadedAt: 0 });
    useSessions.setState({ sessions: {} });
    useEditors.setState({ profile: null, group: null, tunnel: null });
    useUi.setState({
      view: 'terminals',
      serversScope: ALL_SERVERS,
      serverSelection: [],
      focusedServer: null,
      selectedTunnel: null,
    });
  });

  it('opens what a row stands for; a server is only selected', async () => {
    const { item } = await renderSidebar();
    expect(item('Терминалы')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(item('Production'));
    expect(useUi.getState()).toMatchObject({
      view: 'servers',
      serversScope: { type: 'group', id: 'prod' },
    });
    expect(item('Production')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(item('Все серверы'));
    expect(useUi.getState().serversScope).toEqual(ALL_SERVERS);
    fireEvent.click(item('Туннели'));
    expect(useUi.getState().view).toBe('tunnels');
    fireEvent.click(item('Недавние'));
    expect(useUi.getState().view).toBe('history');
    fireEvent.click(item('Терминалы'));
    expect(useUi.getState().view).toBe('terminals');

    // A server: selected (the inspector's), the terminals stay.
    fireEvent.click(item('db'));
    expect(useUi.getState()).toMatchObject({
      view: 'terminals',
      serverSelection: ['db'],
      focusedServer: 'db',
    });
    fireEvent.click(item('Postgres'));
    expect(useUi.getState()).toMatchObject({ view: 'terminals', selectedTunnel: 'pg' });
  });

  it('lights exactly one row: the pick, else the current place; it follows the view', async () => {
    const { tree, item } = await renderSidebar();
    const lit = () =>
      within(tree)
        .getAllByRole('treeitem')
        .filter(
          (el) =>
            el.getAttribute('aria-selected') === 'true' || el.className.includes('bg-selection'),
        )
        .map((el) => el.getAttribute('aria-label'));
    expect(lit()).toEqual(['Терминалы']);

    // A server picked in the terminals view: it alone is lit, not Терминалы too.
    fireEvent.click(item('db'));
    expect(lit()).toEqual(['db']);
    expect(item('Терминалы')).toHaveAttribute('aria-current', 'page');

    // The main area moves elsewhere (a tab, a hotkey): the highlight follows it.
    act(() => useUi.getState().openServers(ALL_SERVERS));
    expect(lit()).toEqual(['Все серверы']);
    // Домой has no row: nothing is lit (the last tab closed goes there too).
    act(() => useUi.getState().setView('home'));
    expect(lit()).toEqual([]);
    act(() => useUi.getState().setView('tunnels'));
    expect(lit()).toEqual(['Туннели']);

    // A click on a group shows it and lights only it.
    fireEvent.click(item('Production'));
    expect(lit()).toEqual(['Production']);
    // A server of another group: the list widens to all servers, the server stays lit.
    fireEvent.click(item('stage'));
    expect(useUi.getState().serversScope).toEqual(ALL_SERVERS);
    expect(lit()).toEqual(['stage']);

    // The focus leaves the tree for the window's content: back to the current place.
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      act(() => tree.focus());
      act(() => outside.focus());
      expect(lit()).toEqual(['Все серверы']);
    } finally {
      outside.remove();
    }
  });

  it('arrows follow inside the view shown: groups while the servers are listed', async () => {
    const { tree, item } = await renderSidebar();
    fireEvent.click(item('Production'));
    act(() => tree.focus());
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // db
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // web
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // Dev
    expect(useUi.getState().serversScope).toEqual({ type: 'group', id: 'dev' });
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // stage
    expect(useUi.getState().focusedServer).toBe('stage');
    // Туннели is another view: the arrows do not go there by themselves.
    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    expect(useUi.getState().view).toBe('servers');
  });

  it('connects on Enter and double click', async () => {
    const original = useLayout.getState().newTab;
    const newTab = vi.fn(async () => {});
    useLayout.setState({ newTab });
    try {
      const { tree, item } = await renderSidebar();
      useUi.setState({ view: 'servers' });
      fireEvent.doubleClick(item('db'));
      expect(newTab).toHaveBeenLastCalledWith({ type: 'ssh', profileId: 'db' });
      expect(useUi.getState().view).toBe('terminals');
      fireEvent.click(item('stage'));
      act(() => tree.focus());
      fireEvent.keyDown(tree, { key: 'Enter' });
      expect(newTab).toHaveBeenLastCalledWith({ type: 'ssh', profileId: 'stage' });
    } finally {
      useLayout.setState({ newTab: original });
    }
  });

  it('filters servers and tunnels; Esc clears, ↓ goes into the list', async () => {
    const { tree } = await renderSidebar();
    const filter = screen.getByRole('searchbox', { name: 'Поиск серверов, групп и туннелей' });
    fireEvent.change(filter, { target: { value: 'stag' } });
    const names = () =>
      within(tree)
        .getAllByRole('treeitem')
        .map((el) => el.getAttribute('aria-label'));
    expect(names()).toEqual(['Группы', 'Dev', 'stage', 'Недавние', 'stage']);
    fireEvent.keyDown(filter, { key: 'ArrowDown' });
    expect(tree).toHaveFocus();
    expect(within(tree).getByRole('treeitem', { name: 'Dev', selected: true })).toBeInTheDocument();

    fireEvent.change(filter, { target: { value: 'zzz' } });
    expect(within(tree).queryAllByRole('treeitem')).toHaveLength(0);
    expect(screen.getByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.keyDown(filter, { key: 'Escape' });
    expect(filter).toHaveValue('');
    expect(names()).toContain('Терминалы');
  });

  it('has row menus; a group moves down from its menu', async () => {
    const { item } = await renderSidebar();
    fireEvent.contextMenu(item('db'));
    await waitFor(() => expect(menuLabels()).toContain('Открыть SFTP'));
    expect(menuLabels()).toEqual(
      expect.arrayContaining(['Подключить', 'Изменить…', 'Переместить в группу ▸', 'Удалить']),
    );

    fireEvent.contextMenu(item('Production'));
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Открыть',
        'Добавить сервер…',
        '---',
        'Изменить…',
        'Переместить ниже',
        'Новая группа…',
        '---',
        'Удалить',
      ]),
    );
    chooseMenuItem('Переместить ниже');
    await waitFor(() =>
      expect(called('groups_reorder')[0]?.args).toEqual({ ids: ['dev', 'prod'] }),
    );
    await waitFor(() =>
      expect(useGroups.getState().groups.map((g) => g.id)).toEqual(['dev', 'prod']),
    );

    fireEvent.contextMenu(item('Группы'));
    await waitFor(() => expect(menuLabels()).toContain('Новая группа…'));
    chooseMenuItem('Добавить сервер…');
    await waitFor(() => expect(useEditors.getState().profile).toBe('new'));
  });

  it('moves a server dropped on a group', async () => {
    const { item } = await renderSidebar();
    const dt = fakeDataTransfer();
    fireEvent.dragStart(item('db'), { dataTransfer: dt });
    fireEvent.dragOver(item('Dev'), { dataTransfer: dt });
    fireEvent.drop(item('Dev'), { dataTransfer: dt });
    await waitFor(() => expect(called('profile_update')).toHaveLength(1));
    expect(called('profile_update')[0]?.args).toMatchObject({
      id: 'db',
      input: { groupId: 'dev', host: 'db.example.com' },
    });
  });

  it('shows recent connections and dots for open sessions and tunnels', async () => {
    useSessions.setState({ sessions: { s1: sshSession('s1', 'db', 'connected') } });
    const { tree, item } = await renderSidebar();
    const stage = within(tree).getAllByRole('treeitem', { name: 'stage' });
    // In its folder, and under Недавние.
    expect(stage.map((el) => el.getAttribute('aria-level'))).toEqual(['3', '2']);
    expect(item('db')).toHaveAttribute('aria-description', 'подключён');
    act(() =>
      useTunnels.getState().applyStatus({
        id: 'pg',
        state: 'running',
        listening: '127.0.0.1:15432',
        runningSince: null,
        reconnects: 0,
        error: null,
        revision: 2,
        stats: { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 },
      }),
    );
    expect(item('Postgres')).toHaveAttribute('aria-description', 'работает');
  });

  it('remembers closed folders', async () => {
    const first = await renderSidebar();
    fireEvent.click(first.item('Production'));
    act(() => first.tree.focus());
    fireEvent.keyDown(first.tree, { key: 'ArrowLeft' });
    expect(first.item('Production')).toHaveAttribute('aria-expanded', 'false');
    expect(JSON.parse(localStorage.getItem('jafari-terminal.sidebar.closedNodes') ?? '[]')).toEqual(
      ['group:prod'],
    );
    // Storage that throws: the sidebar still works.
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      render(<Sidebar />);
    } finally {
      get.mockRestore();
    }
  });
});
