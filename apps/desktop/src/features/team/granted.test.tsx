import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamStatus } from '@jafari-terminal/shared-types';
import type { AccessRequest } from '@jafari-terminal/shared-types/team';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useTeam } from '../../stores/team';
import { useTeamAccess } from '../../stores/teamAccess';
import { useToasts } from '../../stores/toasts';
import { installFakeCore } from '../../test/fakeCore';
import { accessRequest, requestableAccess, signedInStatus } from '../../test/fakeTeam';
import { requestTarget } from './access';
import { TeamView } from './TeamView';
import { useTeamUi } from './ui';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));
vi.mock('../terminal/registry', async (original) => ({
  ...(await original<typeof import('../terminal/registry')>()),
  createTerm: () => ({ term: { write: () => {}, focus: () => {} }, dispose: () => {} }),
  getTerm: () => undefined,
}));
vi.mock('../smartviz/attach', () => ({ attachSmartViz: () => {}, detachSmartViz: () => {} }));

const now = () => Math.floor(Date.now() / 1000);

/** A grant of bob's in force for another half an hour, approved by root. */
const grant = (over: Partial<AccessRequest> & { id: string }) =>
  accessRequest({
    memberId: 'm2',
    memberLogin: 'bob',
    status: 'approved',
    decidedByMemberId: 'm-root',
    decidedByLogin: 'root',
    decidedAt: now() - 1800,
    grantExpiresAt: now() + 1800,
    ...over,
  });

function approver(over: Partial<TeamStatus> = {}): TeamStatus {
  return signedInStatus({
    capabilities: { openAdmin: false, approveAccess: true, requestAccess: true },
    ...over,
  });
}

async function show(
  team: { granted?: AccessRequest[]; endGrantSupported?: boolean } = {},
  status = approver(),
) {
  const core = installFakeCore([], {
    team: { status, requestable: requestableAccess(), ...team },
  });
  await act(() => useTeam.getState().load());
  render(
    <TooltipProvider>
      <TeamView />
    </TooltipProvider>,
  );
  const user = userEvent.setup();
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  const lastToast = () => useToasts.getState().toasts.at(-1)?.text;
  return { core, called, lastToast, user };
}

const openApprovals = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(
    within(screen.getByRole('group', { name: 'Разделы команды' })).getByRole('button', {
      name: /Ожидают решения/,
    }),
  );
const grantRow = (id: string) =>
  document.querySelector(`[data-grant="${id}"]`) as HTMLElement | null;

