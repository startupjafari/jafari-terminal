import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { setLocale } from '../../shared/i18n';
import { TooltipProvider } from '../../shared/ui/tooltip';
import { useFiles } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { installFakeCore } from '../../test/fakeCore';
import { gatewayRoute, signedInStatus, teamServer, TEAM_NOW } from '../../test/fakeTeam';
import { menuLabels, resetMenus } from '../../test/nativeMenu';
import { openSftpTab } from '../files/openSftp';
import { EMPTY, addTab } from '../workspace/layout';
import { describeTeamError } from './errors';
import { recordedVia, sftpBlocked } from './gateway';
import { requestVia, takeVia } from './ids';
import { sessionGatewayText, TeamRecordingBar } from './RecordingBar';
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

const DIRECT = teamServer({ id: 'web1', name: 'web-1' });
const VAULT = teamServer({ id: 'vault', name: 'vault', access: 'gateway', recorded: true });
const BOTH = teamServer({ id: 'db2', name: 'db-2', access: 'both', recorded: true });
const QUIET = teamServer({ id: 'cache', name: 'cache', access: 'both' });
const SERVERS: AccessibleServer[] = [DIRECT, VAULT, BOTH, QUIET];
const ROUTES = [gatewayRoute(VAULT), gatewayRoute(BOTH, { allowSftp: true }), gatewayRoute(QUIET)];

async function show(servers = SERVERS, routes = ROUTES) {
  const core = installFakeCore([], { team: { status: signedInStatus(), servers, routes } });
  await act(() => useTeam.getState().load());
  render(
    <TooltipProvider>
      <TeamServersPanel />
      <TeamDialogs />
    </TooltipProvider>,
  );
  await screen.findByText('web-1');
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  return { core, called, user: userEvent.setup() };
}

const row = (name: string) =>
  screen.getByText(name, { selector: 'span' }).closest('[data-slot="list-row"]') as HTMLElement;

/** The session the last `team_connect` opened, as the sessions store holds it. */
const lastSession = () => Object.values(useSessions.getState().sessions).at(-1);

function reset() {
  localStorage.clear();
  resetMenus();
  useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
  useTeamUi.setState({ signIn: false, pickUser: null, pickVia: undefined, details: null });
  useToasts.setState({ toasts: [] });
  useLayout.setState({ layout: EMPTY, starting: {} });
  useSessions.setState({ sessions: {}, remoteTitles: {} });
  useFiles.setState({ views: {}, transfers: {} });
  useUi.setState({ view: 'home' });
}

