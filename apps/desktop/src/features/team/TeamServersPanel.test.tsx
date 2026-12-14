import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamStatus } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { installFakeCore } from '../../test/fakeCore';
import { signedInStatus, teamServer, TEAM_NOW } from '../../test/fakeTeam';
import { chooseMenuItem, menuLabels, resetMenus } from '../../test/nativeMenu';
import { EMPTY } from '../workspace/layout';
import { tabTitle } from '../workspace/titles';
import { formatTeamTime } from './format';
import { TeamDialogs } from './TeamDialogs';
import { TeamServersPanel } from './TeamServersPanel';
import { useTeamUi } from './ui';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
// No canvas in jsdom: the terminal itself is not under test here.
vi.mock('../terminal/registry', async (original) => ({
  ...(await original<typeof import('../terminal/registry')>()),
  createTerm: () => ({ term: { write: () => {}, focus: () => {} }, dispose: () => {} }),
  getTerm: () => undefined,
}));
vi.mock('../smartviz/attach', () => ({ attachSmartViz: () => {}, detachSmartViz: () => {} }));

const SERVERS: AccessibleServer[] = [
  teamServer({ id: 'web1', name: 'web-1', group: 'Web', environment: 'production' }),
  teamServer({ id: 'web2', name: 'web-2', group: 'Web', environment: 'staging' }),
  teamServer({
    id: 'db',
    name: 'billing-db',
    group: 'Billing',
    host: '192.0.2.5',
    port: 2222,
    environment: 'testing',
    osUsers: ['postgres', 'root'],
    notes: 'Только чтение в рабочее время',
  }),
  teamServer({ id: 'lone', name: 'lone', osUsers: [] }),
];

async function show(status: TeamStatus = signedInStatus(), servers = SERVERS) {
  const core = installFakeCore([], { team: { status, servers } });
  await act(() => useTeam.getState().load());
  render(
    <TooltipProvider>
      <TeamServersPanel />
      <TeamDialogs />
    </TooltipProvider>,
  );
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  return { core, called, user: userEvent.setup() };
}

const row = (name: string) =>
  screen.getByText(name, { selector: 'span' }).closest('[data-slot="list-row"]') as HTMLElement;

