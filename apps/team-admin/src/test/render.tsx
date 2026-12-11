import type { ReactElement } from 'react';
import { render } from '@testing-library/react';

import type { TeamApi } from '../api/types';
import { ApiProvider } from '../app/api-context';
import { SessionProvider, useSession } from '../app/session';
import { createFakeApi, type FakeOptions, type FakeTeamApi } from '../mock/fake-api';
import { Toaster } from '../ui/sonner';

/** A fake API without latency and with a fixed clock, optionally signed in. */
export function testApi(options: FakeOptions = {}): FakeTeamApi {
  return createFakeApi({
    delayMs: 0,
    signedInAs: null,
    now: () => 1_800_000_000,
    // Four-eyes off unless a test is about it: gated calls then apply at once.
    fourEyes: false,
    ...options,
  });
}

/** Renders inside the providers every screen expects. */
export function renderWithApp(ui: ReactElement, api: TeamApi = testApi()) {
  return {
    api,
    ...render(
      <ApiProvider api={api}>
        <SessionProvider>{ui}</SessionProvider>
        <Toaster />
      </ApiProvider>,
    ),
  };
}

function SignedInOnly({ children }: { children: ReactElement }) {
  const { state } = useSession();
  return state.status === 'signedIn' ? children : null;
}

/** Renders a screen that lives inside the shell: only once the session is loaded. */
export function renderScreen(ui: ReactElement, api: TeamApi) {
  return renderWithApp(<SignedInOnly>{ui}</SignedInOnly>, api);
}
