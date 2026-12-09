import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamStatus } from '@jafari-terminal/shared-types';

import { useGroups } from '../../stores/groups';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { ALL_SERVERS, useUi } from '../../stores/ui';
import { installFakeCore } from '../../test/fakeCore';
import { personalStatus, signedInStatus, teamServer } from '../../test/fakeTeam';
import { menuLabels, resetMenus } from '../../test/nativeMenu';
import { startTunnel } from '../connections/commands';
import { editProfile, useEditors } from '../connections/editors';
import { useHistory } from '../connections/history';
import { importSshConfig } from '../home/hosts';
import { group, profile, tunnel } from '../sidebar/fixtures';
import { Sidebar } from '../sidebar/Sidebar';
import { EMPTY } from '../workspace/layout';
import { connectTeamServer } from './connect';
import { useTeamUi } from './ui';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
vi.mock('../terminal/registry', async (original) => ({
  ...(await original<typeof import('../terminal/registry')>()),
  createTerm: () => ({ term: { write: () => {}, focus: () => {} }, dispose: () => {} }),
  getTerm: () => undefined,
}));
vi.mock('../smartviz/attach', () => ({ attachSmartViz: () => {}, detachSmartViz: () => {} }));

const PROFILES = [profile({ id: 'own', groupId: 'mine' })];
const GROUPS = [group({ id: 'mine', name: 'Мои' })];
const SERVERS = [
  teamServer({ id: 'web1', name: 'web-1', group: 'Web', environment: 'production' }),
  teamServer({ id: 'db', name: 'billing-db', group: 'Billing', osUsers: ['postgres', 'root'] }),
  teamServer({ id: 'lone', name: 'lone' }),
];

async function show(status: TeamStatus | null) {
  const core = installFakeCore([], {
    team: { status: status ?? personalStatus(), servers: SERVERS },
    // Start-up reads the sidebar makes that the fake core does not model.
    fallback: () => null,
  });
  if (status) await act(() => useTeam.getState().load());
  render(<Sidebar />);
  const tree = screen.getByRole('tree', { name: 'Серверы и туннели' });
  await waitFor(() => expect(useHistory.getState().rows).not.toBeNull());
  const labels = () =>
    within(tree)
      .getAllByRole('treeitem')
      .map((r) => r.getAttribute('aria-label'));
  const item = (name: string) => within(tree).getByRole('treeitem', { name });
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  return { core, tree, labels, item, called };
}

