import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { DevicesScreen, MyDevicesScreen } from './devices';

const rowNames = (table: HTMLElement) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('cell')[0]?.textContent ?? '');

describe('devices (server-paged)', () => {
  it('asks the server to search by the owner and to sort by them', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    const pageDevices = vi.spyOn(api, 'pageDevices');
    renderScreen(<DevicesScreen />, api);

    const table = await screen.findByRole('table', { name: 'Devices' });
    // What needs a decision first: the server's `status` order.
    expect(pageDevices).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, sort: 'status', dir: 'asc' }),
    );
    expect(rowNames(table)[0]).toMatch(/home-pc|erlan-laptop/);

    await user.type(screen.getByPlaceholderText('Device, member or fingerprint'), 'Alice Kim');
    await waitFor(() =>
      expect(pageDevices).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Alice Kim' })),
    );
    await waitFor(() => expect(rowNames(table)).toHaveLength(2));
    expect(rowNames(table).join(' ')).toMatch(/home-pc.*laptop-1/);
    // The KPI tiles count the whole list, not the search.
    expect(await screen.findByText('Awaiting approval')).toBeInTheDocument();

    await user.click(within(table).getByRole('button', { name: /Member/ }));
    await waitFor(() =>
      expect(pageDevices).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: 'member', q: 'Alice Kim' }),
      ),
    );
  });

  it("lists the member's own devices and searches them on the server", async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-alice' });
    renderScreen(<MyDevicesScreen />, api);

    const table = await screen.findByRole('table', { name: 'My devices' });
    expect(rowNames(table)).toHaveLength(2);
    // One of them waits for an administrator.
    expect(screen.getByRole('status')).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText('Device, platform or fingerprint'), 'home');
    await waitFor(() => expect(rowNames(table)).toHaveLength(1));
    expect(rowNames(table)[0]).toMatch(/home-pc/);
  });
});
