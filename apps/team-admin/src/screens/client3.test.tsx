import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TeamApiError } from '../api/errors';
import { App } from '../app/App';
import { navigate } from '../app/router';
import { AuditKind } from '../components/audit-bits';
import { ServerGatewayDialog } from '../components/server-gateway';
import { notificationLinks } from '../lib/notifications';
import { renderScreen, renderWithApp, testApi } from '../test/render';
import { AccessScreen, requestGroupName } from './access';
import { AuditScreen, parseAuditSeq } from './audit';
import { ChangesScreen } from './changes';
import { NotificationsPanel } from '../components/notifications-panel';
import {
  EMPTY_SESSION_FILTERS,
  sessionFiltersFromUrl,
  sessionFiltersToSearch,
  SessionsScreen,
} from './sessions';

/** The screens read their deep-link state from the URL. */
function open(url: string) {
  window.history.replaceState(null, '', url);
}

afterEach(() => open('/'));

describe('notification → audit record (Notification.auditSeq)', () => {
  it('links to the exact record when the server names it, to the filtered log otherwise', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const notes = await api.listNotifications();
    const issued = notes.find((n) => n.kind === 'breakglass.issued')!;
    const record = api.data.audit.find((r) => r.seq === issued.auditSeq)!;
    expect(record).toMatchObject({ kind: 'breakglass.issued' });
    expect(notificationLinks(issued).find((l) => l.target === 'auditRecord')?.to).toBe(
      `/audit?seq=${record.seq}`,
    );
    expect(notificationLinks(issued).some((l) => l.target === 'audit')).toBe(false);

    // A state the server noticed itself has no record: the kind-filtered log.
    const lag = notes.find((n) => n.kind === 'revocation.lag')!;
    expect(lag.auditSeq).toBeNull();
    const fallback = notificationLinks(lag).find((l) => l.target === 'audit')!;
    expect(fallback.to).toContain('kind=agent.lagging');
    // An older server sends no field at all.
    const old = { ...issued };
    delete old.auditSeq;
    expect(notificationLinks(old).find((l) => l.target === 'audit')?.to).toContain(
      'kind=breakglass.issued',
    );
  });

  it('gives a notification raised by the fake the seq of its audit record', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    await api.issueBreakGlass({
      publicKey:
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1wZ2l0aHViLWJyZWFrLWdsYXNzLXRlc3Qta2V5MDE x',
      label: 'safe-9',
      ttlDays: 1,
      justification: 'drill',
    });
    const [note] = await api.listNotifications({ kind: 'breakglass.issued' });
    const head = api.data.audit[api.data.audit.length - 1]!;
    expect(head.kind).toBe('breakglass.issued');
    expect(note!.auditSeq).toBe(head.seq);
  });

  it('shows the link in the notifications panel', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<NotificationsPanel onClose={() => {}} />, api);
    const links = await screen.findAllByRole('link', { name: 'Audit record' });
    const seqs = api.data.phase2.notifications.map((n) => n.auditSeq).filter((s) => s != null);
    expect(links.map((a) => a.getAttribute('href')).sort()).toEqual(
      seqs.map((s) => `/audit?seq=${s}`).sort(),
    );
  });
});