describe('sidebar in team mode', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMenus();
    useProfiles.setState({ profiles: PROFILES, loaded: true });
    useGroups.setState({ groups: GROUPS, loaded: true });
    useTunnels.setState({ tunnels: [], statuses: {} });
    useHistory.setState({ rows: null, loadedAt: 0 });
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    useLayout.setState({ layout: EMPTY, starting: {} });
    useEditors.setState({ profile: null, group: null, tunnel: null });
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
    useUi.setState({ view: 'terminals', serversScope: ALL_SERVERS, serverSelection: [] });
  });

  it('personal mode: no «Команда», no indicator, no team request', async () => {
    const { labels, called } = await show(null);
    expect(labels()).toEqual([
      'Терминалы',
      'Все серверы',
      'Автоматизация',
      'Группы',
      'Мои',
      'own',
      'Туннели',
      'Добавить туннель',
      'Недавние',
    ]);
    expect(document.querySelector('[data-slot="team-indicator"]')).toBeNull();
    expect(called('team_status')).toHaveLength(0);
    expect(called('team_servers')).toHaveLength(0);
  });

  it('team mode: «Команда» is its own section, by server group, next to the personal servers', async () => {
    const { labels, item } = await show(signedInStatus());
    await waitFor(() => expect(labels()).toContain('web-1'));
    expect(labels()).toEqual([
      'Терминалы',
      'Все серверы',
      'Автоматизация',
      'Команда',
      'Billing',
      'billing-db',
      'Web',
      'web-1',
      'lone',
      'Группы',
      'Мои',
      'own',
      'Туннели',
      'Добавить туннель',
      'Недавние',
    ]);
    fireEvent.click(item('Команда'));
    expect(useUi.getState().view).toBe('team');
    expect(item('Команда')).toHaveAttribute('aria-current', 'page');
  });

  it('the sidebar search covers team servers too', async () => {
    const { labels } = await show(signedInStatus());
    await waitFor(() => expect(labels()).toContain('web-1'));
    await userEvent.setup().type(screen.getByRole('searchbox'), 'billing');
    expect(labels()).toEqual(['Команда', 'Billing', 'billing-db']);
  });

  it('Enter on a team server connects through team_connect; several OS users ask first', async () => {
    const { item, called } = await show(signedInStatus());
    await waitFor(() => expect(item('web-1')).toBeInTheDocument());
    fireEvent.doubleClick(item('web-1'));
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    expect(called('team_connect')[0]?.args).toMatchObject({ serverId: 'web1', osUser: 'deploy' });
    // The row shows the session's state, as a personal server's does.
    await waitFor(() => expect(item('web-1')).toHaveAttribute('aria-description'));

    fireEvent.doubleClick(item('billing-db'));
    await waitFor(() => expect(useTeamUi.getState().pickUser?.id).toBe('db'));
    expect(called('team_connect')).toHaveLength(1);
  });

  it('a team server’s menu has no edit, duplicate or delete', async () => {
    const { item } = await show(signedInStatus());
    await waitFor(() => expect(item('web-1')).toBeInTheDocument());
    fireEvent.contextMenu(item('web-1'));
    await waitFor(() => expect(menuLabels().length).toBeGreaterThan(0));
    expect(menuLabels()).toEqual(['Подключить', '---', 'Копировать адрес', 'Сведения']);
  });

  it.each([
    ['ok', signedInStatus(), 'Команда «Acme»: подключено'],
    [
      'expiring',
      signedInStatus({
        certificate: {
          ...signedInStatus().certificate!,
          validBefore: Math.floor(Date.now() / 1000) + 60,
        },
      }),
      'Команда «Acme»: сертификат скоро истечёт',
    ],
    ['needsSignIn', signedInStatus({ state: 'needsSignIn' }), 'Команда «Acme»: нужен вход'],
    ['offline', signedInStatus({ online: false }), 'Команда «Acme»: офлайн'],
  ] as const)('the indicator says the team state: %s', async (health, status, label) => {
    await show(status);
    const indicator = screen.getByRole('button', { name: label });
    expect(indicator).toHaveAttribute('data-health', health);
    expect(indicator).toHaveTextContent('Acme');
  });

  describe('personalServersAllowed = false', () => {
    const forbidden = () => signedInStatus({ personalServersAllowed: false });

    it('hides the personal sections (nothing is deleted) and keeps «Команда»', async () => {
      const { labels } = await show(forbidden());
      await waitFor(() => expect(labels()).toContain('web-1'));
      expect(labels()).toEqual([
        'Терминалы',
        'Автоматизация',
        'Команда',
        'Billing',
        'billing-db',
        'Web',
        'web-1',
        'lone',
      ]);
      // The profiles themselves are untouched.
      expect(useProfiles.getState().profiles).toHaveLength(1);
    });

    it('offers nothing to create in the empty-space menu', async () => {
      const { tree } = await show(forbidden());
      fireEvent.contextMenu(tree);
      expect(menuLabels()).toEqual([]);
    });

    it('refuses to create or import a personal server, with a short explanation', async () => {
      const { called } = await show(forbidden());
      act(() => editProfile('new'));
      expect(useEditors.getState().profile).toBeNull();
      expect(useToasts.getState().toasts.at(-1)?.text).toBe(
        'В пространстве «Acme» личные серверы запрещены. Они не удалены и снова станут доступны после выхода из команды.',
      );
      await act(() => importSshConfig());
      expect(called('profiles_import_ssh_config')).toHaveLength(0);
    });

    it('refuses to connect a personal server or start its tunnel; team servers still connect', async () => {
      const { called } = await show(forbidden());
      await act(() => useLayout.getState().newTab({ type: 'ssh', profileId: 'own' }));
      expect(called('session_open_ssh')).toHaveLength(0);
      expect(useToasts.getState().toasts.at(-1)?.text).toBe(
        'Не удалось открыть сессию: Личные серверы запрещены пространством команды',
      );
      await act(() => startTunnel(tunnel({ id: 't1', profileId: 'own' })));
      expect(called('tunnel_start')).toHaveLength(0);

      await act(() => connectTeamServer(SERVERS[0]!));
      expect(called('team_connect')).toHaveLength(1);
    });

    it('a space that allows personal servers changes nothing for them', async () => {
      const { called } = await show(signedInStatus());
      act(() => editProfile('new'));
      expect(useEditors.getState().profile).toBe('new');
      await act(() => useLayout.getState().newTab({ type: 'ssh', profileId: 'own' }));
      expect(called('session_open_ssh')).toHaveLength(1);
    });
  });
});
