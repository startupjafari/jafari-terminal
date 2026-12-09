import { screen } from '@testing-library/react';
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

  it('is read-only for an admin: the server lets only the owner save', async () => {
    renderScreen(<SettingsScreen />, testApi({ signedInAs: 'm-timur' }));
    expect(await screen.findByRole('note')).toHaveTextContent(
      /Only the owner of the space changes these settings/,
    );
    expect(screen.getByLabelText('Session lifetime, hours')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});