describe('«Команда»: servers behind the gateway', () => {
  beforeEach(reset);

  it('says how each server is reached and whether its sessions are recorded', async () => {
    await show();
    // A plain direct server carries no marker at all.
    expect(row('web-1').querySelector('[data-access]')).toBeNull();
    expect(row('web-1').querySelector('[data-recorded]')).toBeNull();

    expect(within(row('vault')).getByText('Через шлюз')).toHaveAttribute('data-access', 'gateway');
    expect(within(row('vault')).getByText('Сессии записываются')).toHaveAttribute(
      'title',
      'Сессии на этом сервере идут через шлюз команды и записываются.',
    );

    expect(within(row('db-2')).getByText('Напрямую или через шлюз')).toBeInTheDocument();
    // Reachable both ways: only the gateway records — the marker says so.
    expect(within(row('db-2')).getByText('Сессии записываются')).toHaveAttribute(
      'title',
      'Сессии через шлюз записываются. Обычное подключение идёт напрямую, без записи.',
    );
    expect(row('cache').querySelector('[data-recorded]')).toBeNull();
    // The row's name for a screen reader carries both facts.
    expect(row('vault')).toHaveAccessibleName(/vault.*Через шлюз.*записываются/);
  });

  it('both ways: «Подключить» goes directly, «Через шлюз (с записью)» passes via', async () => {
    const { user, called } = await show();
    await user.click(screen.getByRole('button', { name: 'Подключить: db-2' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    // No path asked: the core decides (directly for `both`).
    expect(called('team_connect')[0]?.args).not.toHaveProperty('via');
    expect(sessionGatewayText(lastSession())).toBe('');

    act(() => useUi.getState().setView('home'));
    await user.click(screen.getByRole('button', { name: 'Через шлюз (с записью): db-2' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(2));
    expect(called('team_connect')[1]?.args).toMatchObject({ serverId: 'db2', via: 'gateway' });
    expect(lastSession()?.kind).toMatchObject({ teamGateway: 'gw-1', teamRecorded: true });
    // The request was for that one connection only.
    expect(takeVia('team:db2:deploy')).toBeUndefined();
  });

  it('an unrecorded gateway is offered without the promise of a recording', async () => {
    await show();
    expect(screen.getByRole('button', { name: 'Через шлюз: cache' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /с записью\): cache/ })).toBeNull();
  });

  it('a gateway-only server never offers the direct path', async () => {
    const { user, called } = await show();
    // One button; no second way, in the row or in the menu.
    expect(
      within(row('vault'))
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Подключить: vault', 'Действия: vault']);
    fireEvent.contextMenu(row('vault'));
    await waitFor(() => expect(menuLabels()).toContain('Подключить'));
    expect(menuLabels().join('\n')).not.toMatch(/шлюз|Напрямую/);

    await user.click(screen.getByRole('button', { name: 'Подключить: vault' }));
    await waitFor(() => expect(called('team_connect')).toHaveLength(1));
    // Never `direct`: the core takes the gateway by itself.
    expect(called('team_connect')[0]?.args).not.toHaveProperty('via');
    expect(lastSession()?.kind).toMatchObject({ teamGateway: 'gw-1', teamRecorded: true });
  });

  it('the menu of a server reachable both ways has the gateway as a second command', async () => {
    await show();
    fireEvent.contextMenu(row('db-2'));
    await waitFor(() => expect(menuLabels()).toContain('Через шлюз (с записью)'));
    fireEvent.contextMenu(row('web-1'));
    await waitFor(() => expect(menuLabels()).not.toContain('Через шлюз (с записью)'));
  });

  it('the details say the path and what is recorded', async () => {
    await show();
    act(() => useTeamUi.setState({ details: BOTH }));
    const dialog = await screen.findByRole('dialog', { name: /db-2/ });
    expect(within(dialog).getByTestId('team-details-access')).toHaveTextContent(
      'Напрямую или через шлюз команды',
    );
    expect(within(dialog).getByTestId('team-details-access')).toHaveTextContent(
      'Сессии через шлюз записываются.',
    );
  });

  it('knows before connecting which path is recorded', () => {
    expect(recordedVia(VAULT)).toBe(true);
    expect(recordedVia(BOTH)).toBe(false);
    expect(recordedVia(BOTH, 'gateway')).toBe(true);
    expect(recordedVia(QUIET, 'gateway')).toBe(false);
    expect(recordedVia(DIRECT, 'gateway')).toBe(false);
  });

  it('the path asked for is taken once', () => {
    requestVia('team:db2:deploy', 'gateway');
    expect(takeVia('team:db2:deploy')).toBe('gateway');
    expect(takeVia('team:db2:deploy')).toBeUndefined();
    requestVia('team:db2:deploy', 'auto');
    expect(takeVia('team:db2:deploy')).toBeUndefined();
  });
});

function session(over: Partial<Extract<SessionInfo['kind'], { type: 'ssh' }>> = {}): SessionInfo {
  return {
    id: 's1',
    kind: {
      type: 'ssh',
      profileId: 'team:vault:deploy',
      profileName: 'vault',
      host: 'vault.acme.test',
      port: 22,
      username: 'deploy',
      viaJump: false,
      teamServerId: 'vault',
      ...over,
    },
    title: 'vault',
    state: 'connected',
    exit: null,
    error: null,
    createdAt: 1,
    revision: 1,
    logging: null,
  };
}

function catalog(routes = ROUTES) {
  useTeam.setState({
    status: signedInStatus(),
    catalog: { servers: SERVERS, syncedAt: TEAM_NOW, routes },
    catalogPhase: 'ready',
    catalogError: null,
  });
}

describe('a session through the gateway', () => {
  beforeEach(() => {
    reset();
    installFakeCore();
    catalog();
  });

  it('a recorded session says so for as long as it lives, in every state', () => {
    const recorded = session({ teamGateway: 'gw-1', teamRecorded: true });
    const { rerender } = render(<TeamRecordingBar session={recorded} />);
    const bar = screen.getByTestId('team-recording');
    expect(bar).toHaveAttribute('role', 'status');
    expect(bar).toHaveTextContent('Сессия записывается');
    expect(bar).toHaveTextContent('через шлюз «gw-1»');
    // Not a toast: nothing to dismiss it with.
    expect(within(bar).queryByRole('button')).toBeNull();
    for (const state of ['connecting', 'reconnecting', 'disconnected'] as const) {
      rerender(<TeamRecordingBar session={{ ...recorded, state }} />);
      expect(screen.getByTestId('team-recording')).toHaveTextContent('Сессия записывается');
    }
  });

  it('claims the output only: nothing says that keystrokes are recorded', () => {
    render(<TeamRecordingBar session={session({ teamGateway: 'gw-1', teamRecorded: true })} />);
    const bar = screen.getByTestId('team-recording');
    expect(bar).toHaveTextContent('шлюз сохраняет всё, что выводит терминал');
    expect(bar.textContent).not.toMatch(/записывается ввод|нажатия записываются/i);
    // The tooltip is honest about what the app does not know.
    expect(bar.title).toContain('приложению это не сообщается');
  });

  it('a direct session and a personal one have no such line', () => {
    const { container, rerender } = render(<TeamRecordingBar session={session()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(
      <TeamRecordingBar session={session({ teamServerId: undefined, teamRecorded: true })} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('an unrecorded gateway session shows a line only when files are off', () => {
    const { container, rerender } = render(
      <TeamRecordingBar session={session({ teamServerId: 'db2', teamGateway: 'gw-1' })} />,
    );
    // The route of db-2 allows SFTP: nothing to warn about.
    expect(container).toBeEmptyDOMElement();
    rerender(
      <TeamRecordingBar session={session({ teamServerId: 'cache', teamGateway: 'gw-1' })} />,
    );
    const bar = screen.getByTestId('team-recording');
    expect(bar).toHaveTextContent('через шлюз «gw-1» · передача файлов выключена');
    expect(bar).not.toHaveTextContent('Сессия записывается');
  });

  it('the session’s details name the gateway and the recording', () => {
    expect(sessionGatewayText(session({ teamGateway: 'gw-1', teamRecorded: true }))).toBe(
      'через шлюз «gw-1», сессия записывается',
    );
    expect(sessionGatewayText(session({ teamGateway: 'gw-1' }))).toBe('через шлюз «gw-1»');
    expect(sessionGatewayText(session())).toBe('');
  });

  it('files are off through a gateway whose route does not allow SFTP', () => {
    expect(sftpBlocked(session({ teamGateway: 'gw-1' }))).toBe(true);
    expect(sftpBlocked(session({ teamServerId: 'db2', teamGateway: 'gw-1' }))).toBe(false);
    // Direct and personal sessions are never gated here.
    expect(sftpBlocked(session())).toBe(false);
    expect(sftpBlocked(session({ teamServerId: undefined }))).toBe(false);
    // No route in the cache: not known to be allowed.
    catalog([]);
    expect(sftpBlocked(session({ teamServerId: 'db2', teamGateway: 'gw-1' }))).toBe(true);
  });

  it('«Открыть SFTP» explains instead of opening a tab the gateway would refuse', async () => {
    const open = async (info: SessionInfo) => {
      useSessions.setState({ sessions: { [info.id]: info }, remoteTitles: {} });
      useLayout.setState({
        layout: addTab(EMPTY, {
          id: 'pa',
          spec: { type: 'ssh', profileId: info.kind.type === 'ssh' ? info.kind.profileId : '' },
          sessionId: info.id,
        }),
      });
      await openSftpTab({ sessionId: info.id });
      return useLayout.getState().layout.tabs.filter((x) => x.kind === 'sftp').length;
    };
    expect(await open(session({ teamGateway: 'gw-1', teamRecorded: true }))).toBe(0);
    expect(useToasts.getState().toasts.at(-1)?.text).toBe(
      'Передача файлов через шлюз для этого сервера не разрешена администратором пространства. Терминал работает как обычно.',
    );
    expect(await open(session({ teamServerId: 'db2', teamGateway: 'gw-1' }))).toBe(1);
  });
});

describe('phase 3 errors in plain words', () => {
  afterEach(() => setLocale('ru'));

  const CODES = [
    'team.gateway_only',
    'team.gateway_unavailable',
    'team.gateway_ticket_unavailable',
    'team.sftp_not_allowed',
    'team.end_grant_unsupported',
    'team.prepare_not_confirmed',
    'team.prepare_needs_personal_session',
    'team.prepare_agent_present',
    'team.prepare_unsupported',
    'team.prepare_probe_failed',
    'team.prepare_blocked',
    'team.prepare_bad_material',
    'team.prepare_needs_root',
    'team.prepare_busy',
    'team.prepare_no_snapshot',
    'team.prepare_failed',
    'team.prepare_rolled_back',
    'team.prepare_verify_failed',
  ];

  it.each(['ru', 'en'] as const)('every new code has a text (%s)', (locale) => {
    setLocale(locale);
    const texts = CODES.map((code) => describeTeamError({ code }));
    for (const [i, text] of texts.entries()) {
      expect(text, CODES[i]).toBeTruthy();
      // Words, not the code.
      expect(text).not.toContain('team.');
    }
    expect(new Set(texts).size).toBe(CODES.length);
  });

  it('says what to do, not what failed inside', () => {
    expect(describeTeamError({ code: 'team.gateway_only' })).toBe(
      'К этому серверу можно подключиться только через шлюз команды — напрямую нельзя.',
    );
    expect(describeTeamError({ code: 'team.prepare_needs_root' })).toBe(
      'Нужны права root: выберите sudo.',
    );
    setLocale('en');
    expect(describeTeamError({ code: 'team.gateway_unavailable' })).toMatch(
      /^The gateway cannot be used right now/,
    );
  });

  it('names a refused connection ticket in plain words (TD-042)', () => {
    expect(describeTeamError({ code: 'ssh.gateway_ticket_refused' })).toMatch(/билет подключения/);
    expect(describeTeamError({ code: 'team.gateway_ticket_unavailable' })).toMatch(
      /одноразовый билет/,
    );
    setLocale('en');
    expect(describeTeamError({ code: 'ssh.gateway_ticket_refused' })).toMatch(/connection ticket/);
  });
});
