import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { AccessScreen } from './access';
import { BreakGlassScreen } from './break-glass';
import { ChangesScreen } from './changes';
import { NotificationsPanel } from '../components/notifications-panel';
import { PoliciesScreen } from './policies';
import { ScimScreen } from './scim';
import { SecurityScreen } from './security';
import { ServersScreen } from './servers';

/** The four-eyes toast of this very change (toasts of earlier tests may linger). */
async function expectSent(summary: RegExp) {
  expect(
    (await screen.findAllByText('Sent to a second administrator for approval')).length,
  ).toBeGreaterThan(0);
  expect(await screen.findByText(summary)).toBeInTheDocument();
}
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1wZ2l0aHViLWJyZWFrLWdsYXNzLXRlc3Qta2V5MDE safe';

describe('access requests screen', () => {
  it('lets a named approver approve the request of somebody else', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-daniyar' });
    renderScreen(<AccessScreen />, api);

    const inbox = await screen.findByRole('table', { name: 'Waiting for your decision' });
    const row = within(inbox).getByText('alice').closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Comment'), 'go ahead');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Access for alice approved')).toBeInTheDocument();
    const request = api.data.phase2.accessRequests.find(
      (r) => r.memberId === 'm-alice' && r.decidedByLogin === 'daniyar',
    );
    expect(request).toMatchObject({ status: 'approved', comment: 'go ahead' });
  });

  it('explains the server’s refusal of a self-approval', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-daniyar' });
    renderScreen(<AccessScreen />, api);
    const inbox = await screen.findByRole('table', { name: 'Waiting for your decision' });
    const row = within(inbox).getByText('alice').closest('tr')!;
    // The request turns out to be daniyar's own by the time he decides.
    for (const r of api.data.phase2.accessRequests) {
      if (r.memberId === 'm-alice' && r.status === 'pending') r.memberId = 'm-daniyar';
    }
    await user.click(within(row).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(
      await within(dialog).findByText(/Your own request is decided by somebody else/),
    ).toBeInTheDocument();
  });

  it('shows the auditor the history without any decision or revoke button', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<AccessScreen />, api);
    await screen.findByRole('table', { name: 'All requests' });
    expect(screen.queryByRole('button', { name: 'End' })).not.toBeInTheDocument();
  });
});

describe('pending changes screen', () => {
  it('offers approve to a second admin and only cancel to the author', async () => {
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    renderScreen(<ChangesScreen />, api);
    const cards = await screen.findAllByRole('article');
    const own = cards.find((c) => within(c).queryByText(/Proposed by olga/))!;
    const other = cards.find((c) => within(c).queryByText(/Proposed by timur/))!;
    expect(within(own).getByRole('button', { name: 'Cancel mine' })).toBeInTheDocument();
    expect(within(own).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(other).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(other).queryByRole('button', { name: 'Cancel mine' })).not.toBeInTheDocument();
    // The diff names the field and both values.
    expect(
      within(other).getByRole('rowheader', { name: 'Certificate lifetime' }),
    ).toBeInTheDocument();
  });

  it('applies an approved change and drops it from the pending list', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    renderScreen(<ChangesScreen />, api);
    const cards = await screen.findAllByRole('article');
    const other = cards.find((c) => within(c).queryByText(/Proposed by timur/))!;
    const summary = within(other).getByRole('heading').textContent!;
    await user.click(within(other).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Change approved and applied')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: summary })).not.toBeInTheDocument(),
    );
  });

  it('gives the auditor a read-only list', async () => {
    const api = testApi({ signedInAs: 'm-aigerim', fourEyes: true });
    renderScreen(<ChangesScreen />, api);
    await screen.findAllByRole('article');
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel mine' })).not.toBeInTheDocument();
    expect(
      screen.getAllByText(/Auditors see changes but do not decide them\./).length,
    ).toBeGreaterThan(0);
  });
});

