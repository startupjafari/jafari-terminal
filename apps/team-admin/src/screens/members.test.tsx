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

  it('resets a local account to an initial password', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const reset = vi.spyOn(api, 'resetMemberCredentials');
    renderScreen(<MembersScreen />, api);
    await screen.findByRole('table', { name: 'Members' });

    await user.click(
      screen.getByRole('button', { name: 'Reset password and second factor of alice' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Initial password'), 'temporary-1');
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));

    await waitFor(() =>
      expect(reset).toHaveBeenCalledWith('m-alice', { initialPassword: 'temporary-1' }),
    );
    expect(api.data.credentials['m-alice']).toMatchObject({
      mustChangePassword: true,
      totpConfirmed: false,
    });
  });
});