describe('audit screen opened on one record', () => {
  it('reads only a positive integer from ?seq', () => {
    expect(parseAuditSeq('42')).toBe(42);
    for (const bad of [null, '', '0', '-1', '4.2', 'abc', '1e3']) {
      expect(parseAuditSeq(bad)).toBeUndefined();
    }
  });

  it('asks for the page that starts at the record, opens and marks it', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const target = api.data.audit[api.data.audit.length - 5]!;
    const audit = vi.spyOn(api, 'pageAudit');
    open(`/audit?seq=${target.seq}`);
    renderScreen(<AuditScreen />, api);

    const dialog = await screen.findByRole('dialog', { name: `Audit record #${target.seq}` });
    expect(audit.mock.lastCall?.[0]).toMatchObject({
      cursor: String(target.seq + 1),
      kind: null,
      page: 1,
    });
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    const table = await screen.findByRole('table', { name: 'Audit' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(within(rows[1]!).getByText(String(target.seq))).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`opened at record #${target.seq}`))).toBeInTheDocument();

    // Leaving drops the parameter and reads the whole log again.
    await user.click(screen.getByRole('button', { name: 'Show the whole log' }));
    await waitFor(() => expect(audit.mock.lastCall?.[0]).toMatchObject({ cursor: null }));
    expect(window.location.search).toBe('');
    await waitFor(() => expect(screen.queryByText(/opened at record/)).not.toBeInTheDocument());
  });

  it('says so when there is no such record instead of opening another', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const head = api.data.audit[api.data.audit.length - 1]!;
    open(`/audit?seq=${head.seq + 100}`);
    renderScreen(<AuditScreen />, api);
    expect(await screen.findByText(new RegExp(`no record #${head.seq + 100}`))).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('pending changes: before/after', () => {
  it('shows the snapshot column for a change decided long ago, and the diff where it is decided', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    open('/changes?id=pc-6');
    renderScreen(<ChangesScreen />, api);
    // pc-6 was approved days ago: today's server already has the new value.
    const applied = await screen.findByRole('table', {
      name: /What changes: server billing-prod-1/,
    });
    expect(
      within(applied).getByRole('columnheader', { name: 'When proposed' }),
    ).toBeInTheDocument();
    const row = within(applied).getByRole('rowheader', { name: 'Break-glass' }).closest('tr')!;
    expect(
      within(row)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['—', 'root']);

    await user.click(screen.getByRole('button', { name: 'Show all' }));
    const card = await screen.findByRole('article', { name: /member alice: role/ });
    const table = within(card).getByRole('table');
    expect(
      within(within(table).getByRole('rowheader', { name: 'Role' }).closest('tr')!)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['Member', 'Admin']);
  });

  it('falls back to today’s values, and says so, when the server sent no snapshot', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const change = api.data.phase2.changes.find((c) => c.id === 'pc-7')!;
    expect(change.before).toBeUndefined();
    open('/changes?id=pc-7');
    renderScreen(<ChangesScreen />, api);
    const card = await screen.findByRole('article', { name: /policy DevOps/ });
    expect(within(card).getByRole('columnheader', { name: 'Now' })).toBeInTheDocument();
    expect(within(card).getByText(/sent no “before” snapshot/)).toBeInTheDocument();
  });
});

/** The number a navigation entry shows next to its name. */
async function badge(name: string): Promise<string | null> {
  const nav = await screen.findByRole('navigation', { name: 'Sections' });
  const link = within(nav)
    .getAllByRole('link')
    .find((a) => a.querySelector('[data-nav-label]')?.textContent === name)!;
  return link.querySelector('[data-count] [aria-hidden]')?.textContent ?? null;
}

/** The number on the bell of the sidebar. */
async function bell(): Promise<string | null> {
  const [button] = await screen.findAllByRole('button', { name: /^Notifications:/ });
  return button!.querySelector('[data-count]')?.textContent ?? null;
}

describe('navigation badges come from GET /admin/counts', () => {
  it('shows the server’s counters without reading the lists behind them', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const counts = vi.spyOn(api, 'adminCounts').mockResolvedValue({
      pendingChanges: 7,
      changesAwaitingMe: 0,
      unreadNotifications: 41,
      approvalInbox: 3,
    });
    const changes = vi.spyOn(api, 'listPendingChanges');
    renderWithApp(<App />, api);
    await waitFor(async () => expect(await badge('Awaiting approval')).toBe('7'));
    expect(await bell()).toBe('41');
    expect(await badge('Access requests')).toBe('3');
    expect(counts).toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });

  it('counts from the lists on a server without the route', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    api.adminCounts = () => Promise.reject(new TeamApiError(404, 'not_found', 'HTTP 404'));
    const unread = api.data.phase2.notifications.filter((n) => !n.read).length;
    renderWithApp(<App />, api);
    await waitFor(async () => expect(await bell()).toBe(String(unread)));
  });

  it('asks a member only for the requests they may decide', async () => {
    const api = testApi({ signedInAs: 'm-daniyar' });
    const counts = vi.spyOn(api, 'adminCounts');
    renderWithApp(<App />, api);
    const inbox = (await api.accessRequestsToDecide()).length;
    expect(inbox).toBeGreaterThan(0);
    await waitFor(async () => expect(await badge('Access requests')).toBe(String(inbox)));
    expect(counts).not.toHaveBeenCalled();
  });
});

