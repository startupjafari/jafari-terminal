import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { PoliciesScreen } from './policies';

describe('policy editor', () => {
  it('rewrites the plain-language summary as the policy is built, then saves it', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const createPolicy = vi.spyOn(api, 'createPolicy');
    renderScreen(<PoliciesScreen />, api);

    await screen.findByRole('table', { name: 'Policies' });
    await user.click(screen.getByRole('button', { name: 'Add policy' }));
    const dialog = await screen.findByRole('dialog');
    const summary = within(dialog).getByTestId('policy-summary');
    expect(summary).toHaveTextContent('Nobody matches this policy');

    await user.type(within(dialog).getByLabelText('Policy'), 'Frontend: staging');
    await user.click(within(dialog).getByLabelText('Admin'));
    expect(summary).toHaveTextContent('No access to anything');

    await user.click(within(dialog).getByRole('checkbox', { name: /Staging/ }));
    await user.click(within(dialog).getByRole('checkbox', { name: /Web/ }));
    expect(summary).toHaveTextContent(
      'Access for: admins. To: STAGE environments and server groups «Web». Certificate lifetime: 8 h. ' +
        'No port or agent forwarding. Connections are accepted from any address.',
    );

    const ttl = within(dialog).getByLabelText('Certificate lifetime');
    await user.clear(ttl);
    await user.type(ttl, '2');
    await user.click(within(dialog).getByRole('switch', { name: 'Port forwarding' }));
    expect(summary).toHaveTextContent('Certificate lifetime: 2 h. Port forwarding is allowed');

    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createPolicy).toHaveBeenCalledTimes(1));
    expect(createPolicy).toHaveBeenCalledWith({
      name: 'Frontend: staging',
      subjects: { memberIds: [], roles: ['admin'], idpGroups: [] },
      environments: ['staging'],
      groupIds: ['g-web'],
      ttlSecs: 7200,
      permitPortForwarding: true,
      permitAgentForwarding: false,
      sourceAddresses: [],
      enabled: true,
      requiresApproval: false,
      approverMemberIds: [],
      maxRequestSecs: 0,
    });
    expect(await screen.findByText('Frontend: staging')).toBeInTheDocument();
  });

  it('does not save a lifetime outside 15 minutes – 12 hours', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const createPolicy = vi.spyOn(api, 'createPolicy');
    renderScreen(<PoliciesScreen />, api);
    await screen.findByRole('table', { name: 'Policies' });
    await user.click(screen.getByRole('button', { name: 'Add policy' }));
    const dialog = await screen.findByRole('dialog');

    await user.type(within(dialog).getByLabelText('Policy'), 'Too long');
    const ttl = within(dialog).getByLabelText('Certificate lifetime');
    await user.clear(ttl);
    await user.type(ttl, '24');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));

    expect(
      within(dialog).getByText('The lifetime is from 15 minutes to 12 hours.'),
    ).toBeInTheDocument();
    expect(createPolicy).not.toHaveBeenCalled();
  });
});
