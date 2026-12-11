import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { PresenceScreen } from './overview';

describe('PresenceScreen', () => {
  it('counts, searches and sorts on the server', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const page = vi.spyOn(api, 'pagePresence');
    const all = api.data.presence;
    renderScreen(<PresenceScreen />, api);

    const table = await screen.findByRole('table', { name: 'Connected now' });
    expect(within(table).getAllByRole('row')).toHaveLength(all.length + 1);
    expect(page.mock.lastCall?.[0]).toMatchObject({ page: 1, q: null });
    const members = new Set(all.map((p) => p.memberId)).size;
    expect(
      screen.getByText('Members online').closest('[data-slot="metric-tile"]'),
    ).toHaveTextContent(String(members));

    const one = all[all.length - 1]!;
    await user.type(
      screen.getByRole('searchbox', { name: 'Member, device or server' }),
      one.osUser,
    );
    await waitFor(() => expect(page.mock.lastCall?.[0]).toMatchObject({ q: one.osUser }));
    const matching = all.filter((p) =>
      [p.memberLogin, p.deviceName, p.serverName, p.osUser].some((v) =>
        v.toLowerCase().includes(one.osUser.toLowerCase()),
      ),
    );
    await waitFor(() =>
      expect(within(table).getAllByRole('row')).toHaveLength(matching.length + 1),
    );
    // The footer carries the total of the search (the toolbar has no «shown» count).
    expect(screen.getByText(new RegExp(`Rows: ${matching.length}`))).toBeInTheDocument();

    await user.click(within(table).getByRole('button', { name: /Connected/ }));
    await waitFor(() =>
      expect(page.mock.lastCall?.[0]).toMatchObject({ sort: 'since', dir: 'asc', page: 1 }),
    );
  });
});
