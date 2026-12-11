import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { renderScreen, testApi } from '../test/render';
import { OverviewScreen } from './overview';

describe('OverviewScreen', () => {
  it('shows the situation as cards, without tables', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<OverviewScreen />, api);

    // Who is connected: one card per member.
    const logins = new Set(api.data.presence.map((p) => p.memberLogin));
    for (const login of logins) {
      expect(await screen.findByRole('listitem', { name: login })).toBeInTheDocument();
    }
    // Server health: the fleet bar names every state with its count.
    expect(await screen.findByRole('img', { name: /OK: \d+/ })).toBeInTheDocument();
    // What is happening: each event card opens its audit record.
    const feed = (await screen.findByRole('heading', { name: 'What is happening' })).closest(
      '[data-slot="section-panel"]',
    ) as HTMLElement;
    const links = await within(feed).findAllByRole('link', { name: /./ });
    expect(links.some((a) => a.getAttribute('href')?.startsWith('/audit?seq='))).toBe(true);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
