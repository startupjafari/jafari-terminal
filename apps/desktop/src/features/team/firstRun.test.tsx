import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';

import { personalStatus, signedInStatus } from '../../test/fakeTeam';
import {
  FIRST_RUN_KEY,
  firstRunChoice,
  isFreshInstall,
  offerModeChoice,
  useFirstRun,
  type InstallFacts,
} from './firstRun';
import { FirstRunDialog } from './FirstRunDialog';
import { useTeamUi } from './ui';

const FRESH: InstallFacts = { profiles: 0, groups: 0, history: 0, team: personalStatus() };

describe('the first start: «Как будете работать?»', () => {
  beforeEach(() => {
    localStorage.clear();
    useFirstRun.setState({ open: false });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
  });

  it('is asked on a genuinely fresh installation', () => {
    expect(isFreshInstall(FRESH)).toBe(true);
    // A core without team mode answers nothing: still a fresh personal installation.
    expect(isFreshInstall({ ...FRESH, team: null })).toBe(true);
    offerModeChoice(FRESH);
    expect(useFirstRun.getState().open).toBe(true);
    // Not recorded until answered: quitting now asks again next start.
    expect(firstRunChoice()).toBeNull();
  });

  it.each([
    ['servers', { ...FRESH, profiles: 2 }],
    ['groups', { ...FRESH, groups: 1 }],
    ['a connection history', { ...FRESH, history: 1 }],
    ['a team account', { ...FRESH, team: signedInStatus() }],
    [
      'a team account whose session ended',
      { ...FRESH, team: signedInStatus({ state: 'needsSignIn' }) },
    ],
  ])('never interrupts someone who already has %s', (_what, facts) => {
    offerModeChoice(facts);
    expect(useFirstRun.getState().open).toBe(false);
    expect(firstRunChoice()).toBe('existing');
    // …and not later either, once everything was deleted.
    offerModeChoice(FRESH);
    expect(useFirstRun.getState().open).toBe(false);
  });

  it('never interrupts someone who has used the app (UI state of earlier runs)', () => {
    localStorage.setItem('jafari-terminal.sidebar.width', '280');
    offerModeChoice(FRESH);
    expect(useFirstRun.getState().open).toBe(false);
    expect(firstRunChoice()).toBe('existing');
  });

  it('is not asked twice', () => {
    localStorage.setItem(FIRST_RUN_KEY, 'personal');
    offerModeChoice(FRESH);
    expect(useFirstRun.getState().open).toBe(false);
  });

  it('«Без аккаунта» continues as the app always worked and remembers the answer', async () => {
    offerModeChoice(FRESH);
    render(<FirstRunDialog />);
    const dialog = await screen.findByRole('dialog', { name: 'Как будете работать?' });
    expect(dialog).toHaveTextContent('Настройки → Аккаунт');
    await userEvent.setup().click(screen.getByRole('button', { name: /Без аккаунта/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(firstRunChoice()).toBe('personal');
    expect(useTeamUi.getState().signIn).toBe(false);
  });

  it('«Войти в команду» goes on to the sign-in', async () => {
    offerModeChoice(FRESH);
    render(<FirstRunDialog />);
    await userEvent.setup().click(await screen.findByRole('button', { name: /Войти в команду/ }));
    expect(firstRunChoice()).toBe('team');
    expect(useTeamUi.getState().signIn).toBe(true);
    expect(useFirstRun.getState().open).toBe(false);
  });

  it('closing it is «Без аккаунта»', async () => {
    offerModeChoice(FRESH);
    render(<FirstRunDialog />);
    await screen.findByRole('dialog');
    await userEvent.setup().keyboard('{Escape}');
    expect(firstRunChoice()).toBe('personal');
    expect(useFirstRun.getState().open).toBe(false);
  });
});
