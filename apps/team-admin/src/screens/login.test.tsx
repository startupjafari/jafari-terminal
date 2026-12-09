import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { MOCK_PASSWORD, MOCK_TOTP } from '../mock/seed';
import { renderWithApp } from '../test/render';
import { LoginScreen, pendingLoginFromSearch } from './login';

const pending = { login: 'login-123', userCode: 'WXYZ-1234' };

async function fillCredentials(
  user: ReturnType<typeof userEvent.setup>,
  email: string,
  password = MOCK_PASSWORD,
) {
  await user.type(await screen.findByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
}

describe('pendingLoginFromSearch', () => {
  it('is null on a plain sign-in page', () => {
    expect(pendingLoginFromSearch(new URLSearchParams(''))).toBeNull();
  });

  it('reads the login id and a well-formed code', () => {
    expect(pendingLoginFromSearch(new URLSearchParams('login=abc&code=wxyz-1234'))).toEqual({
      login: 'abc',
      userCode: 'WXYZ-1234',
    });
  });

  it('refuses to display anything that is not a code', () => {
    expect(
      pendingLoginFromSearch(new URLSearchParams('login=abc&code=<b>call+this+number</b>')),
    ).toEqual({ login: 'abc', userCode: null });
  });
});

describe('sign-in', () => {
  it('signs in with a local account', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen pending={null} />);
    const loginLocal = vi.spyOn(api, 'loginLocal');

    await fillCredentials(user, 'olga@acme.example');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(loginLocal).toHaveBeenCalledTimes(1));
    expect(loginLocal).toHaveBeenCalledWith({
      email: 'olga@acme.example',
      password: MOCK_PASSWORD,
      totp: null,
      login: null,
    });
    await expect(api.me()).resolves.toMatchObject({ member: { login: 'olga' } });
  });

  it('asks for the TOTP code only when the server requires it', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen pending={null} />);
    const loginLocal = vi.spyOn(api, 'loginLocal');

    await fillCredentials(user, 'timur@acme.example');
    expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/requires a code/);
    await user.type(screen.getByLabelText('Authenticator code'), MOCK_TOTP);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(loginLocal).toHaveBeenCalledTimes(2));
    expect(loginLocal.mock.calls[1]?.[0]).toMatchObject({ totp: MOCK_TOTP });
    await expect(api.me()).resolves.toMatchObject({ member: { login: 'timur' } });
  });

  it('shows a wrong password as such and stays on the form', async () => {
    const user = userEvent.setup();
    renderWithApp(<LoginScreen pending={null} />);
    await fillCredentials(user, 'olga@acme.example', 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong email or password.');
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
  });

  it('redirects to the OIDC start route for SSO', async () => {
    const user = userEvent.setup();
    const onRedirect = vi.fn();
    renderWithApp(<LoginScreen pending={null} onRedirect={onRedirect} />);
    await user.click(await screen.findByRole('button', { name: 'Sign in with SSO' }));
    expect(onRedirect).toHaveBeenCalledWith('/auth/oidc/start');
  });
});

describe('approving a Terminal/CLI login', () => {
  it('shows the user code prominently', async () => {
    renderWithApp(<LoginScreen pending={pending} />);
    expect(
      await screen.findByRole('heading', { name: 'Approve a Jafari Terminal sign-in' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('user-code')).toHaveTextContent('WXYZ-1234');
    expect(screen.getByText(/Compare it with the code shown in Terminal/)).toBeInTheDocument();
  });

  it('says so when it has no code to show', async () => {
    renderWithApp(<LoginScreen pending={{ login: 'login-123', userCode: null }} />);
    expect(await screen.findByText(/did not receive the request code/)).toBeInTheDocument();
    expect(screen.queryByTestId('user-code')).not.toBeInTheDocument();
  });

  it('sends nothing until the person presses Approve, then approves with the login id', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen pending={pending} />);
    const loginLocal = vi.spyOn(api, 'loginLocal');

    await fillCredentials(user, 'alice@acme.example');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    // The explicit step: a question, Approve and Deny; no request yet.
    expect(screen.getByText('Allow the sign-in as alice@acme.example?')).toBeInTheDocument();
    expect(screen.getByTestId('user-code')).toHaveTextContent('WXYZ-1234');
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    expect(loginLocal).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Sign-in approved')).toBeInTheDocument();
    expect(loginLocal).toHaveBeenCalledTimes(1);
    expect(loginLocal).toHaveBeenCalledWith({
      email: 'alice@acme.example',
      password: MOCK_PASSWORD,
      totp: null,
      login: 'login-123',
    });
  });

  it('denies without calling the server', async () => {
    const user = userEvent.setup();
    const { api } = renderWithApp(<LoginScreen pending={pending} />);
    const loginLocal = vi.spyOn(api, 'loginLocal');

    await fillCredentials(user, 'alice@acme.example');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Deny' }));

    expect(screen.getByText('Request denied')).toBeInTheDocument();
    expect(screen.getByText(/Nothing was sent to the server/)).toBeInTheDocument();
    expect(loginLocal).not.toHaveBeenCalled();
    await expect(api.me()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('returns to the form when approval fails on the password', async () => {
    const user = userEvent.setup();
    renderWithApp(<LoginScreen pending={pending} />);
    await fillCredentials(user, 'alice@acme.example', 'wrong');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong email or password.');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });

  it('passes the login id to SSO', async () => {
    const user = userEvent.setup();
    const onRedirect = vi.fn();
    renderWithApp(<LoginScreen pending={pending} onRedirect={onRedirect} />);
    await user.click(await screen.findByRole('button', { name: 'Approve with SSO' }));
    expect(onRedirect).toHaveBeenCalledWith('/auth/oidc/start?login=login-123');
  });
});
