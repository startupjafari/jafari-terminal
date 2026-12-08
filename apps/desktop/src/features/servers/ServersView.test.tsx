import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfirmHandlerForTesting } from '../../app/confirm';
import { useGroups } from '../../stores/groups';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { ALL_SERVERS, useUi } from '../../stores/ui';
import { chooseMenuItem, menuLabels, resetMenus } from '../../test/nativeMenu';
import { ConnectionEditors, useEditors } from '../connections/editors';
import { openSftpTab } from '../files/openSftp';
import { useMetrics } from '../metrics/store';
import { group, profile, sshSession } from '../sidebar/fixtures';
import { ServersView } from './ServersView';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
vi.mock('../files/openSftp', () => ({ openSftpTab: vi.fn(async () => {}) }));

const PROFILES = [
  profile({ id: 'web', groupId: 'prod', favorite: true, lastConnectedAt: 2_000 }),
  profile({ id: 'db', groupId: 'prod', port: 2222, notes: 'Основная база' }),
  profile({ id: 'stage', groupId: 'dev', authMethod: 'key', keyPath: '/home/u/.ssh/id' }),
];

let calls: { cmd: string; args: Record<string, unknown> }[] = [];
const called = (cmd: string) => calls.filter((c) => c.cmd === cmd);
const asked: string[] = [];
let answer = true;
const newTab = vi.fn(async () => {});
const originalNewTab = useLayout.getState().newTab;

function renderView() {
  render(
    <>
      <ServersView />
      <ConnectionEditors />
    </>,
  );
  const grid = () => screen.getByRole('grid');
  const rowOf = (name: string) =>
    within(grid()).getByText(name, { selector: 'span' }).closest<HTMLElement>('[role="row"]')!;
  const names = () =>
    within(grid())
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.dataset.rowId);
  return { grid, rowOf, names };
}