describe('«Команда»: the team servers', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMenus();
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
    useLayout.setState({ layout: EMPTY, starting: {} });
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    useUi.setState({ view: 'home' });
  });

  it('renders nothing in the personal mode', () => {
    const { container } = render(<TeamServersPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists the servers by server group with the app’s environment badges', async () => {
    await show();
    const panel = await screen.findByRole('region', { name: 'Серверы команды' });
    await within(panel).findByText('web-1');
    expect(
      within(panel)
        .getAllByRole('region')
        .map((s) => s.getAttribute('aria-label')),
    ).toEqual(['Billing', 'Web', 'Без группы']);
    // The same badges as personal servers: PROD / STAGE / TEST (`testing` → TEST).
    expect(within(row('web-1')).getByRole('img', { name: 'Production' })).toHaveTextContent('PROD');
    expect(within(row('web-2')).getByRole('img', { name: 'Staging' })).toHaveTextContent('STAGE');
    expect(within(row('billing-db')).getByRole('img', { name: 'Test' })).toHaveTextContent('TEST');
    expect(within(row('billing-db')).getByText('192.0.2.5:2222')).toBeInTheDocument();
    expect(within(panel).getByText('Серверов: 4')).toBeInTheDocument();
    // Read-only: nothing edits, duplicates or deletes.
    expect(within(panel).getByText(/здесь его изменить нельзя/)).toBeInTheDocument();
    for (const name of [/Изменить/, /Удалить/, /Дублировать/, /Добавить/])
      expect(within(panel).queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('searches by name, address and group; an empty result offers to reset', async () => {
    const { user } = await show();
    const search = await screen.findByRole('searchbox', { name: 'Поиск по серверам команды' });
    await user.type(search, 'billing');
    expect(screen.queryByText('web-1')).not.toBeInTheDocument();
    expect(screen.getByText('billing-db')).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'no-such');
    expect(screen.getByText('Ничего не найдено')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(screen.getByText('web-1')).toBeInTheDocument();
  });

  it('one OS user: «Подключить» opens a session tab through team_connect', async () => {
    const { user, called } = await show();
    await user.click(await screen.findByRole('button', { name: 'Подключить: web-1' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    expect(called('team_connect')[0]?.args).toMatchObject({ serverId: 'web1', osUser: 'deploy' });
    expect(called('session_open_ssh')).toHaveLength(0);
    expect(useUi.getState().view).toBe('terminals');
    // An ordinary tab, titled with the server and the OS user.
    const { layout } = useLayout.getState();
    await waitFor(() =>
      expect(Object.values(useLayout.getState().layout.panes)[0]?.sessionId).toBeTruthy(),
    );
    expect(layout.tabs).toHaveLength(1);
    expect(Object.values(layout.panes)[0]?.spec).toEqual({
      type: 'ssh',
      profileId: 'team:web1:deploy',
    });
    expect(tabTitle(useLayout.getState().layout, useLayout.getState().layout.tabs[0]!)).toBe(
      'web-1 · deploy',
    );
  });

  it('several OS users: asks which one, then remembers the choice for that server', async () => {
    const { user, called } = await show();
    await user.click(await screen.findByRole('button', { name: 'Подключить: billing-db' }));
    const dialog = await screen.findByRole('dialog', { name: 'Подключиться к «billing-db»' });
    expect(called('team_connect')).toHaveLength(0);
    await user.click(within(dialog).getByRole('combobox', { name: 'Пользователь ОС' }));
    await user.click(await screen.findByRole('option', { name: 'root' }));
    await user.click(within(dialog).getByRole('button', { name: 'Подключиться' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    expect(called('team_connect')[0]?.args).toMatchObject({ serverId: 'db', osUser: 'root' });

    // Next time: straight to the remembered user.
    act(() => useUi.getState().setView('home'));
    await user.click(screen.getByRole('button', { name: 'Подключить: billing-db' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(2));
    expect(called('team_connect')[1]?.args).toMatchObject({ osUser: 'root' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('the context menu: connect, connect as…, copy the address, details — nothing else', async () => {
    const { called } = await show();
    await screen.findByText('billing-db');
    fireEvent.contextMenu(row('billing-db'));
    await waitFor(() => expect(menuLabels()).toContain('Подключить'));
    expect(menuLabels()).toEqual([
      'Подключить',
      'Подключить как… ▸',
      '  ☐ postgres',
      '  ☐ root',
      '---',
      'Копировать адрес',
      'Сведения',
    ]);
    await chooseMenuItem('Подключить как…', 'postgres');
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    expect(called('team_connect')[0]?.args).toMatchObject({ serverId: 'db', osUser: 'postgres' });
  });

  it('details: the catalog entry, and that saved tunnels are not available yet', async () => {
    await show();
    await screen.findByText('billing-db');
    fireEvent.contextMenu(row('billing-db'));
    await waitFor(() => expect(menuLabels()).toContain('Сведения'));
    await chooseMenuItem('Сведения');
    const dialog = await screen.findByRole('dialog', { name: 'Сервер команды «billing-db»' });
    expect(within(dialog).getByText('192.0.2.5:2222')).toBeInTheDocument();
    expect(within(dialog).getByText('postgres, root')).toBeInTheDocument();
    expect(within(dialog).getByText('Только чтение в рабочее время')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Сохранённые туннели для серверов команды пока недоступны/),
    ).toBeInTheDocument();
  });

  it('a server with no allowed OS user cannot be connected', async () => {
    await show();
    expect(await screen.findByRole('button', { name: 'Подключить: lone' })).toBeDisabled();
  });

  it('«Обновить» syncs the catalog; a failure keeps the list and says why', async () => {
    const { core, user, called } = await show();
    await screen.findByText('web-1');
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(called('team_servers').at(-1)?.args).toEqual({ refresh: true }));
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toBe('Список серверов команды обновлён'),
    );

    core.team.failNext('team_servers', 'team.server_error');
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Team Server ответил ошибкой');
    expect(screen.getByText('web-1')).toBeInTheDocument();
  });

  it('empty: says the administrator has given no access yet', async () => {
    await show(signedInStatus(), []);
    expect(await screen.findByText('Доступных серверов нет')).toBeInTheDocument();
  });

  it('the catalog cannot be read at all: an error with «Повторить»', async () => {
    const core = installFakeCore([], { team: { status: signedInStatus(), servers: SERVERS } });
    core.team.failNext('team_servers', 'team.protocol');
    await act(() => useTeam.getState().load());
    render(<TeamServersPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не удалось получить серверы команды',
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('web-1')).toBeInTheDocument();
  });

  it('offline with a valid certificate: the saved list, still connectable', async () => {
    await show(signedInStatus({ online: false }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      `Team Server недоступен — показан сохранённый список от ${formatTeamTime(TEAM_NOW)}.`,
    );
    expect(screen.getByRole('button', { name: 'Подключить: web-1' })).toBeEnabled();
  });

  it('certificate expired while the Team Server is unreachable: says exactly that, no connecting', async () => {
    const base = signedInStatus();
    const { user, called } = await show({
      ...base,
      online: false,
      certificate: { ...base.certificate!, state: 'expired', validBefore: TEAM_NOW - 10 },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Сертификат истёк, а Team Server недоступен — получить новый сейчас нельзя.',
    );
    expect(screen.getByRole('button', { name: 'Подключить: web-1' })).toBeDisabled();
    // The keyboard path is refused too.
    fireEvent.doubleClick(row('web-1'));
    await user.keyboard('{Enter}');
    expect(called('team_connect')).toHaveLength(0);
  });

  it('the session ended: the list is hidden behind a prompt to sign in again', async () => {
    const { user } = await show(signedInStatus({ state: 'needsSignIn' }));
    expect(screen.getByText('Сессия закончилась')).toBeInTheDocument();
    expect(screen.queryByText('web-1')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Войти снова' }));
    expect(useTeamUi.getState().signIn).toBe(true);
  });

  it('the device waits for approval: says so and re-checks on demand', async () => {
    const base = signedInStatus();
    const { user, called } = await show({
      ...base,
      device: { ...base.device!, status: 'pending' },
      certificate: null,
    });
    expect(screen.getByText('Устройство ждёт подтверждения администратора')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Проверить' }));
    await waitFor(() => expect(called('team_refresh')).toHaveLength(1));
  });
});
