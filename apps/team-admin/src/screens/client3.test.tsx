import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { notificationLinks } from '../lib/notifications';
import { renderScreen, testApi } from '../test/render';
import { AuditScreen, parseAuditSeq } from './audit';
import { NotificationsScreen } from './notifications';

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

  it('shows the link on the notifications screen', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<NotificationsScreen />, api);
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
    const audit = vi.spyOn(api, 'audit');
    open(`/audit?seq=${target.seq}`);
    renderScreen(<AuditScreen />, api);

    const dialog = await screen.findByRole('dialog', { name: `Audit record #${target.seq}` });
    expect(audit).toHaveBeenLastCalledWith({ cursor: String(target.seq + 1), limit: 50 });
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
