import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamStatus } from '@jafari-terminal/shared-types';

import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { installFakeCore } from '../../test/fakeCore';
import { personalStatus, signedInStatus } from '../../test/fakeTeam';
import { TeamSignInDialog } from './TeamSignInDialog';
import { openTeamSignIn, useTeamUi } from './ui';

const TITLE = 'Вход в команду';

async function open(status: TeamStatus = personalStatus()) {
  const core = installFakeCore([], { team: { status } });
  useTeam.getState().setStatus(status);
  render(<TeamSignInDialog />);
  act(() => openTeamSignIn());
  await screen.findByRole('dialog', { name: TITLE });
  const user = userEvent.setup();
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  /** Types the address and continues to the browser step. */
  const start = async (address = 'team.acme.test') => {
    await user.type(screen.getByLabelText('Адрес Team Server'), address);
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
  };
  const toCode = async () => {
    await start();
    await screen.findByText('WDJB-MJHT');
    await waitFor(() => expect(core.team.waiting()).toBe(true));
  };
  return { core, user, called, start, toCode };
}

const closed = () =>
  waitFor(() => expect(screen.queryByRole('dialog', { name: TITLE })).not.toBeInTheDocument());

describe('team sign-in', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  it('checks the address before any request: https, or http for loopback only', async () => {
    const { user, called } = await open();
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Введите адрес Team Server.');

    await user.type(screen.getByLabelText('Адрес Team Server'), 'http://team.acme.test');
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Нужен адрес https://');
    expect(called('team_login_start')).toHaveLength(0);
  });

  it('approved: shows the space and the code, opens the browser, waits, signs in', async () => {
    const { core, called, toCode } = await open();
    await toCode();
    expect(called('team_login_start')[0]?.args).toEqual({ serverUrl: 'https://team.acme.test' });
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.getByLabelText('Код для браузера')).toHaveTextContent('WDJB-MJHT');
    // TD-019: the person types the code into the page, which does not show it.
    expect(screen.getByText(/Войдите там и введите этот код/)).toBeInTheDocument();
    expect(screen.getByText(/Сама страница код не показывает/)).toBeInTheDocument();
    expect(called('team_login_open_browser')).toHaveLength(1);
    expect(screen.getByText('Ждём подтверждения в браузере…')).toBeInTheDocument();

    act(() => core.team.approve());
    await closed();
    expect(useTeam.getState().status?.state).toBe('signedIn');
    expect(useToasts.getState().toasts.at(-1)?.text).toBe('Вы вошли в пространство «Acme»');
  });

  it('the code is large, monospace and copyable', async () => {
    const { user, toCode } = await open();
    await toCode();
    // After userEvent.setup(), which puts its own clipboard in place.
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const code = screen.getByTestId('team-user-code');
    expect(code).toHaveClass('font-mono', 'text-display');
    await user.click(screen.getByRole('button', { name: 'Скопировать код' }));
    expect(writeText).toHaveBeenCalledWith('WDJB-MJHT');
    await waitFor(() => expect(useToasts.getState().toasts.at(-1)?.text).toBe('Код скопирован'));
  });

  it('offers to open the browser again and to copy the link; says when the browser did not open', async () => {
    const { core, user, called, start } = await open();
    core.team.setBrowserWorks(false);
    await start();
    expect(await screen.findByText(/Браузер открыть не удалось/)).toBeInTheDocument();
    expect(screen.getByTestId('team-verification-url')).toHaveTextContent(
      'https://team.acme.test/device?code=WDJB-MJHT',
    );

    core.team.setBrowserWorks(true);
    await user.click(screen.getByRole('button', { name: 'Открыть браузер ещё раз' }));
    await waitFor(() =>
      expect(screen.queryByText(/Браузер открыть не удалось/)).not.toBeInTheDocument(),
    );
    expect(called('team_login_open_browser')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Скопировать ссылку' }));
    expect(await navigator.clipboard.readText()).toBe(
      'https://team.acme.test/device?code=WDJB-MJHT',
    );
  });

  it('denied in the browser: says so and lets the person try again', async () => {
    const { core, user, toCode } = await open();
    await toCode();
    act(() => core.team.deny());
    expect(await screen.findByRole('alert')).toHaveTextContent('Вход отклонён в браузере.');
    await user.click(screen.getByRole('button', { name: 'Попробовать снова' }));
    // Back at the address, which is kept.
    expect(screen.getByLabelText('Адрес Team Server')).toHaveValue('team.acme.test');
  });

  it('not confirmed in time: says the sign-in expired', async () => {
    const { core, toCode } = await open();
    await toCode();
    act(() => core.team.expire());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Вход не был подтверждён вовремя. Начните заново.',
    );
  });

  it('cancelled by the person: cancels in the core and closes', async () => {
    const { user, called, toCode } = await open();
    await toCode();
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    await closed();
    expect(called('team_login_cancel')).toHaveLength(1);
    expect(useTeam.getState().status?.mode).toBe('personal');
  });

  it('device waits for an administrator: says so, re-checks, closes once approved', async () => {
    const { core, user, called, toCode } = await open();
    await toCode();
    act(() => core.team.approve('pending'));
    expect(
      await screen.findByText('Устройство ждёт подтверждения администратора'),
    ).toBeInTheDocument();
    expect(useTeam.getState().status?.device?.status).toBe('pending');

    await user.click(screen.getByRole('button', { name: 'Проверить' }));
    await waitFor(() => expect(called('team_refresh')).toHaveLength(1));
    expect(useToasts.getState().toasts.at(-1)?.text).toBe('Устройство ещё не подтверждено');
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument();

    const device = core.team.status().device!;
    core.team.set({ device: { ...device, status: 'active' } });
    await user.click(screen.getByRole('button', { name: 'Проверить' }));
    await closed();
  });

  it('team.device_pending from the wait is the same waiting screen', async () => {
    const { core, toCode } = await open();
    await toCode();
    act(() => core.team.rejectWait('team.device_pending'));
    expect(
      await screen.findByText('Устройство ждёт подтверждения администратора'),
    ).toBeInTheDocument();
  });

  it('a disabled device: says so, with nothing to retry', async () => {
    const { core, toCode } = await open();
    await toCode();
    act(() => core.team.rejectWait('team.device_disabled'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Устройство отключено администратором',
    );
    expect(screen.queryByRole('button', { name: 'Проверить' })).not.toBeInTheDocument();
  });

  it.each([
    ['team.unreachable', 'Team Server недоступен. Проверьте адрес и подключение к сети.'],
    ['team.api_version', 'Team Server работает на другой версии протокола.'],
    ['team.tls', 'Не удалось установить защищённое соединение с Team Server'],
  ])('%s when starting: said under the address', async (code, text) => {
    const { core, start } = await open();
    core.team.failNext('team_login_start', code);
    await start();
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    // Still at the address: nothing was started.
    expect(screen.getByLabelText('Адрес Team Server')).toBeInTheDocument();
    expect(core.team.waiting()).toBe(false);
  });

  it('no OS keychain (or Portable Mode): explains why team mode is unavailable', async () => {
    await open(
      personalStatus({ available: false, unavailableReason: 'portable mode has no keychain' }),
    );
    expect(screen.getByText('Командный режим недоступен на этом компьютере')).toBeInTheDocument();
    expect(screen.getByText(/Portable Mode/)).toBeInTheDocument();
    expect(screen.getByText('Причина: portable mode has no keychain')).toBeInTheDocument();
    expect(screen.queryByLabelText('Адрес Team Server')).not.toBeInTheDocument();
  });

  it('the session ended: the known space is offered for signing in again', async () => {
    await open(signedInStatus({ state: 'needsSignIn' }));
    expect(screen.getByLabelText('Адрес Team Server')).toHaveValue('https://team.acme.test');
  });
});
