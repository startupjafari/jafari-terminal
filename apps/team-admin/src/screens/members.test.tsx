import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { MembersScreen } from './members';

describe('offboarding a member', () => {
  it('explains the effect before deactivating and then sends active=false', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const patchMember = vi.spyOn(api, 'patchMember');
    renderScreen(<MembersScreen />, api);

    await screen.findByRole('table', { name: 'Members' });
    await user.click(screen.getByRole('button', { name: 'Deactivate daniyar' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByText(/all their sessions in Terminal and in the console end/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/all their devices are disabled/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/issued certificates go to the revocation list/),
    ).toBeInTheDocument();
    expect(patchMember).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Deactivate and revoke access' }));
    await waitFor(() =>
      expect(patchMember).toHaveBeenCalledWith('m-daniyar', {
        displayName: null,
        role: null,
        active: false,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    // The fake server did what the dialog promised.
    expect(api.data.devices.find((d) => d.id === 'd-daniyar-mbp')?.status).toBe('disabled');
    expect(api.data.revocations.at(-1)).toMatchObject({ kind: 'member', target: 'm-daniyar' });
  });

  it('does not offer to deactivate yourself', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });
    expect(screen.getByRole('button', { name: 'You cannot deactivate yourself' })).toBeDisabled();
  });
});

describe('who manages whom', () => {
  it('locks owners and other admins for an admin, as the server does', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });
    expect(screen.getByRole('button', { name: 'Edit olga' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Edit daniyar' })).toBeEnabled();
  });

  it('resets only the password and keeps the second factor', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const reset = vi.spyOn(api, 'resetMemberCredentials');
    const totpBefore = api.data.credentials['m-alice']?.totpConfirmed;
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });

    await user.click(screen.getByRole('button', { name: 'Reset the sign-in of alice' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Initial password'), 'temporary-1');
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));

    await waitFor(() =>
      expect(reset).toHaveBeenCalledWith('m-alice', {
        initialPassword: 'temporary-1',
        resetTotp: false,
      }),
    );
    expect(api.data.credentials['m-alice']).toMatchObject({
      mustChangePassword: true,
      totpConfirmed: totpBefore,
    });
  });

  it('resets only the second factor with an empty password', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const reset = vi.spyOn(api, 'resetMemberCredentials');
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });

    await user.click(screen.getByRole('button', { name: 'Reset the sign-in of alice' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText('Set a new initial password'));
    await user.click(within(dialog).getByLabelText('Reset the second factor (authenticator app)'));
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));

    await waitFor(() =>
      expect(reset).toHaveBeenCalledWith('m-alice', { initialPassword: '', resetTotp: true }),
    );
    expect(api.data.credentials['m-alice']).toMatchObject({ totpConfirmed: false });
  });

  it('never offers resetting your own sign-in', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });
    expect(
      screen.getByRole('button', {
        name: 'Your own sign-in is not reset here: change the password on the sign-in page',
      }),
    ).toBeDisabled();
  });
});

describe('four-eyes on members', () => {
  it('sends a full reset for approval instead of applying it', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    const before = { ...api.data.credentials['m-alice'] };
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });

    await user.click(screen.getByRole('button', { name: 'Reset the sign-in of alice' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Initial password'), 'temporary-1');
    await user.click(within(dialog).getByLabelText('Reset the second factor (authenticator app)'));
    expect(within(dialog).getByText(/This is a full reset/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));

    expect(
      await screen.findByText('Sent to a second administrator for approval'),
    ).toBeInTheDocument();
    // Nothing applied: the credentials are untouched until approval.
    expect(api.data.credentials['m-alice']).toEqual(before);
    const pending = await api.listPendingChanges('pending');
    expect(pending.some((c) => c.kind === 'member.credentials.reset')).toBe(true);
  });

  it('sends a promotion to administrator for approval and keeps the old role', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga', fourEyes: true });
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });

    await user.click(screen.getByRole('button', { name: 'Edit daniyar' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('combobox', { name: 'Role' }));
    await user.click(await screen.findByRole('option', { name: 'Admin' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(
      (await screen.findAllByText('Sent to a second administrator for approval')).length,
    ).toBeGreaterThan(0);
    expect(api.data.members.find((m) => m.id === 'm-daniyar')?.role).toBe('member');
  });
});