describe('four-eyes on gated screens', () => {
  it('policies: enabling a production policy is sent for approval, not applied', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur', fourEyes: true });
    renderScreen(<PoliciesScreen />, api);
    await screen.findByRole('table', { name: 'Policies' });
    await user.click(
      screen.getByRole('switch', { name: 'Policy Billing on-call (paused) enabled' }),
    );
    await expectSent(/Billing on-call \(paused\).*is not applied yet/);
    expect(api.data.policies.find((p) => p.id === 'p-billing-oncall')?.enabled).toBe(false);
    expect(
      screen.getByRole('switch', { name: 'Policy Billing on-call (paused) enabled' }),
    ).not.toBeChecked();
  });

  it('servers: switching certificates-only on a PROD server is sent for approval', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur', fourEyes: true });
    renderScreen(<ServersScreen />, api);
    await screen.findByRole('table', { name: 'Servers' });
    await user.click(screen.getByRole('button', { name: 'Edit server billing-prod-1' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('switch', { name: 'Refuse passwords and personal keys' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await expectSent(/server billing-prod-1.*is not applied yet/);
    expect(api.data.servers.find((s) => s.id === 's-billing-1')?.enforceCertificatesOnly).toBe(
      true,
    );
  });

  it('security settings: the owner’s save is a proposal while four-eyes is on', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    renderScreen(<SecurityScreen />, api);
    const toggle = await screen.findByRole('switch', { name: 'Require a second administrator' });
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Propose the change' }));
    await expectSent(/switch four-eyes OFF.*is not applied yet/);
    expect(api.data.phase2.security.fourEyes).toBe(true);
  });

  it('security settings: an admin reads them without a save button', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<SecurityScreen />, api);
    expect(
      await screen.findByRole('switch', { name: 'Require a second administrator' }),
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(await screen.findByRole('list', { name: 'Diagnostics' })).toBeInTheDocument();
  });
});

describe('servers screen', () => {
  it('shows enforcement wanted against effective, agent errors and versions', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<ServersScreen />, api);
    const table = await screen.findByRole('table', { name: 'Servers' });
    const row = (name: string) => within(table).getByText(name).closest('tr')!;
    expect(
      within(row('billing-prod-1')).getByText('Certificates only: in effect'),
    ).toBeInTheDocument();
    expect(
      within(row('billing-prod-2')).getByText('Certificates only: waiting for a certificate login'),
    ).toBeInTheDocument();
    expect(
      within(row('web-stage')).getByText('Certificates only: NOT in effect'),
    ).toBeInTheDocument();
    expect(
      within(row('web-prod-1')).getByText('Certificates only: with exceptions'),
    ).toBeInTheDocument();
    expect(within(row('web-prod-1')).getByText(/agent 0\.9\.4/)).toBeInTheDocument();
    expect(within(table).getByText(/Bad configuration option/)).toBeInTheDocument();
  });

  it('shows and copies the whole multi-line install command', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<ServersScreen />, api);
    await screen.findByRole('table', { name: 'Servers' });
    await user.click(screen.getAllByRole('button', { name: 'Enroll agent' })[0]!);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Generate token' }));
    const block = await within(dialog).findByLabelText('Install command');
    expect(block.textContent!.split('\n').length).toBeGreaterThan(1);
    expect(block).toHaveClass('whitespace-pre');
    await user.click(within(dialog).getByRole('button', { name: 'Copy command' }));
    const copied = await navigator.clipboard.readText();
    expect(copied).toBe(block.textContent);
    expect(copied).toMatch(/--token-stdin/);
  });
});

