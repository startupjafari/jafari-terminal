import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TunnelProfile, TunnelStatus } from '@jafari-terminal/shared-types';

import { setConfirmHandlerForTesting } from '../../app/confirm';
import { useProfiles } from '../../stores/profiles';
import { useTunnels } from '../../stores/tunnels';
import { useUi } from '../../stores/ui';
import { installFakeCore } from '../../test/fakeCore';
import { chooseMenuItem, menuLabels, resetMenus } from '../../test/nativeMenu';
import { tunnel as makeTunnel } from '../sidebar/fixtures';
import { ConnectionEditors, useEditors } from './editors';
import { TunnelsView, describeTunnel, describeTunnelError } from './TunnelsView';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

const tunnel = (kind: TunnelProfile['kind']) => makeTunnel({ id: 't1', name: 'pg', kind });

const running = (stats: Partial<TunnelStatus['stats']> = {}): TunnelStatus => ({
  id: 't1',
  state: 'running',
  listening: '127.0.0.1:15432',
  runningSince: null,
  reconnects: 0,
  error: null,
  revision: 3,
  stats: { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0, ...stats },
});

function renderView() {
  render(
    <>
      <TunnelsView />
      <ConnectionEditors />
    </>,
  );
}

const rowOf = async (name: string) =>
  (
    await within(await screen.findByRole('grid', { name: 'Туннели' })).findByText(name)
  ).closest<HTMLElement>('[role="row"]')!;

