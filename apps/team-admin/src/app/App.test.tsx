import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { TeamApiError } from '../api/errors';
import { renderWithApp, testApi } from '../test/render';
import { App } from './App';
import { setLocale } from '../i18n';
import { navigate } from './router';
import { notifyUnauthorized } from './session';

async function navLabels() {
  const nav = await screen.findByRole('navigation', { name: 'Sections' });
  return within(nav)
    .getAllByRole('link')
    .map((a) => a.querySelector('[data-nav-label]')?.textContent ?? a.textContent);
}

describe('App', () => {
  it('shows the sign-in page to an anonymous browser under /signin', async () => {
    window.history.replaceState(null, '', '/servers');
    renderWithApp(<App />);
    expect(
      await screen.findByRole('heading', { name: 'Sign in to the admin console' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/signin');
  });

  it('sends a signed-in browser from /signin to its home screen', async () => {
    window.history.replaceState(null, '', '/signin');
    renderWithApp(<App />, testApi({ signedInAs: 'm-aigerim' }));
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(window.location.pathname).toBe('/presence');
  });

  it('gives an owner the whole console', async () => {
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    expect(await navLabels()).toEqual([
      'Overview',
      'Gateway sessions',
      'Session recordings',
      'Audit',
      'Members',
      'Devices',
      'Servers',
      'Server groups',
      'SSH gateways',
      'Policies',
      'Access requests',
      'Awaiting approval',
      'Revocations',
      'Authorities',
      'Break-glass',
      'Security settings',
      'Settings',
      'SCIM',
      'My devices',
      'Security keys',
    ]);
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  });

  it('gives an auditor the read-only screens and lands on Presence', async () => {
    renderWithApp(<App />, testApi({ signedInAs: 'm-aigerim' }));
    expect(await navLabels()).toEqual([
      'Presence',
      'Gateway sessions',
      'Session recordings',
      'Audit',
      'SSH gateways',
      'Access requests',
      'Awaiting approval',
      'Break-glass',
      'Security keys',
    ]);
    expect(window.location.pathname).toBe('/presence');
    expect(await screen.findByRole('table', { name: 'Connected now' })).toBeInTheDocument();
  });

  it('opens the notifications in the sidebar from the bell, as in StudentHub', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    await screen.findByRole('navigation', { name: 'Sections' });
    const [bell] = screen.getAllByRole('button', { name: /^Notifications:/ });
    await user.click(bell!);
    const panel = await screen.findByRole('region', { name: 'Notifications' });
    // The panel takes the place of the sections; the screen stays where it was.
    expect(screen.queryByRole('navigation', { name: 'Sections' })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    await user.click(within(panel).getByRole('button', { name: 'Back to the sections' }));
    expect(await screen.findByRole('navigation', { name: 'Sections' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Notifications' })).not.toBeInTheDocument();
  });

  it('switches the language from the card of the user strip', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    await screen.findByRole('navigation', { name: 'Sections' });
    await user.click(screen.getByRole('button', { name: /Olga Petrova/ }));
    const languages = await screen.findByRole('group', { name: 'Interface language' });
    expect(within(languages).getByRole('button', { name: 'English' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(within(languages).getByRole('button', { name: 'Русский' }));
    expect(await screen.findByRole('navigation', { name: 'Разделы' })).toBeInTheDocument();
    act(() => setLocale('en', true));
  });

  it('opens the panel on the home screen from the address of the former screen', async () => {
    window.history.replaceState(null, '', '/notifications');
    renderWithApp(<App />, testApi({ signedInAs: 'm-aigerim' }));
    expect(await screen.findByRole('region', { name: 'Notifications' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/presence');
  });

  it('gives a member their own devices and the approval inbox', async () => {
    renderWithApp(<App />, testApi({ signedInAs: 'm-alice' }));
    expect(await navLabels()).toEqual(['Access requests', 'My devices', 'Security keys']);
    expect(screen.queryByRole('button', { name: /^Notifications:/ })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/my/devices');
    const table = await screen.findByRole('table', { name: 'My devices' });
    expect(within(table).getByText('laptop-1')).toBeInTheDocument();
    expect(within(table).getByText('home-pc')).toBeInTheDocument();
    expect(within(table).queryByText('olga-mbp')).not.toBeInTheDocument();
  });

  it('refuses an admin screen opened by address', async () => {
    window.history.replaceState(null, '', '/members');
    renderWithApp(<App />, testApi({ signedInAs: 'm-alice' }));
    expect(
      await screen.findByText('This section is not available for your role'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('returns to sign-in when the server answers 401', async () => {
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => notifyUnauthorized());
    expect(
      await screen.findByRole('heading', { name: 'Sign in to the admin console' }),
    ).toBeInTheDocument();
  });

  it('has no /login route: approving a Terminal login is the server page, not the console', async () => {
    window.history.replaceState(null, '', '/login?login=abc&code=ABCD-9999');
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    expect(await screen.findByText('There is no such page')).toBeInTheDocument();
    expect(screen.queryByText('ABCD-9999')).not.toBeInTheDocument();
  });

  it('shows a retry when the Team Server is unreachable', async () => {
    const api = testApi();
    api.meta = () => Promise.reject(new TeamApiError(0, 'network', 'Failed to fetch'));
    renderWithApp(<App />, api);
    expect(await screen.findByText('Team Server is unreachable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('navigates between screens without a reload', async () => {
    renderWithApp(<App />, testApi({ signedInAs: 'm-olga' }));
    await screen.findByRole('navigation', { name: 'Sections' });
    act(() => navigate('/authorities'));
    expect(
      await screen.findByRole('table', { name: 'Certificate authorities' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Authorities' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });
});
