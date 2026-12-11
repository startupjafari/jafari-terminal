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
});