describe('ServersView', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMenus();
    calls = [];
    asked.length = 0;
    answer = true;
    newTab.mockClear();
    vi.mocked(openSftpTab).mockClear();
    mockIPC((cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: a });
      if (cmd === 'profiles_list') return PROFILES;
      if (cmd === 'profile_update' || cmd === 'profile_create')
        return { ...PROFILES[0], ...(a.input as object), id: a.id ?? 'p9' };
      return null;
    });
    setConfirmHandlerForTesting((req) => {
      asked.push(req.title);
      return answer;
    });
    useLayout.setState({ newTab });
    useProfiles.setState({ profiles: PROFILES, loaded: true });
    useGroups.setState({
      loaded: true,
      groups: [group({ id: 'prod', name: 'Production' }), group({ id: 'dev', name: 'Dev' })],
    });
    useSessions.setState({ sessions: {} });
    useMetrics.setState({ byProfile: {} });
    useEditors.setState({ profile: null, profileGroup: null, group: null, tunnel: null });
    useUi.setState({
      view: 'servers',
      serversScope: ALL_SERVERS,
      serverSelection: [],
      focusedServer: null,
    });
  });
  afterEach(() => {
    setConfirmHandlerForTesting(null);
    useLayout.setState({ newTab: originalNewTab });
  });

  it('lists all servers, the favourites or one group', () => {
    const { grid, names } = renderView();
    expect(screen.getByRole('heading', { name: 'Все серверы' })).toBeInTheDocument();
    expect(screen.getByText('3 сервера')).toBeInTheDocument();
    expect(grid()).toHaveAccessibleName('Все серверы');
    expect(names()).toEqual(['db', 'stage', 'web']);
    expect(
      within(grid())
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Имя', 'Хост', 'Пользователь', 'Группа', 'Последнее подключение']);
    // Port off 22 is part of the address.
    expect(within(grid()).getByText('db.example.com:2222')).toBeInTheDocument();

    act(() => useUi.getState().openServers({ type: 'group', id: 'dev' }));
    expect(screen.getByRole('heading', { name: 'Dev' })).toBeInTheDocument();
    expect(names()).toEqual(['stage']);
    act(() => useUi.getState().openServers({ type: 'favorites' }));
    expect(names()).toEqual(['web']);
    // A deleted group falls back to all servers.
    act(() => useUi.getState().openServers({ type: 'group', id: 'gone' }));
    expect(useUi.getState().serversScope).toEqual(ALL_SERVERS);
  });

  it('shows the focused server in the inspector, with its commands', async () => {
    useSessions.setState({ sessions: { s1: sshSession('s1', 'db', 'connected') } });
    const { rowOf } = renderView();
    expect(screen.queryByRole('complementary', { name: 'Инспектор' })).toBeNull();

    fireEvent.mouseDown(rowOf('db'));
    fireEvent.click(rowOf('db'));
    const inspector = screen.getByRole('complementary', { name: 'Инспектор' });
    expect(useUi.getState()).toMatchObject({ serverSelection: ['db'], focusedServer: 'db' });
    expect(within(inspector).getByRole('heading', { name: 'db' })).toBeInTheDocument();
    expect(inspector).toHaveTextContent('deploy@db.example.com:2222');
    expect(inspector).toHaveTextContent('Production');
    expect(inspector).toHaveTextContent('подключён');
    expect(inspector).toHaveTextContent('Основная база');

    const user = userEvent.setup();
    await user.click(within(inspector).getByRole('button', { name: 'Подключить' }));
    expect(newTab).toHaveBeenLastCalledWith({ type: 'ssh', profileId: 'db' });
    expect(useUi.getState().view).toBe('terminals');
    act(() => useUi.setState({ view: 'servers' }));

    await user.click(within(inspector).getByRole('button', { name: 'Открыть SFTP' }));
    expect(openSftpTab).toHaveBeenCalledWith({ profileId: 'db' });

    await user.click(within(inspector).getByRole('button', { name: 'Изменить…' }));
    expect(await screen.findByRole('dialog', { name: 'Сервер «db»' })).toBeInTheDocument();
  });

  it('connects the selection on Enter; several selected: the inspector counts them', () => {
    const { grid } = renderView();
    act(() => grid().focus());
    fireEvent.keyDown(grid(), { key: 'a', ctrlKey: true, metaKey: true });
    expect(useUi.getState().serverSelection).toEqual(['db', 'stage', 'web']);
    expect(screen.getByRole('complementary', { name: 'Инспектор' })).toHaveTextContent(
      'Выбрано серверов: 3',
    );
    fireEvent.keyDown(grid(), { key: 'Enter' });
    return waitFor(() => expect(newTab).toHaveBeenCalledTimes(3));
  });

  it('has the server menu, a menu for several, and deletes after asking', async () => {
    const { grid, rowOf } = renderView();
    fireEvent.contextMenu(rowOf('web'));
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Подключить',
        'Открыть SFTP',
        '---',
        'Изменить…',
        'Дублировать',
        'Убрать из избранного',
        'Переместить в группу ▸',
        '  ☐ Без группы',
        '  ✓ Production',
        '  ☐ Dev',
        '---',
        'Удалить',
      ]),
    );
    chooseMenuItem('Дублировать');
    await waitFor(() => expect(called('profile_create')).toHaveLength(1));
    expect(called('profile_create')[0]?.args).toMatchObject({
      input: { name: 'web (копия)', host: 'web.example.com' },
    });

    act(() => grid().focus());
    fireEvent.keyDown(grid(), { key: 'a', ctrlKey: true, metaKey: true });
    fireEvent.contextMenu(rowOf('db'));
    await waitFor(() => expect(menuLabels()[0]).toBe('Подключить (3)'));
    expect(menuLabels()).toContain('Удалить (3)');
    chooseMenuItem('Переместить в группу', 'Dev');
    // `stage` is in Dev already.
    await waitFor(() => expect(called('profile_update')).toHaveLength(2));

    answer = false;
    fireEvent.keyDown(grid(), { key: 'Delete' });
    await waitFor(() => expect(asked).toEqual(['Удалить серверы (3)?']));
    expect(called('profile_delete')).toHaveLength(0);
    answer = true;
    fireEvent.keyDown(grid(), { key: 'Delete' });
    await waitFor(() => expect(called('profile_delete')).toHaveLength(3));
  });

  it('drags selected rows (onto a sidebar group)', () => {
    const { rowOf } = renderView();
    fireEvent.mouseDown(rowOf('db'));
    fireEvent.click(rowOf('db'));
    const data = new Map<string, string>();
    fireEvent.dragStart(rowOf('db'), {
      dataTransfer: { setData: (t: string, v: string) => data.set(t, v), effectAllowed: 'all' },
    });
    expect(JSON.parse(data.get('application/x-jafari-terminal-servers') ?? '[]')).toEqual(['db']);
  });

  it('shows the inspector only while a server is selected, and resizes it', async () => {
    const { rowOf } = renderView();
    expect(screen.queryByRole('complementary', { name: 'Инспектор' })).toBeNull();
    expect(screen.queryByRole('button', { name: /инспектор/i })).toBeNull();
    fireEvent.mouseDown(rowOf('db'));
    fireEvent.click(rowOf('db'));
    expect(screen.getByRole('complementary', { name: 'Инспектор' })).toBeInTheDocument();
    const edge = screen.getByRole('separator', { name: 'Ширина инспектора' });
    expect(edge).toHaveAttribute('aria-valuenow', '300');
    fireEvent.keyDown(edge, { key: 'ArrowLeft' });
    expect(edge).toHaveAttribute('aria-valuenow', '316');
    expect(localStorage.getItem('jafari-terminal.inspector.width')).toBe('316');
    fireEvent.keyDown(edge, { key: 'End' });
    expect(edge).toHaveAttribute('aria-valuenow', '480');
  });

  it('offers the first server when there is none; new servers start in the group shown', async () => {
    useProfiles.setState({ profiles: [], loaded: true });
    useUi.setState({ serversScope: { type: 'group', id: 'dev' } });
    renderView();
    expect(screen.getByText('Серверов пока нет')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Добавить сервер' }));
    expect(useEditors.getState()).toMatchObject({ profile: 'new', profileGroup: 'dev' });
    const dialog = await screen.findByRole('dialog', { name: 'Новый сервер' });
    expect(within(dialog).getByLabelText('Группа')).toHaveTextContent('Dev');
  });

  it('filters the table by name, address, user or group; Escape clears', async () => {
    const { names } = renderView();
    const field = screen.getByRole('searchbox', { name: 'Фильтр таблицы серверов' });
    const user = userEvent.setup();
    await user.type(field, 'prod');
    expect(names()).toEqual(['db', 'web']);
    expect(screen.getByText('2 из 3 серверов')).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, ':2222');
    expect(names()).toEqual(['db']);
    await user.clear(field);
    await user.type(field, 'nothing');
    // Only the table's «empty» row is left.
    expect(names().filter(Boolean)).toEqual([]);
    expect(screen.getByText('Нет серверов по запросу «nothing»')).toBeInTheDocument();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(names()).toEqual(['db', 'stage', 'web']);
  });

  it('the inspector shows the last known metrics as the chips do, with their age', () => {
    const at = Date.now() - 3 * 3_600_000;
    useMetrics.setState({
      byProfile: {
        db: {
          at,
          sample: {
            at,
            cpu: 69.6,
            mem: 50,
            memUsed: 1024 ** 3,
            memTotal: 2 * 1024 ** 3,
            disk: 95,
            diskUsed: 19 * 1024 ** 3,
            diskSize: 20 * 1024 ** 3,
            load1: 0.5,
            load5: 0.4,
            load15: 0.3,
            rx: null,
            tx: null,
            uptime: 7200,
          },
          info: {
            os: 'Debian 12',
            kernel: 'Linux 6.1',
            cpus: 2,
            shell: 'bash',
            updates: { total: 3, security: 0 },
            hostname: 'db',
          },
        },
      },
    });
    useUi.setState({ serverSelection: ['db'], focusedServer: 'db' });
    renderView();
    const metrics = screen.getByRole('region', { name: 'Показатели' });
    expect(metrics).toHaveTextContent('Данные 3 ч назад');
    // (toHaveTextContent folds the no-break spaces.)
    expect(metrics).toHaveTextContent('CPU70% · 2 CPU');
    expect(metrics).toHaveTextContent('RAM50% · 1.0 ГБ из 2.0 ГБ');
    expect(metrics).toHaveTextContent('Диск /95%');
    expect(metrics).toHaveTextContent('Обновления3 обновления');
    expect(metrics).toHaveTextContent('ОСDebian 12');

    act(() => useUi.setState({ serverSelection: ['stage'], focusedServer: 'stage' }));
    expect(screen.getByRole('region', { name: 'Показатели' })).toHaveTextContent(
      'нет — подключитесь к серверу',
    );
  });

  it('the inspector’s «more» button opens the server menu', async () => {
    useUi.setState({ serverSelection: ['web'], focusedServer: 'web' });
    renderView();
    const inspector = screen.getByRole('complementary', { name: 'Инспектор' });
    await userEvent
      .setup()
      .click(within(inspector).getByRole('button', { name: 'Другие действия' }));
    await waitFor(() => expect(menuLabels()).toContain('Дублировать'));
    expect(menuLabels()).toContain('Удалить');
  });
});
