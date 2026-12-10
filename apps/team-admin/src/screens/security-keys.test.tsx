import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { mockAuthenticator, type Authenticator } from '../lib/webauthn';
import { MOCK_PASSWORD, MOCK_TOTP } from '../mock/seed';
import { renderScreen, renderWithApp, testApi } from '../test/render';
import { LoginScreen } from './login';
import { SecurityKeysScreen } from './security-keys';

type User = ReturnType<typeof userEvent.setup>;

async function addKey(user: User, name: string, code = MOCK_TOTP) {
  await user.click(await screen.findByRole('button', { name: 'Add a key' }));
  const dialog = await screen.findByRole('dialog');
  await user.type(within(dialog).getByLabelText('Key name'), name);
  await user.type(within(dialog).getByLabelText('Authenticator code'), code);
  await user.click(within(dialog).getByRole('button', { name: 'Add' }));
  return dialog;
}

describe('security keys', () => {
  it('adds a key with a current code, lists it and removes it', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-alice' });
    const start = vi.spyOn(api, 'startWebauthnRegistration');
    renderScreen(<SecurityKeysScreen authenticator={mockAuthenticator()} />, api);

    expect(await screen.findByText('No keys yet')).toBeInTheDocument();
    await addKey(user, 'YubiKey 5C');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(start).toHaveBeenCalledWith(MOCK_TOTP);
    expect(await screen.findByText('YubiKey 5C')).toBeInTheDocument();
    expect(api.data.audit.some((r) => r.kind === 'member.webauthn.register')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Remove the key' }));
    expect(await screen.findByText('No keys yet')).toBeInTheDocument();
    await expect(api.myWebauthnKeys()).resolves.toEqual([]);
  });

  it('refuses a wrong code and a cancelled touch, adding nothing', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-alice' });
    const cancelled: Authenticator = {
      ...mockAuthenticator(),
      create: () => Promise.reject(new DOMException('cancelled', 'NotAllowedError')),
    };
    renderScreen(<SecurityKeysScreen authenticator={cancelled} />, api);
    const dialog = await addKey(user, 'key', '000000');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/The code did not match/);
    await user.type(within(dialog).getByLabelText('Authenticator code'), MOCK_TOTP);
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/did not answer/);
    await expect(api.myWebauthnKeys()).resolves.toEqual([]);
  });

  it('says so when the browser has no WebAuthn', async () => {
    const api = testApi({ signedInAs: 'm-alice' });
    const none: Authenticator = { ...mockAuthenticator(), available: () => false };
    renderScreen(<SecurityKeysScreen authenticator={none} />, api);
    expect(await screen.findByText(/cannot talk to security keys/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a key' })).not.toBeInTheDocument();
  });

  it('signs in with a key instead of the code; the challenge works once', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    const authenticator = mockAuthenticator();
    const challenge = await api.startWebauthnRegistration(MOCK_TOTP);
    await api.finishWebauthnRegistration({
      name: 'key',
      credential: await authenticator.create(challenge.publicKey),
    });
    await api.logout();
    const loginWebauthn = vi.spyOn(api, 'loginWebauthn');
    renderWithApp(<LoginScreen authenticator={authenticator} />, api);

    await user.type(await screen.findByLabelText('Email'), 'timur@acme.example');
    await user.type(screen.getByLabelText('Password'), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Sign in with a security key' }));
    await waitFor(() =>
      expect(loginWebauthn).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'timur@acme.example' }),
      ),
    );
    await expect(api.me()).resolves.toMatchObject({ member: { login: 'timur' } });
    // The same answer again finds no challenge.
    const used = loginWebauthn.mock.calls[0]![0];
    await expect(api.loginWebauthn(used)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('offers no key button to an account without keys', async () => {
    const user = userEvent.setup();
    renderWithApp(<LoginScreen authenticator={mockAuthenticator()} />);
    await user.type(await screen.findByLabelText('Email'), 'olga@acme.example');
    await user.type(screen.getByLabelText('Password'), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByLabelText('Authenticator code')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Sign in with a security key' }),
    ).not.toBeInTheDocument();
  });

  it('removes the keys when an administrator resets the second factor', async () => {
    const api = testApi({ signedInAs: 'm-alice' });
    const authenticator = mockAuthenticator();
    const challenge = await api.startWebauthnRegistration(MOCK_TOTP);
    await api.finishWebauthnRegistration({
      name: 'key',
      credential: await authenticator.create(challenge.publicKey),
    });
    await api.logout();
    // One fake API, another session: the owner resets alice's second factor.
    await api.loginLocal({
      email: 'olga@acme.example',
      password: MOCK_PASSWORD,
      totp: MOCK_TOTP,
      login: null,
    });
    await api.resetMemberCredentials('m-alice', { initialPassword: '', resetTotp: true });
    expect(api.data.audit.some((r) => r.kind === 'member.webauthn.reset')).toBe(true);
    await api.logout();
    const answer = await api.loginLocal({
      email: 'alice@acme.example',
      password: MOCK_PASSWORD,
      totp: null,
      login: null,
    });
    expect(answer.status).toBe('totp_enroll_required');
    expect(answer.webauthn).toBeUndefined();
  });
});
