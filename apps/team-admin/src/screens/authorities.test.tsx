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
});
