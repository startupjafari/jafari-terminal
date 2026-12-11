import { emit } from '@tauri-apps/api/event';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent, TeamStatus } from '@jafari-terminal/shared-types';
import type { AccessRequest } from '@jafari-terminal/shared-types/team';

import { CORE_EVENT } from '../../ipc/events';
import { TooltipProvider } from '../../shared/ui/tooltip';
import { useTeam } from '../../stores/team';
import { useTeamAccess } from '../../stores/teamAccess';
import { useToasts } from '../../stores/toasts';
import { choose } from '../../test/choose';
import { installFakeCore } from '../../test/fakeCore';
import { accessRequest, requestableAccess, signedInStatus, TEAM_NOW } from '../../test/fakeTeam';
import {
  accessTargets,
  durationChoices,
  formatDuration,
  requestState,
  validateAccessForm,
} from './access';
import { TeamIndicator } from './TeamIndicator';
import { TeamView } from './TeamView';
import { useTeamUi } from './ui';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
// No canvas in jsdom: the terminal itself is not under test here.
vi.mock('../terminal/registry', async (original) => ({
  ...(await original<typeof import('../terminal/registry')>()),
  createTerm: () => ({ term: { write: () => {}, focus: () => {} }, dispose: () => {} }),
  getTerm: () => undefined,
}));
vi.mock('../smartviz/attach', () => ({ attachSmartViz: () => {}, detachSmartViz: () => {} }));

/** A member of a phase 2 space; `approver` may also decide others' requests. */
function member(over: Partial<TeamStatus> = {}, approver = false): TeamStatus {
  return signedInStatus({
    capabilities: { openAdmin: false, approveAccess: approver, requestAccess: true },
    ...over,
  });
}

const bob = (over: Partial<AccessRequest> & { id: string }) =>
  accessRequest({ memberId: 'm2', memberLogin: 'bob', ...over });

async function show(
  status: TeamStatus,
  team: {
    requests?: AccessRequest[];
    inbox?: AccessRequest[];
    accessSupported?: boolean;
    handoff?: 'on' | 'disabled' | 'unsupported';
  } = {},
) {
  const core = installFakeCore([], {
    team: { status, requestable: requestableAccess(), ...team },
  });
  await act(() => useTeam.getState().load());
  render(
    <TooltipProvider>
      <TeamView />
      <TeamIndicator />
    </TooltipProvider>,
  );
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  const lastToast = () => useToasts.getState().toasts.at(-1)?.text;
  return { core, called, lastToast, user: userEvent.setup() };
}

const tabs = () => screen.getByRole('group', { name: 'Разделы команды' });
const requestRow = (id: string) =>
  document.querySelector(`[data-request="${id}"]`) as HTMLElement | null;

describe('access on request: the rules of the form', () => {
  it('offers each target once, with the longest limit any policy gives it', () => {
    const targets = accessTargets([
      ...requestableAccess(),
      {
        policyId: 'p-prod-long',
        policyName: 'Long production',
        environments: ['production'],
        groups: [],
        maxDurationSecs: 8 * 3600,
      },
    ]);
    expect(targets.map((x) => [x.key, x.maxSecs])).toEqual([
      ['env:production', 8 * 3600],
      ['group:g-billing', 3600],
    ]);
  });

  it('durations stay within 5 minutes and the policy maximum', () => {
    expect(durationChoices(3600)).toEqual([300, 900, 1800, 3600]);
    expect(durationChoices(45 * 60)).toEqual([300, 900, 1800, 2700]);
    expect(durationChoices(120)).toEqual([]);
    expect(formatDuration(90 * 60)).toBe('1 ч 30 мин');
    expect(formatDuration(2 * 86400)).toBe('2 дн');
  });

  it('mirrors the core: one target, 5 minutes … the maximum, a reason of 1–500 characters', () => {
    const [prod] = accessTargets(requestableAccess());
    expect(validateAccessForm({ target: null, durationSecs: 3600, reason: '' })).toEqual({
      target: 'Выберите окружение или группу.',
      reason: 'Напишите, зачем нужен доступ.',
    });
    expect(validateAccessForm({ target: prod!, durationSecs: 60, reason: 'x' })).toEqual({
      duration: 'Не меньше 5 минут.',
    });
    expect(validateAccessForm({ target: prod!, durationSecs: 5 * 3600, reason: 'x' })).toEqual({
      duration: 'Не больше 4 ч.',
    });
    expect(validateAccessForm({ target: prod!, durationSecs: 600, reason: '   ' }).reason).toBe(
      'Напишите, зачем нужен доступ.',
    );
    expect(
      validateAccessForm({ target: prod!, durationSecs: 600, reason: 'я'.repeat(501) }).reason,
    ).toBe('Не больше 500 символов.');
    expect(
      validateAccessForm({ target: prod!, durationSecs: 600, reason: 'я'.repeat(500) }),
    ).toEqual({});
  });

  it('an approved request is in force until its grant ends, then it has ended', () => {
    const r = accessRequest({ id: 'a', status: 'approved', grantExpiresAt: TEAM_NOW + 60 });
    expect(requestState(r, TEAM_NOW)).toBe('active');
    expect(requestState(r, TEAM_NOW + 61)).toBe('ended');
  });
});

