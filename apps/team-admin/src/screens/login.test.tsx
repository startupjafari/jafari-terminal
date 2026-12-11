import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { MOCK_INITIAL_PASSWORD, MOCK_PASSWORD, MOCK_TOTP, MOCK_TOTP_SECRET } from '../mock/seed';
import { renderWithApp, testApi } from '../test/render';
import { LoginScreen } from './login';

type User = ReturnType<typeof userEvent.setup>;

async function fillCredentials(user: User, email: string, password = MOCK_PASSWORD) {
  await user.type(await screen.findByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

// Refusals are toasts (lib/error-toast.ts), found by their text in the toaster.
describe('sign-in', () => {
  it('asks for the authenticator code after the password, then signs in', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen />);
    const loginLocal = vi.spyOn(api, 'loginLocal');

    await fillCredentials(user, 'olga@acme.example');
    // First request: no code, and never a pending-login id from this screen.
    await waitFor(() =>
      expect(loginLocal).toHaveBeenCalledWith({
        email: 'olga@acme.example',
        password: MOCK_PASSWORD,
        totp: null,
        login: null,
      }),
    );
    await user.type(await screen.findByLabelText('Authenticator code'), MOCK_TOTP);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() =>
      expect(loginLocal).toHaveBeenLastCalledWith({
        email: 'olga@acme.example',
        password: MOCK_PASSWORD,
        totp: MOCK_TOTP,
        login: null,
      }),
    );
    await expect(api.me()).resolves.toMatchObject({ member: { login: 'olga' } });
  });

  it('rejects a wrong password without revealing more', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen />);
    await fillCredentials(user, 'olga@acme.example', 'wrong');
    expect(await screen.findByText('Wrong email or password.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
    await expect(api.me()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('rejects a wrong code and stays on the code step', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen />);
    await fillCredentials(user, 'timur@acme.example');
    await user.type(await screen.findByLabelText('Authenticator code'), '000000');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/The code did not match/)).toBeInTheDocument();
    expect(screen.getByLabelText('Authenticator code')).toBeInTheDocument();
    await expect(api.me()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('does not send a code that is not 6 digits', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen />);
    const loginLocal = vi.spyOn(api, 'loginLocal');
    await fillCredentials(user, 'timur@acme.example');
    await user.type(await screen.findByLabelText('Authenticator code'), '12');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('The code is 6 digits.')).toBeInTheDocument();
    expect(loginLocal).toHaveBeenCalledTimes(1);
  });

  it('walks a first sign-in: new password, authenticator enrolment, code', async () => {
    const user = userEvent.setup();
    const api = testApi();
    renderWithApp(<LoginScreen />, api);
    const changeLocalPassword = vi.spyOn(api, 'changeLocalPassword');

    await fillCredentials(user, 'erlan@acme.example', MOCK_INITIAL_PASSWORD);

    // Step 1: the initial password must be replaced.
    const next = await screen.findByLabelText('New password');
    await user.type(next, 'short');
    await user.type(screen.getByLabelText('Repeat the new password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText(/shorter than 12 characters/)).toBeInTheDocument();
    expect(changeLocalPassword).not.toHaveBeenCalled();

    await user.clear(next);
    await user.clear(screen.getByLabelText('Repeat the new password'));
    await user.type(next, 'a-long-new-password');
    await user.type(screen.getByLabelText('Repeat the new password'), 'a-long-new-password');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() =>
      expect(changeLocalPassword).toHaveBeenCalledWith({
        email: 'erlan@acme.example',
        currentPassword: MOCK_INITIAL_PASSWORD,
        newPassword: 'a-long-new-password',
        totp: null,
      }),
    );

    // Step 2: the enrolment shows the key and the otpauth link as text.
    expect(await screen.findByText(MOCK_TOTP_SECRET)).toBeInTheDocument();
    expect(screen.getByText(/^otpauth:\/\/totp\//)).toBeInTheDocument();
    await expect(api.me()).rejects.toMatchObject({ code: 'unauthorized' });

    // Step 3: a code from the app confirms it and signs in.
    await user.type(screen.getByLabelText('Authenticator code'), MOCK_TOTP);
    await user.click(screen.getByRole('button', { name: 'Confirm and sign in' }));
    await waitFor(() => expect(api.me()).resolves.toMatchObject({ member: { login: 'erlan' } }));
    expect(api.data.credentials['m-erlan']).toMatchObject({
      password: 'a-long-new-password',
      mustChangePassword: false,
      totpConfirmed: true,
    });
  });

  it('says so when the account is locked after repeated failures', async () => {
    const user = userEvent.setup();
    const api = testApi();
    api.data.credentials['m-alice']!.failures = 5;
    renderWithApp(<LoginScreen />, api);
    await fillCredentials(user, 'alice@acme.example');
    expect(await screen.findByText(/Too many failed attempts/)).toBeInTheDocument();
  });

  it('starts SSO at the server route, without any login id', async () => {
    const user = userEvent.setup();
    const onRedirect = vi.fn();
    renderWithApp(<LoginScreen onRedirect={onRedirect} />);
    await user.click(await screen.findByRole('button', { name: 'Sign in with SSO' }));
    expect(onRedirect).toHaveBeenCalledWith('/auth/oidc/start');
  });

  it('hides the password form when local accounts are disabled', async () => {
    const api = testApi();
    const meta = await api.meta();
    api.meta = () => Promise.resolve({ ...meta, localLoginEnabled: false });
    renderWithApp(<LoginScreen />, api);
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it('does not break on a Terminal-login confirmation answer', async () => {
    const user = userEvent.setup();
    const api = testApi();
    vi.spyOn(api, 'loginLocal').mockResolvedValue({
      status: 'confirm_required',
      totpEnrollment: null,
      csrfToken: null,
      approvalToken: 'one-time',
    } as Awaited<ReturnType<typeof api.loginLocal>>);
    renderWithApp(<LoginScreen />, api);
    await fillCredentials(user, 'olga@acme.example');
    expect(await screen.findByText(/finished on the Team Server sign-in page/)).toBeInTheDocument();
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
  });
});
