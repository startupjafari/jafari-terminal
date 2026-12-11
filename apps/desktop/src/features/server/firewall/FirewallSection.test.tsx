import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeReview, FirewallOverview, FirewallRules } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { firewallApi } from './api';
import FirewallSection from './FirewallSection';

vi.mock('@tauri-apps/api/menu', () => import('../../../test/nativeMenu'));
vi.mock('./api', () => ({
  firewallApi: {
    overview: vi.fn(),
    rules: vi.fn(),
    review: vi.fn(),
    apply: vi.fn(),
    confirm: vi.fn(),
    rollback: vi.fn(),
    probeSsh: vi.fn(),
    exportLocal: vi.fn(),
  },
}));

const api = vi.mocked(firewallApi);

/**
 * The add-rule dialog opens slowly on a loaded CI runner: its waits get 5 s each and
 * the tests that go through it 20 s in all (vitest's default 5 s for the whole test
 * was shorter than its own waits — CI, 2026-12-09).
 */
const SLOW = { timeout: 5000 };
const DIALOG_TEST_MS = 20_000;

/**
 * «Добавить правило» is on the toolbar, disabled, before the rules arrive; a click
 * then does nothing and the dialog never opens. On a loaded runner `findByRole`
 * often returned it still disabled (CI, 2026-12-11: «Проверить» never showed up).
 * Clicks once the button is enabled.
 */
async function clickWhenEnabled(name: string) {
  const button = await waitFor(() => {
    const b = screen.getByRole('button', { name });
    expect(b).toBeEnabled();
    return b;
  }, SLOW);
  fireEvent.click(button);
}

/** The rules arrive a moment after the toolbar shows, as on a real (or busy) machine. */
const rulesLate = () =>
  api.rules.mockImplementation(() => new Promise((r) => setTimeout(() => r(ufw), 50)));

const overview: FirewallOverview = {
  backends: [
    { backend: 'ufw', version: '0.36.2', active: true },
    { backend: 'iptables', version: '1.8.10', active: true },
  ],
  managing: 'ufw',
  ssh: { clientIp: '192.0.2.7', serverIp: '192.0.2.1', serverPort: 22 },
  root: false,
  systemdWatchdog: true,
  pending: null,
};

const ufw: FirewallRules = {
  backend: 'ufw',
  enabled: true,
  policies: [{ name: 'incoming', direction: 'in', policy: 'deny' }],
  rules: [
    {
      id: '1',
      position: 1,
      direction: 'in',
      action: 'allow',
      actionDetail: null,
      protocol: 'tcp',
      ports: '22',
      source: null,
      destination: null,
      interface: null,
      family: 'ipv4',
      table: null,
      chain: null,
      zone: null,
      comment: 'ssh',
      raw: '[ 1] 22/tcp ALLOW IN Anywhere # ssh',
      editable: true,
      establishedOnly: false,
    },
  ],
  targets: [],
  defaultZone: null,
  logging: 'low',
  raw: 'Status: active',
  truncated: false,
  readAt: 0,
};

const review = (level: 'none' | 'block'): ChangeReview => ({
  risk: {
    level,
    reasons: level === 'block' ? ['blocksSsh'] : [],
    before: 'allowed',
    after: level === 'block' ? 'blocked' : 'allowed',
  },
  commands: ["ufw insert 1 deny proto tcp from any to any port '8080'"],
  rollback: [],
  ssh: overview.ssh,
});