describe('«Команда» → «Доступ по запросу»', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamAccess.getState().reset();
    useTeamUi.setState({ tab: 'servers', signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  it('is there only when the core says the member may ask', async () => {
    await show(signedInStatus());
    // Phase 1 space: servers only, no part switcher.
    expect(screen.queryByRole('group', { name: 'Разделы команды' })).not.toBeInTheDocument();
  });

  it('checks the form before anything is sent, then sends exactly what the core expects', async () => {
    const { user, called, lastToast } = await show(member());
    await user.click(within(tabs()).getByRole('button', { name: /Доступ по запросу/ }));
    const form = await screen.findByRole('form', { name: 'Запросить доступ' });

    await user.click(within(form).getByRole('button', { name: 'Отправить запрос' }));
    expect(within(form).getByText('Выберите окружение или группу.')).toBeInTheDocument();
    expect(within(form).getByText('Напишите, зачем нужен доступ.')).toBeInTheDocument();
    expect(called('team_access_request')).toHaveLength(0);

    await choose(
      user,
      within(form).getByRole('combobox', { name: 'Что нужно' }),
      'Группа «Billing»',
    );
    // The group's policy allows an hour at most.
    expect(within(form).getByText('Не больше 1 ч — так задано политикой.')).toBeInTheDocument();
    await choose(user, within(form).getByRole('combobox', { name: 'На сколько' }), '30 мин');
    await user.type(within(form).getByLabelText('Зачем'), '  INC-7: billing is down  ');
    expect(within(form).getByText('22 из 500')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Отправить запрос' }));

    await waitFor(() => expect(called('team_access_request')).toHaveLength(1));
    expect(called('team_access_request')[0]?.args).toEqual({
      input: {
        environment: null,
        groupId: 'g-billing',
        durationSecs: 1800,
        reason: 'INC-7: billing is down',
      },
    });
    expect(lastToast()).toBe('Запрос отправлен — ждём решения');
    const list = screen.getByTestId('team-my-requests');
    expect(within(list).getByText('Группа «Billing»')).toBeInTheDocument();
    expect(within(list).getByText('Ждёт решения')).toBeInTheDocument();
    // The badge count follows (TeamStatus.access).
    await waitFor(() => expect(useTeam.getState().status?.access.pendingMine).toBe(1));
    // Honest about what happens next.
    expect(screen.getByText(/сертификат обновится сам примерно за 30 секунд/)).toBeInTheDocument();
    expect(screen.getByText(/может прекратить доступ раньше срока/)).toBeInTheDocument();
  });

  it('says every status in words, with the time left of a grant in force', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const { user } = await show(member(), {
      requests: [
        accessRequest({ id: 'p', status: 'pending' }),
        accessRequest({
          id: 'a',
          status: 'approved',
          decidedByLogin: 'root',
          decidedAt: TEAM_NOW,
          grantExpiresAt: future,
        }),
        accessRequest({ id: 'e', status: 'approved', grantExpiresAt: 1_000_000_000 }),
        accessRequest({
          id: 'd',
          status: 'denied',
          decidedByLogin: 'root',
          comment: 'Use staging first',
        }),
        accessRequest({ id: 'x', status: 'expired' }),
        accessRequest({ id: 'c', status: 'cancelled' }),
        accessRequest({ id: 'r', status: 'revoked', decidedByLogin: 'root' }),
      ],
    });
    await user.click(within(tabs()).getByRole('button', { name: /Доступ по запросу/ }));
    await screen.findByTestId('team-my-requests');
    const state = (id: string) => requestRow(id)?.getAttribute('data-state');
    expect(['p', 'a', 'e', 'd', 'x', 'c', 'r'].map(state)).toEqual([
      'pending',
      'active',
      'ended',
      'denied',
      'expired',
      'cancelled',
      'revoked',
    ]);
    expect(
      within(requestRow('a')!).getByText(/^Действует · ещё (59 мин|1 ч)$/),
    ).toBeInTheDocument();
    expect(within(requestRow('e')!).getByText('Закончился')).toBeInTheDocument();
    expect(within(requestRow('d')!).getByText('Отклонён')).toBeInTheDocument();
    expect(
      within(requestRow('d')!).getByText('Комментарий root: Use staging first'),
    ).toBeInTheDocument();
    expect(within(requestRow('x')!).getByText('Истёк без решения')).toBeInTheDocument();
    expect(within(requestRow('c')!).getByText('Отозван')).toBeInTheDocument();
    expect(within(requestRow('r')!).getByText('Прекращён досрочно')).toBeInTheDocument();
    // Only a pending request can be withdrawn.
    expect(screen.getAllByRole('button', { name: 'Отозвать' })).toHaveLength(1);
    // The grant in force shows in the header, with its end.
    expect(screen.getByTestId('team-grants')).toHaveTextContent('Разрешений: 1 · до');
  });

  it('withdraws a pending request', async () => {
    const { user, called, lastToast } = await show(member(), {
      requests: [accessRequest({ id: 'p', status: 'pending' })],
    });
    await user.click(within(tabs()).getByRole('button', { name: /Доступ по запросу/ }));
    await user.click(await screen.findByRole('button', { name: 'Отозвать' }));
    await waitFor(() => expect(called('team_access_cancel')[0]?.args).toEqual({ id: 'p' }));
    await waitFor(() => expect(requestRow('p')).toHaveAttribute('data-state', 'cancelled'));
    expect(lastToast()).toBe('Запрос отозван');
    expect(screen.queryByRole('button', { name: 'Отозвать' })).not.toBeInTheDocument();
  });

  it('follows teamAccessChanged: an approval shows without any click', async () => {
    const { core, user } = await show(member(), {
      requests: [accessRequest({ id: 'p', status: 'pending' })],
    });
    await user.click(within(tabs()).getByRole('button', { name: /Доступ по запросу/ }));
    await waitFor(() => expect(requestRow('p')).toHaveAttribute('data-state', 'pending'));

    core.team.resolveRequest('p', 'approved', 'ok, 1 hour');
    await act(() => emit(CORE_EVENT, { type: 'teamAccessChanged' } satisfies CoreEvent));
    await waitFor(() => expect(requestRow('p')).toHaveAttribute('data-state', 'active'));
    expect(within(requestRow('p')!).getByText('Комментарий root: ok, 1 hour')).toBeInTheDocument();
  });

  it('a phase 1 Team Server: says access on request is not available', async () => {
    const { user } = await show(member(), { accessSupported: false });
    await user.click(within(tabs()).getByRole('button', { name: /Доступ по запросу/ }));
    expect(await screen.findByText('Доступ по запросу недоступен')).toBeInTheDocument();
  });
});

describe('«Команда» → «Ожидают решения»', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamAccess.getState().reset();
    useTeamUi.setState({ tab: 'servers', signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  it('is there only for approvers, with the count in the tab and the sidebar indicator', async () => {
    await show(member(), { inbox: [bob({ id: 'b1' })] });
    expect(within(tabs()).queryByRole('button', { name: /Ожидают решения/ })).toBeNull();
    expect(screen.queryByTestId('team-awaiting')).not.toBeInTheDocument();
  });

  it('counts: the tab and the indicator say how many await the decision', async () => {
    await show(member({}, true), { inbox: [bob({ id: 'b1' }), bob({ id: 'b2' })] });
    expect(within(tabs()).getByRole('button', { name: /Ожидают решения/ })).toHaveTextContent('2');
    expect(screen.getByTestId('team-awaiting')).toHaveTextContent('2');
    expect(
      screen.getByRole('button', { name: /Команда «Acme»: подключено; ждут вашего решения: 2/ }),
    ).toBeInTheDocument();
  });

  it('approves with the details in sight; denies with a comment', async () => {
    const { user, called, lastToast } = await show(member({}, true), {
      inbox: [
        bob({ id: 'b1', reason: 'Deploy hotfix' }),
        bob({
          id: 'b2',
          memberLogin: 'carol',
          memberId: 'm3',
          environment: null,
          groupId: 'g-billing',
          principal: 'grp-billing',
        }),
      ],
    });
    await user.click(within(tabs()).getByRole('button', { name: /Ожидают решения/ }));
    const list = await screen.findByTestId('team-inbox');
    expect(within(list).getByText('Причина: Deploy hotfix')).toBeInTheDocument();
    expect(within(list).getByText('Группа «Billing»')).toBeInTheDocument();

    await user.click(within(requestRow('b1')!).getByRole('button', { name: /^Одобрить/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Одобрить запрос bob?' });
    expect(within(dialog).getByText('Deploy hotfix')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Одобрить' }));
    await waitFor(() =>
      expect(called('team_access_decide')[0]?.args).toEqual({
        id: 'b1',
        approve: true,
        comment: '',
      }),
    );
    expect(lastToast()).toBe('Запрос одобрен: доступ у bob появится примерно через 30 секунд');
    await waitFor(() => expect(requestRow('b1')).toBeNull());

    await user.click(within(requestRow('b2')!).getByRole('button', { name: /^Отклонить/ }));
    const deny = await screen.findByRole('dialog', { name: 'Отклонить запрос carol?' });
    await user.type(within(deny).getByLabelText('Комментарий'), 'Not this week');
    await user.click(within(deny).getByRole('button', { name: 'Отклонить' }));
    await waitFor(() =>
      expect(called('team_access_decide')[1]?.args).toEqual({
        id: 'b2',
        approve: false,
        comment: 'Not this week',
      }),
    );
    expect(lastToast()).toBe('Запрос отклонён');
    expect(await screen.findByText('Решать нечего')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('team-awaiting')).not.toBeInTheDocument());
  });

  it('own request: no buttons; the server refusing a decision is said in plain words', async () => {
    const { core, user } = await show(member({}, true), {
      inbox: [accessRequest({ id: 'mine' }), bob({ id: 'b1' })],
    });
    await user.click(within(tabs()).getByRole('button', { name: /Ожидают решения/ }));
    await screen.findByTestId('team-inbox');
    expect(
      within(requestRow('mine')!).getByText('Это ваш запрос — его решает другой одобряющий.'),
    ).toBeInTheDocument();
    expect(within(requestRow('mine')!).queryByRole('button', { name: /Одобрить/ })).toBeNull();

    core.team.failNext('team_access_decide', 'team.forbidden');
    await user.click(within(requestRow('b1')!).getByRole('button', { name: /^Одобрить/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Одобрить запрос bob?' });
    await user.click(within(dialog).getByRole('button', { name: 'Одобрить' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Team Server не дал решить этот запрос: свой запрос решить нельзя',
    );
  });
});

describe('«Управление командой»', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamAccess.getState().reset();
    useTeamUi.setState({ tab: 'servers', signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  const admin = (open = true) =>
    signedInStatus({
      member: { ...signedInStatus().member!, role: open ? 'admin' : 'member' },
      capabilities: { openAdmin: open, approveAccess: false, requestAccess: false },
    });

  it('is not shown to a role without the web admin', async () => {
    await show(admin(false));
    expect(screen.queryByRole('button', { name: 'Управление командой' })).not.toBeInTheDocument();
  });

  it('signed in: opens the console and says so, without any address', async () => {
    const { user, called, lastToast } = await show(admin());
    await user.click(screen.getByRole('button', { name: 'Управление командой' }));
    await waitFor(() => expect(called('team_open_admin')).toHaveLength(1));
    expect(lastToast()).toBe('Админка открыта в браузере');
    expect(useToasts.getState().toasts.some((x) => x.text.includes('http'))).toBe(false);
  });

  it('hand-off switched off by the owner: the sign-in page, said as such', async () => {
    const { user, lastToast } = await show(admin(), { handoff: 'disabled' });
    await user.click(screen.getByRole('button', { name: 'Управление командой' }));
    await waitFor(() => expect(lastToast()).toMatch(/выключил вход в админку из приложения/));
    expect(useToasts.getState().toasts.at(-1)?.kind).toBe('info');
  });

  it('the browser did not open: an error with the space address, never the pass', async () => {
    const { core, user, lastToast } = await show(admin());
    core.team.setBrowserWorks(false);
    await user.click(screen.getByRole('button', { name: 'Управление командой' }));
    await waitFor(() =>
      expect(lastToast()).toBe(
        'Браузер открыть не удалось. Откройте адрес Team Server в браузере сами: https://team.acme.test',
      ),
    );
    expect(useToasts.getState().toasts.at(-1)?.kind).toBe('error');
  });
});