describe('tunnels view', () => {
  beforeEach(() => {
    localStorage.clear();
    useTunnels.setState({ tunnels: [], statuses: {} });
    useProfiles.setState({ profiles: [{ id: 'p1', name: 'bastion' } as never] });
    useUi.setState({ selectedTunnel: null });
    useEditors.setState({ tunnel: null });
    resetMenus();
  });
  afterEach(() => setConfirmHandlerForTesting(null));

  it('describes each kind in plain words', () => {
    expect(describeTunnel(tunnel('local'))).toBe('127.0.0.1:15432 → db:5432 (через сервер)');
    expect(describeTunnel(tunnel('remote'))).toContain('на этом компьютере');
    expect(describeTunnel(tunnel('dynamic'))).toBe('SOCKS5 на 127.0.0.1:15432');
  });

  it('starts the selected tunnel; shows state, listening address and counters', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    renderView();
    const row = await rowOf('pg');
    expect(row).toHaveTextContent('bastion');
    expect(row).toHaveTextContent('остановлен');
    fireEvent.mouseDown(row);
    fireEvent.click(row);
    expect(useUi.getState().selectedTunnel).toBe('t1');
    const details = screen.getByRole('region', { name: 'Туннель «pg»' });
    await userEvent.setup().click(within(details).getByRole('button', { name: 'Запустить' }));
    expect(core.calls.find((c) => c.cmd === 'tunnel_start')?.args).toEqual({
      id: 't1',
      credentials: null,
    });
    act(() =>
      useTunnels
        .getState()
        .applyStatus(running({ active: 1, total: 4, bytesOut: 2048, bytesIn: 4096 })),
    );
    await waitFor(() => expect(within(details).getByRole('status')).toHaveTextContent('работает'));
    expect(details).toHaveTextContent('4 всего');
    expect(row).toHaveTextContent('127.0.0.1:15432');
    expect(within(details).getByRole('button', { name: 'Остановить' })).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: 'Изменить…' })).toBeDisabled();
  });

  it('shows the details only while a tunnel is selected (no toggle, no placeholder)', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    renderView();
    const row = await rowOf('pg');
    expect(screen.queryByRole('region', { name: 'Туннель «pg»' })).toBeNull();
    fireEvent.mouseDown(row);
    fireEvent.click(row);
    expect(screen.getByRole('region', { name: 'Туннель «pg»' })).toBeInTheDocument();
    // Ctrl+click clears the selection: the details go with it.
    fireEvent.mouseDown(row, { ctrlKey: true });
    fireEvent.click(row, { ctrlKey: true });
    expect(screen.queryByRole('region', { name: 'Туннель «pg»' })).toBeNull();
    // The list itself stayed mounted (the same row element).
    expect(row.isConnected).toBe(true);
  });

  it('selects the tunnel picked in the sidebar; Enter starts it', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    useUi.setState({ selectedTunnel: 't1' });
    renderView();
    const row = await rowOf('pg');
    expect(row).toHaveAttribute('aria-selected', 'true');
    const grid = screen.getByRole('grid', { name: 'Туннели' });
    act(() => grid.focus());
    fireEvent.keyDown(grid, { key: 'Enter' });
    await waitFor(() => expect(core.calls.some((c) => c.cmd === 'tunnel_start')).toBe(true));
  });

  it('warns when the listener is not on loopback', async () => {
    installFakeCore();
    renderView();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Туннель' }));
    const dialog = screen.getByRole('dialog', { name: 'Новый туннель' });
    const host = within(dialog).getByLabelText('Слушать (этот компьютер)');
    await user.clear(host);
    await user.type(host, '0.0.0.0');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('не loopback');
  });

  it('checks ports before saving and warns about low ones', async () => {
    const core = installFakeCore();
    renderView();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Туннель' }));
    const dialog = screen.getByRole('dialog', { name: 'Новый туннель' });
    await user.type(within(dialog).getByLabelText('Название'), 'pg');
    const port = within(dialog).getByLabelText('Порт');
    await user.clear(port);
    await user.type(port, '70000');
    await user.click(within(dialog).getByRole('button', { name: 'Создать' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('от 1 до 65535');
    expect(core.calls.some((c) => c.cmd === 'tunnel_create')).toBe(false);
    await user.clear(port);
    await user.type(port, '80');
    expect(dialog).toHaveTextContent('требует прав администратора');
  });

  it('a bind refused on a low port says how to get out of it', () => {
    const t = { ...tunnel('local'), bindPort: 80 };
    const text = describeTunnelError(t, {
      code: 'tunnel.bind_failed',
      message: 'cannot listen on 127.0.0.1:80: Permission denied (os error 13)',
    });
    expect(text).toContain('Не удалось открыть порт');
    expect(text).toContain('выберите порт от 1024');
  });

  it('asks for the key passphrase when a tunnel needs it', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    renderView();
    await rowOf('pg');
    act(() =>
      useTunnels.getState().applyStatus({
        ...running(),
        state: 'error',
        listening: null,
        revision: 5,
        error: {
          code: 'ssh.passphrase_required',
          message: 'passphrase required',
          details: { username: 'u', host: 'bastion', viaJump: false },
        },
      }),
    );
    const prompt = await screen.findByRole('dialog', { name: 'Парольная фраза ключа' });
    const user = userEvent.setup();
    await user.type(within(prompt).getByLabelText('Парольная фраза'), 'k3y');
    await user.click(within(prompt).getByRole('button', { name: 'Подключиться' }));
    await waitFor(() =>
      expect(core.calls.find((c) => c.cmd === 'tunnel_start')?.args).toEqual({
        id: 't1',
        credentials: { passphrase: 'k3y' },
      }),
    );
  });

  it('has a row menu that follows the state; delete asks first', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    renderView();
    const row = await rowOf('pg');
    fireEvent.contextMenu(row);
    await waitFor(() =>
      expect(menuLabels()).toEqual(['Запустить', '---', 'Изменить…', '---', 'Удалить']),
    );
    chooseMenuItem('Запустить');
    await waitFor(() => expect(core.calls.some((c) => c.cmd === 'tunnel_start')).toBe(true));

    act(() => useTunnels.getState().applyStatus(running()));
    resetMenus();
    fireEvent.contextMenu(row);
    // Editing a running tunnel is not offered (its button is disabled too).
    await waitFor(() => expect(menuLabels()).toEqual(['Остановить', '---', 'Удалить']));

    const asked: string[] = [];
    setConfirmHandlerForTesting((req) => {
      asked.push(req.title);
      return true;
    });
    chooseMenuItem('Удалить');
    await waitFor(() =>
      expect(core.calls.find((c) => c.cmd === 'tunnel_delete')?.args).toEqual({ id: 't1' }),
    );
    expect(asked).toEqual(['Удалить туннель «pg»?']);
  });
  // ── st4b: route, uptime, reconnects, port clash ──
  it('draws the route and counts uptime and reconnects', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    useUi.setState({ selectedTunnel: 't1' });
    renderView();
    const details = await screen.findByRole('region', { name: 'Туннель «pg»' });
    const route = within(details).getByRole('list', { name: 'Маршрут туннеля' });
    expect(within(route).getAllByRole('listitem')).toHaveLength(3);
    expect(route).toHaveTextContent('Этот компьютер');
    act(() =>
      useTunnels
        .getState()
        .applyStatus({ ...running(), runningSince: Date.now() - 185_000, reconnects: 2 }),
    );
    await waitFor(() => expect(details).toHaveTextContent(/работает 3 мин [56] с/));
    expect(details).toHaveTextContent('переподключений: 2');
  });

  it('warns about another saved tunnel on the same port', async () => {
    const core = installFakeCore();
    core.setTunnels([tunnel('local')]);
    renderView();
    await rowOf('pg');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Туннель' }));
    const dialog = screen.getByRole('dialog', { name: 'Новый туннель' });
    const port = within(dialog).getByLabelText('Порт');
    await user.clear(port);
    await user.type(port, '15432');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('туннель «pg»');
  });
  // ── end st4b ──
});