describe('«Команда» → «Действующие разрешения»', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamAccess.getState().reset();
    useTeamUi.setState({ tab: 'servers', signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  it('is not read for a member who cannot approve', async () => {
    const { called } = await show(
      { granted: [grant({ id: 'g1' })] },
      signedInStatus({
        capabilities: { openAdmin: false, approveAccess: false, requestAccess: true },
      }),
    );
    expect(
      within(screen.getByRole('group', { name: 'Разделы команды' })).queryByRole('button', {
        name: /Ожидают решения/,
      }),
    ).toBeNull();
    expect(called('team_access_granted')).toHaveLength(0);
  });

  it('lists the grants in force: who, what (the group by its name), until when, by whom', async () => {
    const { user } = await show({
      granted: [
        grant({ id: 'g1', reason: 'Deploy hotfix' }),
        grant({
          id: 'g2',
          memberLogin: 'carol',
          memberId: 'm3',
          environment: null,
          groupId: 'g-secret',
          principal: 'grp-secret',
          groupName: 'Payments core',
        }),
      ],
    });
    await openApprovals(user);
    const panel = await screen.findByRole('region', { name: 'Действующие разрешения' });
    const list = await within(panel).findByTestId('team-granted');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(grantRow('g1')!).getByText('Причина: Deploy hotfix')).toBeInTheDocument();
    expect(within(grantRow('g1')!).getByText('Одобрил(а) root')).toBeInTheDocument();
    expect(within(grantRow('g1')!).getByText(/^ещё \d+ мин$/)).toBeInTheDocument();
    // The group is not among what this approver may ask for: its name comes with the request.
    expect(within(grantRow('g2')!).getByText('Группа «Payments core»')).toBeInTheDocument();
    expect(within(panel).getByText('Действует: 2')).toBeInTheDocument();
  });

  it('a group’s name: from the request, else from the offer, else the principal', () => {
    const offer = requestableAccess();
    const r = { environment: null, groupId: 'g-billing', principal: 'grp-billing' };
    expect(requestTarget({ ...r, groupName: 'Billing (old name)' }, offer)).toBe(
      'Группа «Billing (old name)»',
    );
    expect(requestTarget(r, offer)).toBe('Группа «Billing»');
    expect(requestTarget({ ...r, groupId: 'g-x', principal: 'grp-x' }, offer)).toBe(
      'Группа «grp-x»',
    );
    expect(requestTarget({ ...r, groupId: 'g-x', groupName: '' }, null)).toBe(
      'Группа «grp-billing»',
    );
  });

  it('«Завершить досрочно» asks first, takes a comment and removes the row', async () => {
    const { user, called, lastToast, core } = await show({ granted: [grant({ id: 'g1' })] });
    await openApprovals(user);
    await screen.findByTestId('team-granted');
    await user.click(within(grantRow('g1')!).getByRole('button', { name: /^Завершить досрочно/ }));
    // Nothing happens before the answer.
    const dialog = await screen.findByRole('dialog', {
      name: 'Завершить разрешение bob досрочно?',
    });
    expect(called('team_access_end_grant')).toHaveLength(0);
    // Honest about what ending does not do.
    expect(dialog).toHaveTextContent('Уже выданный сертификат при этом не отзывается');
    await user.type(within(dialog).getByLabelText('Комментарий'), 'Incident closed');
    await user.click(within(dialog).getByRole('button', { name: 'Завершить досрочно' }));
    await waitFor(() =>
      expect(called('team_access_end_grant')[0]?.args).toEqual({
        id: 'g1',
        comment: 'Incident closed',
      }),
    );
    expect(lastToast()).toBe('Разрешение bob завершено досрочно');
    await waitFor(() => expect(grantRow('g1')).toBeNull());
    expect(await screen.findByText('Действующих разрешений нет')).toBeInTheDocument();
    expect(core.team.granted()[0]).toMatchObject({ status: 'revoked', comment: 'Incident closed' });
  });

  it('the comment is optional; cancelling ends nothing', async () => {
    const { user, called } = await show({ granted: [grant({ id: 'g1' })] });
    await openApprovals(user);
    await screen.findByTestId('team-granted');
    const end = () =>
      user.click(within(grantRow('g1')!).getByRole('button', { name: /^Завершить досрочно/ }));
    await end();
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Отмена' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(called('team_access_end_grant')).toHaveLength(0);
    await end();
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Завершить досрочно' }),
    );
    await waitFor(() => expect(called('team_access_end_grant')).toHaveLength(1));
    expect(called('team_access_end_grant')[0]?.args).toMatchObject({ id: 'g1' });
    expect(
      (called('team_access_end_grant')[0]?.args as { comment?: string }).comment,
    ).toBeUndefined();
  });

  it('a phase 2 Team Server: says it cannot, instead of a list', async () => {
    const { user } = await show({ granted: [grant({ id: 'g1' })], endGrantSupported: false });
    await openApprovals(user);
    const panel = await screen.findByRole('region', { name: 'Действующие разрешения' });
    expect(
      await within(panel).findByText('Завершить разрешение отсюда нельзя'),
    ).toBeInTheDocument();
    expect(within(panel).getByText(/можно в веб-админке/)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /Завершить досрочно/ })).toBeNull();
    // The decisions next to it still work.
    expect(screen.getByRole('region', { name: 'Ожидают моего решения' })).toBeInTheDocument();
  });

  it('the server turns out not to support it at the click: said, and the list goes', async () => {
    const { user, core, lastToast } = await show({ granted: [grant({ id: 'g1' })] });
    await openApprovals(user);
    await screen.findByTestId('team-granted');
    core.team.setEndGrantSupported(false);
    await user.click(within(grantRow('g1')!).getByRole('button', { name: /^Завершить досрочно/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Завершить досрочно' }),
    );
    await waitFor(() => expect(lastToast()).toMatch(/пока не умеет завершать разрешения/));
    expect(await screen.findByText('Завершить разрешение отсюда нельзя')).toBeInTheDocument();
  });

  it('the Team Server’s refusal and a grant that ended meanwhile are said in words', async () => {
    const { user, core, lastToast } = await show({
      granted: [grant({ id: 'g1' }), grant({ id: 'g2', memberLogin: 'carol', memberId: 'm3' })],
    });
    await openApprovals(user);
    await screen.findByTestId('team-granted');
    const confirm = async (id: string) => {
      await user.click(within(grantRow(id)!).getByRole('button', { name: /^Завершить досрочно/ }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Завершить досрочно' }));
      return dialog;
    };
    core.team.failNext('team_access_end_grant', 'team.forbidden');
    const dialog = await confirm('g1');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Team Server не дал завершить это разрешение',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Someone else ended g2 a moment ago.
    core.team.setGranted([grant({ id: 'g1' })]);
    core.team.failNext('team_access_end_grant', 'team.conflict');
    await confirm('g2');
    await waitFor(() => expect(lastToast()).toBe('Разрешение уже не действует. Список обновлён.'));
    await waitFor(() => expect(grantRow('g2')).toBeNull());
    expect(grantRow('g1')).not.toBeNull();
  });
});