describe('access requests: group name and ending a grant early', () => {
  it('prefers the name the server kept, then today’s name by id', () => {
    const groups = [{ id: 'g-1', name: 'Billing' }];
    expect(requestGroupName({ groupId: 'g-1', groupName: 'Billing (old)' }, groups)).toBe(
      'Billing (old)',
    );
    expect(requestGroupName({ groupId: 'g-1' }, groups)).toBe('Billing');
    expect(requestGroupName({ groupId: 'g-1' }, undefined)).toBeUndefined();
    expect(requestGroupName({ groupId: null }, groups)).toBeUndefined();
  });

  it('names the group for an approver who may not list groups', async () => {
    const api = testApi({ signedInAs: 'm-alice' });
    // alice approves for the policy; daniyar's request is for a server group.
    api.data.policies.find((p) => p.id === 'p-prod-jit')!.approverMemberIds = ['m-alice'];
    const groups = vi.spyOn(api, 'listGroups');
    renderScreen(<AccessScreen />, api);
    const inbox = await screen.findByRole('table', { name: 'Waiting for your decision' });
    const row = within(inbox).getByText('daniyar').closest('tr')!;
    expect(within(row).getByText('Billing')).toBeInTheDocument();
    expect(groups).not.toHaveBeenCalled();
  });

  it('lets a named approver end a running grant after a confirmation', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-daniyar' });
    renderScreen(<AccessScreen />, api);
    const table = await screen.findByRole('table', { name: 'Running grants' });
    // The section's table shows (empty) as soon as the approver check answers; its
    // grants come with the next request.
    const row = (await within(table).findByText('alice')).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'End' }));
    const dialog = await screen.findByRole('dialog', { name: /End the grant of alice/ });
    // Nothing is ended until it is confirmed.
    expect(api.data.phase2.accessRequests.find((r) => r.id === 'ar-19')!.status).toBe('approved');
    await user.type(within(dialog).getByLabelText('Comment'), 'incident closed');
    await user.click(within(dialog).getByRole('button', { name: 'End the grant' }));
    expect(await screen.findByText('Grant of alice ended')).toBeInTheDocument();
    expect(api.data.phase2.accessRequests.find((r) => r.id === 'ar-19')).toMatchObject({
      status: 'revoked',
      comment: 'incident closed',
    });
    expect(api.data.audit[api.data.audit.length - 1]!.details.via).toBe('approver');
    expect(await screen.findByText('No running grants')).toBeInTheDocument();
  });

  it('has no such section for a member who approves nothing, nor on an older server', async () => {
    const alice = testApi({ signedInAs: 'm-alice' });
    const capabilities = vi.spyOn(alice, 'accessCapabilities');
    const grants = vi.spyOn(alice, 'pageAccessGrantsToEnd');
    const { unmount } = renderScreen(<AccessScreen />, alice);
    await screen.findByText('No requests wait for your decision');
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    await capabilities.mock.results[0]!.value;
    expect(screen.queryByText('Running grants')).not.toBeInTheDocument();
    expect(grants).not.toHaveBeenCalled();
    unmount();

    const old = testApi({ signedInAs: 'm-daniyar' });
    old.accessCapabilities = () => Promise.reject(new TeamApiError(404, 'not_found', 'HTTP 404'));
    renderScreen(<AccessScreen />, old);
    await screen.findByRole('table', { name: 'Waiting for your decision' });
    expect(screen.queryByText('Running grants')).not.toBeInTheDocument();
  });
});

describe('audit: new kinds and details in words', () => {
  it('labels a gateway refusal and says who ended a grant', () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(
      <>
        <AuditKind record={{ kind: 'gateway.login.refused', details: {} }} />
        <AuditKind record={{ kind: 'access.request.revoked', details: { via: 'approver' } }} />
      </>,
      api,
    );
    return waitFor(() => {
      expect(
        screen.getByText('Gateway refused a login before asking the server'),
      ).toBeInTheDocument();
      expect(
        screen.getByText('Grant ended early — by an approver of the policy'),
      ).toBeInTheDocument();
    });
  });

  it('renders the details of a refusal in the record drawer', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const refusal = api.data.audit.find(
      (r) => r.kind === 'gateway.login.refused' && r.details.reason === 'password',
    )!;
    open(`/audit?seq=${refusal.seq}`);
    renderScreen(<AuditScreen />, api);
    const dialog = await screen.findByRole('dialog', { name: `Audit record #${refusal.seq}` });
    const facts = within(dialog).getByLabelText('Details in words');
    expect(within(facts).getByText('password login')).toBeInTheDocument();
    expect(within(facts).getByText('203.0.113.45')).toBeInTheDocument();
    expect(within(facts).getByText('14')).toBeInTheDocument();
  });
});