describe('break-glass screen', () => {
  it('shows the issued certificate once, with copy and download', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<BreakGlassScreen />, api);
    await screen.findByRole('table', { name: 'Break-glass' });
    await user.click(screen.getByRole('button', { name: 'Issue a break-glass certificate' }));
    let dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('ed25519 public key'), KEY);
    await user.type(within(dialog).getByLabelText('Label'), 'safe-9');
    await user.type(within(dialog).getByLabelText('Lifetime, days'), '30');
    // The justification is required: without it nothing is sent.
    await user.click(within(dialog).getByRole('button', { name: 'Issue' }));
    expect(within(dialog).getByText(/Give a justification/)).toBeInTheDocument();
    expect(api.data.phase2.breakGlass.some((c) => c.label === 'safe-9')).toBe(false);
    await user.type(within(dialog).getByLabelText('Justification'), 'IdP outage, ticket OPS-9');
    await user.click(within(dialog).getByRole('button', { name: 'Issue' }));

    dialog = await screen.findByRole('dialog', { name: 'Break-glass certificate safe-9' });
    expect(within(dialog).getByText(/shown ONCE/)).toBeInTheDocument();
    const cert = within(dialog).getByLabelText('Certificate').textContent!;
    expect(cert).toMatch(/^ssh-ed25519-cert-v01@openssh\.com /);
    expect(
      within(dialog).getByRole('button', { name: 'Download safe-9-cert.pub' }),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const table = await screen.findByRole('table', { name: 'Break-glass' });
    expect(within(table).getByText('safe-9')).toBeInTheDocument();
    expect(within(table).getByText('IdP outage, ticket OPS-9')).toBeInTheDocument();
    // A certificate issued before the justification was asked has none.
    expect(within(table).getAllByText('not given').length).toBeGreaterThan(0);
    expect(screen.queryByText(cert)).not.toBeInTheDocument();
  });

  it('refuses a lifetime over 90 days in the form', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<BreakGlassScreen />, api);
    await screen.findByRole('table', { name: 'Break-glass' });
    await user.click(screen.getByRole('button', { name: 'Issue a break-glass certificate' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('ed25519 public key'), KEY);
    await user.type(within(dialog).getByLabelText('Label'), 'safe-9');
    await user.type(within(dialog).getByLabelText('Lifetime, days'), '91');
    await user.click(within(dialog).getByRole('button', { name: 'Issue' }));
    expect(within(dialog).getByText('A whole number from 1 to 90.')).toBeInTheDocument();
  });

  it('lets an admin read the list but not issue or revoke', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<BreakGlassScreen />, api);
    await screen.findByRole('table', { name: 'Break-glass' });
    expect(
      screen.queryByRole('button', { name: 'Issue a break-glass certificate' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });
});

describe('SCIM screen', () => {
  it('shows a new token once; after confirming it is gone', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<ScimScreen />, api);
    await user.click(await screen.findByRole('button', { name: 'Replace the token' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Replace the token' }));

    const box = await screen.findByRole('dialog', { name: 'New SCIM token' });
    const token = within(box).getByText(/^jtscim_/).textContent!;
    expect(within(box).getByText(/shown ONCE/)).toBeInTheDocument();
    // Esc does not close it: the token would be lost.
    await user.keyboard('{Escape}');
    expect(box).toBeInTheDocument();
    await user.click(within(box).getByRole('button', { name: 'I saved the token' }));
    expect(screen.queryByText(token)).not.toBeInTheDocument();
    expect(screen.getByText('https://team.acme.example/scim/v2')).toBeInTheDocument();
  });

  it('gives an admin the status without token controls', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<ScimScreen />, api);
    expect(await screen.findByText('Only the owner manages the SCIM token.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace the token' })).not.toBeInTheDocument();
  });
});

describe('notifications panel', () => {
  it('marks one read and all read, for admins', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<NotificationsPanel onClose={() => {}} />, api);
    const list = await screen.findByRole('region', { name: 'Notifications' });
    const unreadBefore = within(list).getAllByRole('button', { name: 'Mark read' }).length;
    expect(unreadBefore).toBeGreaterThan(0);
    await user.click(within(list).getAllByRole('button', { name: 'Mark read' })[0]!);
    await waitFor(() =>
      expect(within(list).queryAllByRole('button', { name: 'Mark read' })).toHaveLength(
        unreadBefore - 1,
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() =>
      expect(within(list).queryAllByRole('button', { name: 'Mark read' })).toHaveLength(0),
    );
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('lets the auditor read without marking', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<NotificationsPanel onClose={() => {}} />, api);
    await screen.findByRole('region', { name: 'Notifications' });
    expect(screen.queryByRole('button', { name: 'Mark read' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).not.toBeInTheDocument();
  });
});