function show() {
  render(
    <TooltipProvider>
      <FirewallSection sessionId="s1" tabId="t1" />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  api.overview.mockResolvedValue(overview);
  api.rules.mockResolvedValue(ufw);
  api.probeSsh.mockResolvedValue('reachable');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('FirewallSection', () => {
  it('shows the managing backend and its rules', async () => {
    show();
    const grid = await screen.findByRole('grid', { name: 'Межсетевой экран' });
    expect(await within(grid).findByText('ssh')).toBeInTheDocument();
    expect(api.rules).toHaveBeenCalledWith('s1', 'ufw', { mode: 'none' });
    expect(screen.getByText('incoming: deny')).toBeInTheDocument();
  });

  it('shows the rule details only while a rule is selected', async () => {
    show();
    const grid = await screen.findByRole('grid', { name: 'Межсетевой экран' });
    const cell = await within(grid).findByText('ssh');
    expect(screen.queryByRole('region', { name: 'Правило' })).toBeNull();
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.click(cell, { button: 0 });
    const details = await screen.findByRole('region', { name: 'Правило' });
    expect(within(details).getByText('[ 1] 22/tcp ALLOW IN Anywhere # ssh')).toBeInTheDocument();
    fireEvent.click(within(details).getByRole('button', { name: 'Закрыть' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Правило' })).toBeNull());
  });

  it('says so when no firewall tool is installed', async () => {
    api.overview.mockResolvedValue({ ...overview, backends: [], managing: null });
    show();
    expect(
      await screen.findByText('На сервере нет ufw, firewalld, nftables или iptables'),
    ).toBeInTheDocument();
  });

  it('asks for root when the rules cannot be read', async () => {
    api.rules.mockRejectedValue({ code: 'firewall.denied', message: 'denied' });
    show();
    expect(await screen.findByText('Чтение правил требует прав root')).toBeInTheDocument();
  });

  it(
    'refuses a change that would cut SSH',
    async () => {
      api.review.mockResolvedValue(review('block'));
      rulesLate();
      show();
      await clickWhenEnabled('Добавить правило');
      await clickWhenEnabled('Проверить');
      expect(
        await screen.findByText('Изменение отклонено: оно закроет SSH-доступ', undefined, SLOW),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Применить с откатом' })).toBeDisabled();
      expect(api.apply).not.toHaveBeenCalled();
    },
    DIALOG_TEST_MS,
  );

  it(
    'applies with a rollback window and confirms in time',
    async () => {
      api.review.mockResolvedValue(review('none'));
      // The server records the waiting change before it answers.
      api.apply.mockImplementation(async () => {
        api.overview.mockResolvedValue({
          ...overview,
          pending: { token: '0123456789abcdef', backend: 'ufw', deadline: 0, secondsLeft: 60 },
        });
        return applied;
      });
      const applied = {
        state: 'applied' as const,
        token: '0123456789abcdef',
        deadline: Date.now() + 60_000,
        watchdog: 'systemd',
        output: '',
        risk: null,
        commands: [],
      };
      api.confirm.mockImplementation(async () => {
        api.overview.mockResolvedValue(overview);
        return confirmed;
      });
      const confirmed = {
        state: 'confirmed' as const,
        token: '0123456789abcdef',
        deadline: null,
        watchdog: null,
        output: '',
        risk: null,
        commands: [],
      };
      rulesLate();
      show();
      await clickWhenEnabled('Добавить правило');
      await clickWhenEnabled('Проверить');
      await clickWhenEnabled('Применить с откатом');
      const banner = await screen.findByRole(
        'alert',
        { name: 'Изменение ждёт подтверждения' },
        SLOW,
      );
      expect(api.apply.mock.calls[0]?.[3]).toBe(60);
      await waitFor(() => expect(api.probeSsh).toHaveBeenCalledWith('s1'), { timeout: 3000 });
      expect(
        await within(banner).findByText(
          'Новое подключение к SSH-порту открывается',
          undefined,
          SLOW,
        ),
      ).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(within(banner).getByRole('button', { name: 'Подтвердить' }));
      });
      expect(api.confirm).toHaveBeenCalledWith('s1', '0123456789abcdef', { mode: 'none' });
      await waitFor(
        () =>
          expect(screen.queryByRole('alert', { name: 'Изменение ждёт подтверждения' })).toBeNull(),
        SLOW,
      );
    },
    DIALOG_TEST_MS,
  );

  it('keeps counting a change left waiting from before', async () => {
    api.overview.mockResolvedValue({
      ...overview,
      pending: { token: 'feedfacecafebeef', backend: 'ufw', deadline: 0, secondsLeft: 42 },
    });
    show();
    const banner = await screen.findByRole('alert', { name: 'Изменение ждёт подтверждения' });
    expect(within(banner).getByText(/42|41/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Добавить правило' })).toBeDisabled();
  });
});
