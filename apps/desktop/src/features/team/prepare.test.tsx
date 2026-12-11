import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo, TeamStatus } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { choose } from '../../test/choose';
import { installFakeCore } from '../../test/fakeCore';
import { signedInStatus, teamServer } from '../../test/fakeTeam';
import { resetMenus } from '../../test/nativeMenu';
import { useSudoStore } from '../server/sudo';
import { EMPTY } from '../workspace/layout';
import { teamServerMenu } from './connect';
import { canPrepareServers, closePrepare, openPrepare, stepLines, usePrepare } from './prepare';
import { TeamDialogs } from './TeamDialogs';
import { TeamServersPanel } from './TeamServersPanel';
import { useTeamUi } from './ui';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
vi.mock('../terminal/registry', async (original) => ({
  ...(await original<typeof import('../terminal/registry')>()),
  createTerm: () => ({ term: { write: () => {}, focus: () => {} }, dispose: () => {} }),
  getTerm: () => undefined,
}));
vi.mock('../smartviz/attach', () => ({ attachSmartViz: () => {}, detachSmartViz: () => {} }));

const WEB = teamServer({ id: 'web1', name: 'web-1' });
const SERVERS = [WEB, teamServer({ id: 'db', name: 'billing-db' })];

const withRole = (role: NonNullable<TeamStatus['member']>['role']): TeamStatus => {
  const s = signedInStatus();
  return { ...s, member: { ...s.member!, role } };
};

/** A connected session of a personal profile, and (optionally) a team one. */
function sessions(team = false) {
  const own: SessionInfo = {
    id: 's-own',
    kind: {
      type: 'ssh',
      profileId: 'p1',
      profileName: 'my-web',
      host: 'web1.acme.test',
      port: 22,
      username: 'ops',
      viaJump: false,
    },
    title: 'my-web',
    state: 'connected',
    exit: null,
    error: null,
    createdAt: 1,
    revision: 1,
    logging: null,
  };
  const all: Record<string, SessionInfo> = { [own.id]: own };
  if (team)
    all['team-sess-1'] = {
      ...own,
      id: 'team-sess-1',
      kind: {
        ...own.kind,
        profileId: 'team:db:deploy',
        profileName: 'billing-db',
        teamServerId: 'db',
      },
    } as SessionInfo;
  useSessions.setState({ sessions: all, remoteTitles: {} });
}

