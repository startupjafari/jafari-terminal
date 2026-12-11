import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { SettingsScreen } from './settings';

describe('SettingsScreen', () => {
  it('lets the owner edit and save', async () => {
    renderScreen(<SettingsScreen />, testApi({ signedInAs: 'm-olga' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByLabelText('Session lifetime, hours')).toBeEnabled();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('saves from the button in the page header', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<SettingsScreen />, api);
    const save = await screen.findByRole('button', { name: 'Save' });
    // The form's buttons stand in the header, outside the form they submit.
    expect(save.closest('[data-slot="page-actions"]')).not.toBeNull();
    const name = screen.getByLabelText('Space name');
    await user.clear(name);
    await user.type(name, 'Acme Ops');
    await user.click(save);
    await waitFor(() => expect(api.data.settings.spaceName).toBe('Acme Ops'));
  });

  it('is read-only for an admin: the server lets only the owner save', async () => {
    renderScreen(<SettingsScreen />, testApi({ signedInAs: 'm-timur' }));
    expect(await screen.findByRole('note')).toHaveTextContent(
      /Only the owner of the space changes these settings/,
    );
    expect(screen.getByLabelText('Session lifetime, hours')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});