describe('sessions: filters ↔ URL', () => {
  it('reads every filter from the address and ignores what it does not know', () => {
    const all = {
      memberId: 'm-1',
      serverId: 's-1',
      gatewayId: 'gw-1',
      status: 'terminated',
      recorded: 'no',
      from: '2026-12-01T10:00',
      to: '2026-12-02T10:00',
    } as const;
    const search = sessionFiltersToSearch(all);
    expect(search).toBe(
      'memberId=m-1&serverId=s-1&gatewayId=gw-1&status=terminated&recorded=no&from=2026-12-01T10%3A00&to=2026-12-02T10%3A00',
    );
    expect(sessionFiltersFromUrl(new URLSearchParams(search))).toEqual(all);
    expect(
      sessionFiltersFromUrl(new URLSearchParams('status=bogus&recorded=maybe&from=yesterday&id=x')),
    ).toEqual(EMPTY_SESSION_FILTERS);
    expect(sessionFiltersToSearch(EMPTY_SESSION_FILTERS)).toBe('');
  });

  it('queries by the address, writes a changed filter back, and follows navigation', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const list = vi.spyOn(api, 'pageGatewaySessions');
    open('/sessions?status=terminated&recorded=yes');
    renderScreen(<SessionsScreen />, api);
    // Two filters come from the address: the header button says so; it opens the panel.
    await user.click(await screen.findByRole('button', { name: 'Filters, 2 set' }));
    await screen.findByRole('search', { name: 'Session filters' });
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toMatchObject({ status: 'terminated', recorded: true }),
    );

    await user.click(screen.getByRole('combobox', { name: 'State' }));
    await user.click(await screen.findByRole('option', { name: 'Live' }));
    await waitFor(() => expect(window.location.search).toBe('?status=live&recorded=yes'));
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toMatchObject({ status: 'live', recorded: true }),
    );

    // A link elsewhere in the console (or Back) changes the address: the list follows.
    navigate('/sessions?gatewayId=gw-fra');
    await waitFor(() => {
      const query = list.mock.lastCall?.[0];
      expect(query).toMatchObject({ gatewayId: 'gw-fra' });
      expect(query?.status).toBeUndefined();
    });

    await user.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(window.location.search).toBe(''));
  });
});

describe('server without an agent: preparation help', () => {
  it('shows what «Prepare server» would install and the plan command, read-only', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const before = api.data.audit.length;
    const server = api.data.servers.find((s) => s.id === 's-qa-1')!;
    renderScreen(<ServerGatewayDialog server={server} onClose={() => {}} />, api);
    const dialog = await screen.findByRole('dialog');
    const block = (await within(dialog).findByText('Preparing without the agent')).closest(
      'fieldset',
    )!;
    expect(
      await within(block).findByText(
        `jafari team prepare <profile> --server ${server.name} --plan`,
      ),
    ).toBeInTheDocument();
    expect(within(block).getByText('/etc/ssh/jafari-team/revoked.krl')).toBeInTheDocument();
    expect(
      within(block).getByRole('table', { name: 'Principals per OS user' }),
    ).toBeInTheDocument();
    // Reference only: no button, no audit record.
    expect(within(block).queryByRole('button', { name: /sign|prepare/i })).not.toBeInTheDocument();
    expect(api.data.audit.length).toBe(before);
  });

  it('is absent for a server with an agent and on a server without the route', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const prepare = vi.spyOn(api, 'serverPreparation');
    const enrolled = api.data.servers.find((s) => s.agent.enrolled)!;
    const first = renderScreen(<ServerGatewayDialog server={enrolled} onClose={() => {}} />, api);
    await within(await screen.findByRole('dialog')).findByText('Record sessions');
    expect(screen.queryByText('Preparing without the agent')).not.toBeInTheDocument();
    expect(prepare).not.toHaveBeenCalled();
    first.unmount();

    prepare.mockRejectedValue(new TeamApiError(404, 'not_found', 'HTTP 404'));
    const server = api.data.servers.find((s) => s.id === 's-qa-1')!;
    renderScreen(<ServerGatewayDialog server={server} onClose={() => {}} />, api);
    await within(await screen.findByRole('dialog')).findByLabelText('Host public key');
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByText('Preparing without the agent')).not.toBeInTheDocument(),
    );
  });
});