async function show(status = withRole('admin')) {
  const core = installFakeCore([], { team: { status, servers: SERVERS } });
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

const wizard = () => screen.findByRole('dialog', { name: 'Подготовить сервер' });
const step = (name: string) => document.querySelector(`[data-step="${name}"]`);

/** Opens the wizard on web-1 over the personal session and shows the plan. */
async function toPlan(user: ReturnType<typeof userEvent.setup>) {
  act(() => openPrepare({ serverId: 'web1', sessionId: 's-own' }));
  const dialog = await wizard();
  await user.click(within(dialog).getByRole('button', { name: 'Показать план' }));
  await within(dialog).findByTestId('prepare-files');
  return dialog;
}

/** From the plan to the last step before the run, with the confirmation ticked. */
async function toConfirm(user: ReturnType<typeof userEvent.setup>, sudo?: string) {
  const dialog = await toPlan(user);
  await user.click(within(dialog).getByRole('button', { name: 'Далее' }));
  if (sudo) await choose(user, within(dialog).getByRole('combobox', { name: 'Права' }), sudo);
  await user.click(within(dialog).getByRole('checkbox'));
  return dialog;
}

describe('«Подготовить сервер»', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMenus();
    act(() => closePrepare());
    usePrepare.setState({ open: false, running: false, outcome: null, error: null, stage: 'pick' });
    useSudoStore.setState({ bySession: {} });
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
    useLayout.setState({ layout: EMPTY, starting: {} });
    sessions();
  });

  it('is offered to the owner and administrators only', async () => {
    for (const [role, may] of [
      ['owner', true],
      ['admin', true],
      ['auditor', false],
      ['member', false],
    ] as const)
      expect(canPrepareServers(withRole(role)), role).toBe(may);
    expect(canPrepareServers(null)).toBe(false);
    expect(canPrepareServers({ ...withRole('admin'), state: 'needsSignIn' })).toBe(false);

    await show(withRole('member'));
    expect(screen.queryByRole('button', { name: 'Подготовить сервер' })).toBeNull();
    expect(menuText(teamServerMenu(WEB))).not.toMatch(/Подготовить/);
  });

  it('opens from the page and from a server’s menu, with that server picked', async () => {
    const { user } = await show();
    expect(menuText(teamServerMenu(WEB))).toContain('Подготовить сервер для команды…');
    await user.click(screen.getByRole('button', { name: 'Подготовить сервер' }));
    const dialog = await wizard();
    // What will happen and what it takes, before anything is asked of the server.
    expect(dialog).toHaveTextContent('Шаг 1 из 4');
    expect(dialog).toHaveTextContent('OpenSSH 8.2 или новее');
    expect(dialog).toHaveTextContent('Права root');
    expect(dialog).toHaveTextContent('нет агента команды');
    expect(within(dialog).getByRole('button', { name: 'Показать план' })).toBeDisabled();
    await choose(user, within(dialog).getByRole('combobox', { name: 'Сервер команды' }), /web-1/);
    await choose(user, within(dialog).getByRole('combobox', { name: 'Личная сессия' }), /my-web/);
    expect(within(dialog).getByRole('button', { name: 'Показать план' })).toBeEnabled();
  });

  it('only sessions of personal profiles can carry it; none — says what to do', async () => {
    sessions(true);
    const { user } = await show();
    act(() => openPrepare({ serverId: 'web1' }));
    const dialog = await wizard();
    await user.click(within(dialog).getByRole('combobox', { name: 'Личная сессия' }));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['my-web — ops@web1.acme.test']);
    await user.click(options[0]!);

    act(() => useSessions.setState({ sessions: {} }));
    expect(
      await within(dialog).findByText(/Нет подключённых SSH-сессий личных профилей/),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Показать план' })).toBeDisabled();
  });

  it('the plan shows the exact files and steps before anything changes', async () => {
    const { user, called } = await show();
    const dialog = await toPlan(user);
    expect(called('team_prepare_plan')[0]?.args).toEqual({ sessionId: 's-own', serverId: 'web1' });
    expect(called('team_prepare_apply')).toHaveLength(0);
    expect(dialog).toHaveTextContent('Шаг 2 из 4');
    const files = within(dialog).getByTestId('prepare-files');
    expect(
      within(files).getByText('/etc/ssh/sshd_config.d/50-jafari-team.conf'),
    ).toBeInTheDocument();
    expect(files).toHaveTextContent('TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub');
    expect(files).toHaveTextContent('права 0600');
    // A described file is told apart from a file's text.
    expect(files).toHaveTextContent('The key revocation list of the space, version 3');
    expect(
      within(within(dialog).getByTestId('prepare-commands')).getAllByRole('listitem'),
    ).toHaveLength(4);
    expect(dialog).toHaveTextContent('OpenSSH_9.6');
    expect(dialog).toHaveTextContent('SHA256:hostkeyhostkeyhostkey');
    expect(dialog).toHaveTextContent('с командным сертификатом под пользователем deploy');
    expect(within(dialog).getByRole('button', { name: 'Далее' })).toBeEnabled();
  });

  it('blockers stop the wizard; warnings do not', async () => {
    const { user, core, called } = await show();
    core.team.setPreparePlan({
      blockers: [
        { code: 'openssh_too_old', message: 'OpenSSH 7.4 is older than 8.2' },
        { code: 'something_new', message: 'A blocker this version does not know' },
      ],
      warnings: [{ code: 'address_differs', message: 'the session address differs' }],
    });
    const dialog = await toPlan(user);
    const blockers = within(dialog).getByTestId('prepare-blockers');
    expect(blockers).toHaveAttribute('role', 'alert');
    expect(blockers).toHaveTextContent('OpenSSH на сервере старше 8.2');
    // An unknown code falls back to the core's own message.
    expect(blockers).toHaveTextContent('A blocker this version does not know');
    expect(within(dialog).getByTestId('prepare-warnings')).toHaveTextContent(
      'Сессия подключена к другому адресу',
    );
    expect(within(dialog).getByRole('button', { name: 'Далее' })).toBeDisabled();

    // Fixed on the server: the plan is read again and the way is open.
    core.team.setPreparePlan({
      warnings: [{ code: 'address_differs', message: 'the session address differs' }],
    });
    await user.click(within(dialog).getByRole('button', { name: 'Обновить план' }));
    await waitFor(() => expect(within(dialog).queryByTestId('prepare-blockers')).toBeNull());
    expect(called('team_prepare_plan')).toHaveLength(2);
    expect(within(dialog).getByRole('button', { name: 'Далее' })).toBeEnabled();
  });

  it('a refused plan is said in words and nothing goes further', async () => {
    const { user, core } = await show();
    core.team.failNext('team_prepare_plan', 'team.prepare_agent_present');
    act(() => openPrepare({ serverId: 'web1', sessionId: 's-own' }));
    const dialog = await wizard();
    await user.click(within(dialog).getByRole('button', { name: 'Показать план' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'У этого сервера есть агент команды',
    );
    expect(dialog).toHaveTextContent('Шаг 1 из 4');
  });

  it('nothing is applied without the explicit confirmation', async () => {
    const { user, called } = await show();
    const dialog = await toPlan(user);
    await user.click(within(dialog).getByRole('button', { name: 'Далее' }));
    expect(dialog).toHaveTextContent('Шаг 3 из 4');
    const apply = within(dialog).getByRole('button', { name: 'Применить' });
    expect(apply).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox'));
    expect(apply).toBeEnabled();
    await user.click(within(dialog).getByRole('checkbox'));
    expect(apply).toBeDisabled();
    expect(called('team_prepare_apply')).toHaveLength(0);
  });

  it('applies with the sudo choice, shows every step and what was verified', async () => {
    const { user, called } = await show();
    const dialog = await toConfirm(user, 'sudo без пароля');
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    await within(dialog).findByTestId('prepare-done');
    expect(called('team_prepare_apply')[0]?.args).toEqual({
      sessionId: 's-own',
      serverId: 'web1',
      sudo: { mode: 'nonInteractive' },
      confirmed: true,
    });
    for (const s of ['check', 'certificate', 'apply', 'verify', 'confirm'])
      expect(step(s), s).toHaveAttribute('data-state', 'done');
    expect(step('rollback')).toBeNull();
    const done = within(dialog).getByTestId('prepare-done');
    expect(done).toHaveTextContent('Сервер «web-1» принимает сертификаты команды');
    expect(done).toHaveTextContent(
      'Проверено пробным входом с командным сертификатом под пользователем deploy',
    );
    expect(done).toHaveTextContent('Сертификат хоста № 41 действует до');
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('a sudo password goes to the core only, and only once typed', async () => {
    const { user, called } = await show();
    const dialog = await toConfirm(user, 'sudo с паролем');
    const apply = within(dialog).getByRole('button', { name: 'Применить' });
    expect(apply).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Пароль sudo'), 'hunter2');
    await user.click(apply);
    await within(dialog).findByTestId('prepare-done');
    expect(called('team_prepare_apply')[0]?.args).toMatchObject({
      sudo: { mode: 'password', password: 'hunter2' },
    });
    // The wizard's own state never holds it.
    expect(JSON.stringify(usePrepare.getState())).not.toContain('hunter2');
    expect(dialog).not.toHaveTextContent('hunter2');
  });

  it('mid-run: the steps move, and closing says that the run goes on', async () => {
    const { user, core } = await show();
    const release = core.team.holdPrepare();
    const dialog = await toConfirm(user, 'sudo без пароля');
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(step('apply')).toHaveAttribute('data-state', 'running'));
    expect(step('check')).toHaveAttribute('data-state', 'done');
    expect(step('certificate')).toHaveAttribute('data-state', 'done');
    expect(step('verify')).toHaveAttribute('data-state', 'pending');
    expect(within(dialog).getByRole('button', { name: 'Применяется…' })).toBeDisabled();
    // No cancel is pretended.
    expect(within(dialog).queryByRole('button', { name: 'Отмена' })).toBeNull();

    // Esc does not close it silently.
    await user.keyboard('{Escape}');
    const notice = await within(dialog).findByTestId('prepare-leaving');
    expect(notice).toHaveTextContent('Подготовка ещё идёт, и остановить её нельзя');
    expect(notice).toHaveTextContent('сервер сам вернёт прежние файлы не позже чем через 180 с');
    await user.click(within(notice).getByRole('button', { name: 'Остаться' }));
    expect(within(dialog).queryByTestId('prepare-leaving')).toBeNull();
    expect(usePrepare.getState().open).toBe(true);

    // Hidden: the run goes on, and its end still reaches the person.
    await user.click(within(dialog).getByRole('button', { name: 'Скрыть окно' }));
    await user.click(
      within(await within(dialog).findByTestId('prepare-leaving')).getByRole('button', {
        name: 'Скрыть окно',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(usePrepare.getState().running).toBe(true);
    await act(async () => {
      release();
      await waitFor(() => expect(usePrepare.getState().running).toBe(false));
    });
    expect(useToasts.getState().toasts.at(-1)?.text).toBe(
      'Сервер «web-1» подготовлен: принимает сертификаты команды',
    );
    // Opened again, the wizard shows how it ended.
    act(() => openPrepare());
    expect(await within(await wizard()).findByTestId('prepare-done')).toBeInTheDocument();
  });

  it('a failed test login: rolled back, with the server’s words and its state', async () => {
    const { user, core } = await show();
    core.team.setPrepareResult('verifyFailed');
    const dialog = await toConfirm(user, 'sudo без пароля');
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    const failed = await within(dialog).findByTestId('prepare-failed');
    expect(failed).toHaveTextContent('Пробный вход с командным сертификатом не удался.');
    expect(within(failed).getByTestId('prepare-server-state')).toHaveTextContent(
      'Изменение отменено: прежние файлы уже на месте, сервер работает как до подготовки.',
    );
    expect(failed).toHaveTextContent('Сервер не принял сертификат команды');
    expect(step('apply')).toHaveAttribute('data-state', 'done');
    expect(step('verify')).toHaveAttribute('data-state', 'failed');
    expect(step('confirm')).toHaveAttribute('data-state', 'pending');
    expect(step('rollback')).toHaveAttribute('data-state', 'done');
    expect(within(dialog).queryByTestId('prepare-done')).toBeNull();
    // Back to a fresh plan, not straight to another try.
    await user.click(within(dialog).getByRole('button', { name: 'К плану' }));
    await within(dialog).findByTestId('prepare-files');
    expect(dialog).toHaveTextContent('Шаг 2 из 4');
  });

  it('sshd refused the files: its own words are shown', async () => {
    const { user, core } = await show();
    core.team.setPrepareResult('applyRejected');
    const dialog = await toConfirm(user, 'sudo без пароля');
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    const failed = await within(dialog).findByTestId('prepare-failed');
    expect(failed).toHaveTextContent('Сервер не принял новые настройки');
    expect(failed).toHaveTextContent('Bad configuration option');
    expect(step('apply')).toHaveAttribute('data-state', 'failed');
    expect(step('rollback')).toHaveAttribute('data-state', 'done');
  });

  it('the link was lost: the server rolls back by itself, and that is what is said', async () => {
    const { user, core } = await show();
    core.team.setPrepareResult('linkLost');
    const dialog = await toConfirm(user, 'sudo без пароля');
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    const failed = await within(dialog).findByTestId('prepare-failed');
    expect(within(failed).getByTestId('prepare-server-state')).toHaveTextContent(
      'Сервер сам вернёт прежние файлы не позже чем через 180 с',
    );
    expect(step('rollback')).toHaveAttribute('data-state', 'running');
    expect(step('rollback')).toHaveTextContent('сервер сделает сам');
  });

  it('root is needed: nothing changed, and the way back is to the sudo choice', async () => {
    const { user, called } = await show();
    // «Без sudo» is the default, and the fake's login user is not root.
    const dialog = await toConfirm(user);
    await user.click(within(dialog).getByRole('button', { name: 'Применить' }));
    const failed = await within(dialog).findByTestId('prepare-failed');
    expect(called('team_prepare_apply')[0]?.args).toMatchObject({ sudo: { mode: 'none' } });
    expect(failed).toHaveTextContent('Нужны права root: выберите sudo.');
    expect(failed).toHaveTextContent('На сервере ничего не изменено.');
    await user.click(within(dialog).getByRole('button', { name: 'К выбору прав' }));
    expect(dialog).toHaveTextContent('Шаг 3 из 4');
    // The confirmation is asked again.
    expect(within(dialog).getByRole('button', { name: 'Применить' })).toBeDisabled();
  });

  it('reads the step list from the events and from the error', () => {
    const states = (...args: Parameters<typeof stepLines>) =>
      stepLines(...args).map((l) => `${l.step}:${l.state}`);
    expect(states([], true, null)).toEqual([
      'check:pending',
      'certificate:pending',
      'apply:pending',
      'verify:pending',
      'confirm:pending',
    ]);
    expect(states(['check', 'certificate'], true, null).slice(0, 3)).toEqual([
      'check:done',
      'certificate:running',
      'apply:pending',
    ]);
    // Rolling back while the call is still in flight.
    expect(states(['check', 'certificate', 'apply', 'verify', 'rollback'], true, null)).toEqual([
      'check:done',
      'certificate:done',
      'apply:done',
      'verify:failed',
      'confirm:pending',
      'rollback:running',
    ]);
    // The events were missed: the error still names the step.
    expect(states([], false, { details: { step: 'apply', rollback: 'done' } })).toEqual([
      'check:done',
      'certificate:done',
      'apply:failed',
      'verify:pending',
      'confirm:pending',
      'rollback:done',
    ]);
    // Refused before anything started.
    expect(states(['check', 'failed'], false, { details: undefined })[0]).toBe('check:failed');
  });
});

/** A menu model as its labels, one per line. */
function menuText(items: ReturnType<typeof teamServerMenu>): string {
  return items
    .filter(
      (i): i is Exclude<typeof i, false | null | undefined | 'separator'> =>
        Boolean(i) && i !== 'separator',
    )
    .map((i) => i.label)
    .join('\n');
}
