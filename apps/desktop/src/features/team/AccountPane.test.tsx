import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TeamStatus } from '@jafari-terminal/shared-types';

import { useTeam } from '../../stores/team';
import { useToasts } from '../../stores/toasts';
import { installFakeCore } from '../../test/fakeCore';
import { personalStatus, signedInStatus, teamServer } from '../../test/fakeTeam';
import { searchSettings, SETTINGS_PANES } from '../settings/registry';
import { AccountPane } from './AccountPane';
import { formatTeamTime } from './format';
import { rememberOsUser, defaultOsUser } from './ids';
import { useTeamUi } from './ui';

async function show(status: TeamStatus) {
  const core = installFakeCore([], {
    team: { status, servers: [teamServer({ id: 'web' })] },
  });
  render(<AccountPane />);
  // The pane reads the state itself (the Settings window has its own stores).
  await waitFor(() => expect(useTeam.getState().status).not.toBeNull());
  const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd);
  return { core, called, user: userEvent.setup() };
}

describe('Настройки → Аккаунт', () => {
  beforeEach(() => {
    localStorage.clear();
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamUi.setState({ signIn: false, pickUser: null, details: null });
    useToasts.setState({ toasts: [] });
  });

  it('is a pane of the Settings window and the search finds it', () => {
    expect(SETTINGS_PANES.map((p) => p.label)).toContain('Аккаунт');
    expect(searchSettings('команда').some((h) => h.pane === 'account')).toBe(true);
    expect(searchSettings('sign in')[0]?.id).toBe('teamAccount');
  });

  it('personal mode: says so and offers to sign in — nothing else', async () => {
    const { user, called } = await show(personalStatus());
    expect(screen.getByTestId('team-mode')).toHaveTextContent('Без аккаунта');
    expect(screen.getByText(/Запросов к Team Server нет/)).toBeInTheDocument();
    expect(screen.queryByText('Сертификат')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Выйти из команды' })).not.toBeInTheDocument();
    // Only the local state was read.
    expect(called('team_servers')).toHaveLength(0);
    expect(called('team_refresh')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Войти в команду' }));
    expect(await screen.findByRole('dialog', { name: 'Вход в команду' })).toBeInTheDocument();
  });

  it('signed in: the space, the member, the role, the device and the certificate', async () => {
    const status = signedInStatus({
      pendingEvents: 3,
      member: { ...signedInStatus().member!, role: 'admin' },
    });
    await show(status);
    expect(screen.getByTestId('team-mode')).toHaveTextContent('В команде');
    expect(screen.getAllByText('Acme').length).toBeGreaterThan(0);
    expect(screen.getByText('Alice Doe')).toBeInTheDocument();
    expect(screen.getByText('alice@acme.test')).toBeInTheDocument();
    expect(screen.getByText('Администратор')).toBeInTheDocument();
    expect(screen.getByText('alice-laptop')).toBeInTheDocument();
    expect(screen.getByText('Подтверждено')).toBeInTheDocument();
    expect(screen.getByText('SHA256:devicekey')).toBeInTheDocument();
    // Team times are Unix seconds.
    expect(
      screen.getByText(
        `Действует до ${formatTeamTime(status.certificate!.validBefore)}. Обновляется автоматически.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Последняя: .*Событий ждёт отправки.*: 3\./)).toBeInTheDocument();
  });

  it('«Обновить сейчас» renews the certificate, «Синхронизировать» syncs', async () => {
    const { user, called } = await show(signedInStatus());
    await user.click(screen.getByRole('button', { name: 'Обновить сейчас' }));
    await waitFor(() => expect(called('team_renew_certificate')).toHaveLength(1));
    expect(useTeam.getState().status?.certificate?.serial).toBe(8);

    await user.click(screen.getByRole('button', { name: 'Синхронизировать' }));
    await waitFor(() => expect(called('team_refresh')).toHaveLength(1));
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toBe('Синхронизация выполнена'),
    );
  });

  it('a failed sync is said in words, and the last error is shown', async () => {
    const { core, user } = await show(
      signedInStatus({
        online: false,
        lastError: { code: 'team.unreachable', message: 'connection refused' },
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Team Server недоступен. Проверьте адрес и подключение к сети.',
    );
    expect(screen.getByText(/Team Server сейчас недоступен\./)).toBeInTheDocument();
    core.team.failNext('team_refresh', 'team.rate_limited');
    await user.click(screen.getByRole('button', { name: 'Синхронизировать' }));
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toMatch(/Слишком много запросов/),
    );
  });

  it('the session ended: a clear prompt to sign in again, no certificate actions', async () => {
    const { user } = await show(signedInStatus({ state: 'needsSignIn' }));
    const prompt = screen.getByRole('alert');
    expect(prompt).toHaveTextContent('Сессия закончилась');
    expect(prompt).toHaveTextContent('Устройство подтверждать заново не придётся');
    expect(screen.queryByRole('button', { name: 'Обновить сейчас' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Войти снова' }));
    const dialog = await screen.findByRole('dialog', { name: 'Вход в команду' });
    expect(within(dialog).getByLabelText('Адрес Team Server')).toHaveValue(
      'https://team.acme.test',
    );
  });

  it('a device waiting for approval is named as such', async () => {
    const base = signedInStatus();
    await show({ ...base, device: { ...base.device!, status: 'pending' }, certificate: null });
    expect(screen.getByText('Ждёт подтверждения администратора')).toBeInTheDocument();
    expect(screen.getByText('Ещё не выдан.')).toBeInTheDocument();
  });

  it('«Выйти из команды» asks first, saying what is erased and what stays', async () => {
    const { user, called } = await show(signedInStatus({ openSessions: 2 }));
    rememberOsUser('web', 'root');
    await user.click(screen.getByRole('button', { name: 'Выйти из команды' }));
    const dialog = await screen.findByRole('dialog', { name: 'Выйти из команды «Acme»?' });
    for (const text of [
      'доступ к пространству (сессия и сертификат)',
      'ключ устройства',
      'сохранённый список серверов команды',
      'Открытые командные сессии будут закрыты: 2.',
      'личные серверы, группы и туннели',
      'настройки приложения',
    ])
      expect(within(dialog).getByText(text)).toBeInTheDocument();
    // Nothing happened yet.
    expect(called('team_logout')).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(called('team_logout')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Выйти из команды' }));
    const again = await screen.findByRole('dialog', { name: 'Выйти из команды «Acme»?' });
    await user.click(within(again).getByRole('button', { name: 'Выйти из команды' }));
    await waitFor(() => expect(called('team_logout')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('team-mode')).toHaveTextContent('Без аккаунта'));
    // The remembered OS users went with the team state.
    expect(defaultOsUser(teamServer({ id: 'web', osUsers: ['deploy', 'root'] }))).toBeNull();
  });

  it('a session bound to another key of this device: said as it is, sign in again', async () => {
    await show(
      signedInStatus({
        state: 'needsSignIn',
        certificate: null,
        lastError: { code: 'team.device_mismatch', message: 'device mismatch' },
      }),
    );
    const prompt = screen.getByRole('alert');
    expect(prompt).toHaveTextContent('Сессия закончилась');
    expect(prompt).toHaveTextContent('привязана к другому ключу этого устройства');
    expect(screen.getByRole('button', { name: 'Войти снова' })).toBeInTheDocument();
  });

  it('signed out by a plain 401 (a disabled device included): neutral words only', async () => {
    await show(
      signedInStatus({
        state: 'needsSignIn',
        certificate: null,
        lastError: { code: 'team.signed_out', message: 'unauthorized' },
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Устройство подтверждать заново не придётся',
    );
    expect(screen.queryByText(/отключено администратором/)).not.toBeInTheDocument();
  });

  it('a device known to be disabled: says so, and offers no certificate', async () => {
    const base = signedInStatus();
    await show({
      ...base,
      device: { ...base.device!, status: 'disabled' },
      certificate: null,
      lastError: { code: 'team.device_disabled', message: 'device disabled' },
    });
    expect(screen.getByTestId('team-device-disabled')).toHaveTextContent(
      'Это устройство отключено администратором',
    );
    expect(
      screen.getByText('Не выдаётся: устройство отключено администратором.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Обновить сейчас' })).not.toBeInTheDocument();
    // Said once, not again as «Последняя ошибка».
    expect(screen.queryByText('Последняя ошибка')).not.toBeInTheDocument();
  });

  it('«Управление командой» only for roles with the web admin', async () => {
    const { user, called } = await show(
      signedInStatus({
        member: { ...signedInStatus().member!, role: 'auditor' },
        capabilities: { openAdmin: true, approveAccess: false, requestAccess: true },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Управление командой' }));
    await waitFor(() => expect(called('team_open_admin')).toHaveLength(1));
    await waitFor(() =>
      expect(useToasts.getState().toasts.at(-1)?.text).toBe('Админка открыта в браузере'),
    );
  });

  it('a member without the web admin sees no such button', async () => {
    await show(signedInStatus());
    expect(screen.queryByRole('button', { name: 'Управление командой' })).not.toBeInTheDocument();
  });

  it('team mode unavailable here: the row says so', async () => {
    await show(personalStatus({ available: false, unavailableReason: 'no keychain' }));
    expect(screen.getByText('Командный режим недоступен на этом компьютере')).toBeInTheDocument();
  });
});
