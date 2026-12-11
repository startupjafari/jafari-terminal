import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { AuthoritiesScreen } from './authorities';

describe('AuthoritiesScreen', () => {
  it('keeps the table on the page and opens rotation and the OpenSSH setup from the header', async () => {
    const user = userEvent.setup();
    renderScreen(<AuthoritiesScreen />, testApi({ signedInAs: 'm-olga' }));

    expect(
      await screen.findByRole('table', { name: 'Certificate authorities' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start rotation' })).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: /^Rotation/ }));
    const rotation = await screen.findByRole('dialog', { name: 'Rotation' });
    expect(within(rotation).getAllByRole('button', { name: 'Start rotation' })).toHaveLength(2);
    await user.click(within(rotation).getByRole('button', { name: 'Close' }));

    await user.click(await screen.findByRole('button', { name: 'OpenSSH setup' }));
    const setup = await screen.findByRole('dialog', { name: 'OpenSSH setup' });
    expect(within(setup).getByText('~/.ssh/known_hosts')).toBeInTheDocument();
  });

  it('says a sealed CA key lives in the database, not in a file', async () => {
    renderScreen(<AuthoritiesScreen />, testApi({ signedInAs: 'm-olga' }));

    const table = await screen.findByRole('table', { name: 'Certificate authorities' });
    // The seed has two user CAs with `signer = "file"` (the historical name of a sealed key).
    expect(
      await within(table).findAllByText('In the database, sealed with the server secret'),
    ).not.toHaveLength(0);
    expect(within(table).queryByText(/in a file/i)).not.toBeInTheDocument();
  });

  it('retires a leaked CA at once only with a reason and the typed word, and says what is left', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<AuthoritiesScreen />, api);

    const table = await screen.findByRole('table', { name: 'Certificate authorities' });
    // One trust-only CA in the seed: its row offers both retirements.
    await user.click(within(table).getByRole('button', { name: 'Retire now' }));
    const dialog = await screen.findByRole('dialog', { name: 'Retire now: User CA' });
    const old = (await api.cas()).find((c) => c.state === 'trust-only');
    expect(within(dialog).getByText(old!.fingerprint)).toBeInTheDocument();

    // Neither field may be skipped; a wrong word is refused too.
    await user.click(within(dialog).getByRole('button', { name: 'Retire now' }));
    expect(within(dialog).getByText('Give a reason')).toBeInTheDocument();
    expect(within(dialog).getByText('Type RETIRE in capital Latin letters')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Reason'), 'INC-42: key leaked');
    await user.type(within(dialog).getByLabelText('To confirm, type RETIRE'), 'retire');
    await user.click(within(dialog).getByRole('button', { name: 'Retire now' }));
    expect((await api.cas()).find((c) => c.id === old!.id)?.state).toBe('trust-only');

    await user.clear(within(dialog).getByLabelText('To confirm, type RETIRE'));
    await user.type(within(dialog).getByLabelText('To confirm, type RETIRE'), 'RETIRE');
    await user.click(within(dialog).getByRole('button', { name: 'Retire now' }));
    const result = await screen.findByRole('dialog', { name: 'CA retired' });
    expect(within(result).getByText('Stopped working')).toBeInTheDocument();
    expect((await api.cas()).find((c) => c.id === old!.id)?.state).toBe('retired');
    const raised = await api.listNotifications({ kind: 'ca.retired.emergency' });
    expect(raised[0]?.severity).toBe('critical');
    expect(raised[0]?.title).toContain('INC-42');
  });

  it('with four-eyes on, an emergency retirement waits for a second administrator', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    renderScreen(<AuthoritiesScreen />, api);

    const table = await screen.findByRole('table', { name: 'Certificate authorities' });
    await user.click(within(table).getByRole('button', { name: 'Retire now' }));
    const dialog = await screen.findByRole('dialog', { name: 'Retire now: User CA' });
    await user.type(within(dialog).getByLabelText('Reason'), 'INC-7');
    await user.type(within(dialog).getByLabelText('To confirm, type RETIRE'), 'RETIRE');
    await user.click(within(dialog).getByRole('button', { name: 'Retire now' }));

    expect(
      await screen.findByText('Sent to a second administrator for approval'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'CA retired' })).not.toBeInTheDocument();
    const pending = await api.listPendingChanges('pending');
    expect(pending.map((c) => c.kind)).toContain('ca.emergency_retire');
    expect((await api.cas()).some((c) => c.state === 'trust-only')).toBe(true);
  });
});
