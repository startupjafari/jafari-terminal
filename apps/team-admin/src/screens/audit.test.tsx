import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import {
  auditQueryString,
  EMPTY_AUDIT_FILTERS,
  filtersToQuery,
  type AuditFilters,
} from '../api/audit-query';
import { renderScreen, testApi } from '../test/render';
import { AuditFilterBar, AuditScreen } from './audit';

function Bar({ onQuery }: { onQuery: (qs: string) => void }) {
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  return (
    <AuditFilterBar
      filters={filters}
      onChange={(next) => {
        setFilters(next);
        onQuery(auditQueryString(filtersToQuery(next, { limit: 50 })));
      }}
    />
  );
}

describe('AuditFilterBar', () => {
  it('turns what is typed into the query string of the contract', async () => {
    const user = userEvent.setup();
    const onQuery = vi.fn();
    render(<Bar onQuery={onQuery} />);
    await user.click(screen.getByRole('button', { name: 'Filters' }));

    // Without member/server lists (auditor) these are id fields.
    await user.type(screen.getByLabelText('Member'), 'm-alice');
    await user.type(screen.getByLabelText('Event kind'), 'sshd.rejected');
    expect(onQuery).toHaveBeenLastCalledWith('memberId=m-alice&kind=sshd.rejected&limit=50');

    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(onQuery).toHaveBeenLastCalledWith('limit=50');
    expect(screen.getByRole('button', { name: 'Reset' })).toBeDisabled();
  });
});

describe('AuditScreen', () => {
  it('lists records, marks the client source in words and verifies the chain', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const audit = vi.spyOn(api, 'pageAudit');
    renderScreen(<AuditScreen />, api);

    const table = await screen.findByRole('table', { name: 'Audit' });
    expect(within(table).getAllByText("Client's word").length).toBeGreaterThan(0);
    expect(within(table).getAllByText('sshd (agent)').length).toBeGreaterThan(0);
    // A numbered page cut by the server, newest first.
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, limit: 25, cursor: null, sort: null }),
    );

    await user.click(screen.getByRole('button', { name: 'Verify chain' }));
    expect(
      await screen.findByText(/The chain is intact: \d+ records verified/),
    ).toBeInTheDocument();
  });

  it('re-queries with the filter and opens a record', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const audit = vi.spyOn(api, 'pageAudit');
    renderScreen(<AuditScreen />, api);
    await screen.findByRole('table', { name: 'Audit' });

    // The filters live in the panel opened from the header; «Done» closes it.
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.type(screen.getByLabelText('Event kind'), 'action');
    await waitFor(() =>
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'action', page: 1 })),
    );
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();
    // Header + every seeded client action (they are fewer than a page).
    const actions = api.data.audit.filter((r) => r.kind === 'action').length;
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(actions + 1));

    const [, firstRow] = screen.getAllByRole('row');
    await user.click(firstRow!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/This record is the client's word/)).toBeInTheDocument();
    expect(within(dialog).getByText(/journalctl -u billing/)).toBeInTheDocument();
  });

  it('names a login that bypassed team certificates and filters to such logins', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const audit = vi.spyOn(api, 'pageAudit');
    renderScreen(<AuditScreen />, api);

    await screen.findByRole('table', { name: 'Audit' });
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Bypass logins only' }));
    await waitFor(() =>
      expect(audit).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'sshd.accepted.bypass' }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Done' }));
    // Header + the one seeded bypass record; plain `sshd.accepted` is not matched.
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
    const table = screen.getByRole('table', { name: 'Audit' });
    expect(within(table).getByText('Login bypassing team certificates')).toBeInTheDocument();
    expect(screen.getByText(/no certificate: publickey/)).toBeInTheDocument();
  });

  it('pages and sorts the log on the server', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const audit = vi.spyOn(api, 'pageAudit');
    renderScreen(<AuditScreen />, api);
    // The table is looked up afresh each time: a page change may render a new
    // one. (The flake on CI was not slowness: the debounced filters sent page 2
    // back to page 1, see use-server-table.test.tsx.)
    const firstRow = () =>
      within(screen.getByRole('table', { name: 'Audit' })).getAllByRole('row')[1];
    const slow = { timeout: 5000 };
    await screen.findByRole('table', { name: 'Audit' });
    const newest = Math.max(...api.data.audit.map((r) => r.seq));
    expect(firstRow()).toHaveTextContent(`#${newest}`);

    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(audit.mock.lastCall?.[0]).toMatchObject({ page: 2 }), slow);
    await waitFor(() => expect(firstRow()).toHaveTextContent(`#${newest - 25}`), slow);

    // Oldest first: the time column asks the server, from the first page again.
    await user.click(
      within(screen.getByRole('table', { name: 'Audit' })).getByRole('button', { name: /Time/ }),
    );
    await waitFor(
      () => expect(audit.mock.lastCall?.[0]).toMatchObject({ page: 1, sort: 'at', dir: 'asc' }),
      slow,
    );
    await waitFor(() => expect(firstRow()).toHaveTextContent('#1'), slow);
  });

  it('reports a broken chain with the sequence number', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    api.verifyAudit = () =>
      Promise.resolve({ ok: false, records: 24, brokenAt: 17, headHash: 'ff00' });
    renderScreen(<AuditScreen />, api);
    await screen.findByRole('table', { name: 'Audit' });
    await user.click(screen.getByRole('button', { name: 'Verify chain' }));
    expect(await screen.findByText('The chain is broken at record #17')).toBeInTheDocument();
  });
});
