import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ActionPreview,
  DockerCleanupPlan,
  DockerContainer,
  DockerInfo,
  SessionInfo,
} from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { ConfirmOperationHost } from '../ConfirmOperation';
import { useSudoStore } from '../sudo';
import DockerSection from './DockerSection';

const SSH: SessionInfo = {
  id: 's1',
  kind: {
    type: 'ssh',
    profileId: 'p1',
    profileName: 'web',
    host: 'web1',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  title: 'web',
  state: 'connected',
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
};

const INFO: DockerInfo = {
  serverVersion: '27.3.1',
  clientVersion: '27.3.1',
  composeVersion: '2.29.7',
  os: 'Ubuntu 24.04.1 LTS',
  kernel: '6.8.0-45-generic',
  arch: 'x86_64',
  cpus: 4,
  memTotal: 8_000_000_000,
  storageDriver: 'overlay2',
  rootDir: '/var/lib/docker',
  containers: 2,
  running: 1,
  paused: 0,
  stopped: 1,
  images: 3,
  warnings: [],
};

const container = (over: Partial<DockerContainer>): DockerContainer => ({
  id: 'a'.repeat(64),
  name: 'web',
  image: 'nginx:1.27',
  imageId: 'sha256:1',
  command: 'nginx',
  createdAt: '2026-12-01 10:00:00 +0000 UTC',
  state: 'running',
  status: 'Up 2 hours (healthy)',
  health: 'healthy',
  startedAt: Date.now() - 7_200_000,
  restartPolicy: 'unless-stopped',
  ports: '0.0.0.0:8080->80/tcp',
  networks: ['shop_default'],
  mounts: [],
  composeProject: 'shop',
  composeService: 'web',
  ...over,
});

const CONTAINERS = [
  container({}),
  container({
    id: 'b'.repeat(64),
    name: 'migrate',
    state: 'exited',
    status: 'Exited (0) 3 hours ago',
    health: null,
    startedAt: null,
    ports: '',
    composeProject: null,
    composeService: null,
  }),
];

const refusal = (preview: string): { code: string; message: string; details: ActionPreview } => ({
  code: 'remote.confirmation_required',
  message: 'this action must be confirmed',
  details: {
    command: 'docker.stop',
    label: 'Docker: остановка контейнеров',
    danger: 'caution',
    preview,
    sudo: false,
    targets: [
      {
        sessionId: 's1',
        profileId: 'p1',
        profileName: 'web',
        address: 'deploy@web1:22',
        environment: 'staging',
      },
    ],
  },
});

let calls: { cmd: string; args: Record<string, unknown> }[] = [];
let denyDocker = false;

function mock(extra: (cmd: string, a: Record<string, unknown>) => unknown = () => undefined) {
  mockIPC((cmd, raw) => {
    const a = (raw ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: a });
    const sudo = (a.sudo as { mode: string } | undefined)?.mode ?? 'none';
    if (denyDocker && sudo === 'none' && cmd.startsWith('docker_'))
      throw {
        code: 'docker.permission_denied',
        message: 'permission denied while trying to connect to the Docker daemon socket',
      };
    const r = extra(cmd, a);
    if (r !== undefined) return r;
    switch (cmd) {
      case 'docker_info':
        return INFO;
      case 'docker_containers':
        return CONTAINERS;
      case 'docker_stats':
        return [
          {
            id: 'aaaaaaaaaaaa',
            name: 'web',
            cpuPercent: 12.5,
            memPercent: 4,
            memUsage: '41MiB / 1GiB',
            netIo: '1.2MB / 3.4MB',
            blockIo: '0B / 0B',
            pids: 5,
          },
        ];
      case 'docker_container_env':
        return [
          { key: 'PATH', value: '/usr/bin', secret: false },
          { key: 'DB_PASSWORD', value: 'hunter2', secret: true },
        ];
      default:
        throw `unexpected ${cmd}`;
    }
  });
}

function setup() {
  return render(
    <TooltipProvider>
      <DockerSection sessionId="s1" tabId="t1" />
      <ConfirmOperationHost />
    </TooltipProvider>,
  );
}

describe('DockerSection', () => {
  beforeEach(() => {
    calls = [];
    denyDocker = false;
    localStorage.clear();
    useSudoStore.setState({ bySession: {} });
    useSessions.setState({ sessions: { s1: SSH } });
  });
  afterEach(() => clearMocks());

  it('lists containers with their load, health and Compose project', async () => {
    mock();
    setup();
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    expect(await within(grid).findByText('web')).toBeInTheDocument();
    expect(within(grid).getByText('migrate')).toBeInTheDocument();
    expect(await within(grid).findByText('13%')).toBeInTheDocument();
    expect(within(grid).getByText('healthy')).toBeInTheDocument();
    expect(within(grid).getByText('shop / web')).toBeInTheDocument();
    // A container without a load sample reads «—», never «0%».
    expect(within(grid).queryByText('0%')).toBeNull();
    expect(screen.getByText(/Docker 27\.3\.1 · запущено 1 из 2/)).toBeInTheDocument();
    // The privilege mode is said plainly, never as «safe».
    const badge = screen.getByLabelText(/Режим прав Docker: без sudo/);
    expect(badge.getAttribute('aria-label')).toMatch(/равносилен правам root/);
    // Stats are sampled for the running container only while the list is shown.
    expect(calls.some((c) => c.cmd === 'docker_stats')).toBe(true);
  });

  it('shows the details card only while one container is selected, with no toggle', async () => {
    mock();
    setup();
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    const web = await within(grid).findByText('web');
    // Nothing selected: no details card, no «select something» placeholder, no toggle.
    expect(screen.queryByRole('region', { name: 'web' })).toBeNull();
    expect(screen.queryByText(/Выберите контейнер/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Панель сведений/ })).toBeNull();
    fireEvent.mouseDown(web, { button: 0 });
    fireEvent.click(web, { button: 0 });
    const details = await screen.findByRole('region', { name: 'web' });
    expect(within(details).getByText('nginx')).toBeInTheDocument();
    // The selection is cleared (Ctrl+click toggles the row off): the card goes.
    fireEvent.mouseDown(web, { button: 0, ctrlKey: true });
    fireEvent.click(web, { button: 0, ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'web' })).toBeNull());
    // Stop is a destructive action: danger tone, after the others.
    const stop = screen.getByRole('button', { name: 'Остановить' });
    const start = screen.getByRole('button', { name: 'Запустить' });
    expect(start.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('runs an action through the confirmation with the exact command', async () => {
    let stopCalls = 0;
    mock((cmd, a) => {
      if (cmd !== 'docker_container_action') return undefined;
      stopCalls += 1;
      expect(a.action).toEqual({ type: 'stop' });
      // By name: the confirmation names the container.
      expect(a.ids).toEqual(['web']);
      if (!a.confirmed) throw refusal('docker stop web');
      return { ok: true, exitCode: 0, output: 'aaaa', truncated: false };
    });
    setup();
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    fireEvent.click(await within(grid).findByText('web'));
    fireEvent.click(screen.getByRole('button', { name: 'Остановить' }));
    expect(await screen.findByText('docker stop web')).toBeInTheDocument();
    // The consequence is spelled out next to the server and the command.
    expect(screen.getByText(/Контейнеры web получат SIGTERM/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Выполнить' }));
    await waitFor(() => expect(stopCalls).toBe(2));
    // The list is read again after the action.
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'docker_containers').length).toBeGreaterThan(1),
    );
  });

  it('explains a permission problem and retries with sudo', async () => {
    denyDocker = true;
    mock();
    setup();
    expect(await screen.findAllByText(/пользователь не в группе docker/)).not.toHaveLength(0);
    // Choose «sudo без пароля»: every list is read again with it.
    useSudoStore.getState().set('s1', { mode: 'nonInteractive' });
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    expect(await within(grid).findByText('web')).toBeInTheDocument();
    const last = calls.filter((c) => c.cmd === 'docker_containers').pop()!;
    expect(last.args.sudo).toEqual({ mode: 'nonInteractive' });
  });

  it('says which Docker problem it is: the daemon down is not «could not load»', async () => {
    mock((cmd) => {
      if (cmd === 'docker_info' || cmd === 'docker_containers')
        throw { code: 'docker.daemon_down', message: 'Cannot connect to the Docker daemon' };
      return undefined;
    });
    setup();
    expect(await screen.findByText('Демон Docker не запущен')).toBeInTheDocument();
    expect(screen.getByText(/systemctl start docker/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });

  it('tells «nothing matches» from «no containers» and resets the filter', async () => {
    mock();
    setup();
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    expect(await within(grid).findByText('web')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: /Фильтр/ }), {
      target: { value: 'no-such-container' },
    });
    expect(await screen.findByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(await within(grid).findByText('web')).toBeInTheDocument();
  });

  it('hides secret environment values until shown', async () => {
    mock();
    setup();
    const grid = await screen.findByRole('grid', { name: 'Контейнеры' });
    fireEvent.click(await within(grid).findByText('web'));
    fireEvent.click(screen.getByRole('button', { name: 'Переменные окружения' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('DB_PASSWORD')).toBeInTheDocument();
    expect(within(dialog).queryByText('hunter2')).toBeNull();
    expect(within(dialog).getByText('/usr/bin')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Показать значение' }));
    expect(within(dialog).getByText('hunter2')).toBeInTheDocument();
  });

  it('compose: the project list, the project and its graph each on a card', async () => {
    mock((cmd) => {
      if (cmd === 'docker_compose_projects')
        return [{ name: 'shop', status: 'running(1)', configFiles: ['/srv/shop/compose.yml'] }];
      if (cmd === 'docker_compose_services')
        return [
          {
            service: 'web',
            container: 'shop-web-1',
            id: 'a'.repeat(12),
            image: 'nginx:1.27',
            state: 'running',
            status: 'Up 2 hours',
            health: null,
            ports: '',
          },
        ];
      return undefined;
    });
    setup();
    const tabs = screen.getAllByRole('group').find((g) => within(g).queryByText('Очистка'))!;
    fireEvent.click(within(tabs).getByRole('button', { name: /^Compose/ }));
    const projects = await screen.findByRole('navigation', { name: 'Проекты' });
    expect(within(projects).getByText('shop')).toBeInTheDocument();
    const project = await screen.findByRole('region', { name: 'shop' });
    expect(await within(project).findByText('shop-web-1')).toBeInTheDocument();
    // «Up» is the one main action; stop and down come after it, as dangerous ones.
    const up = within(project).getByRole('button', { name: 'Up' });
    const down = within(project).getByRole('button', { name: 'Down' });
    expect(up.compareDocumentPosition(down) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No graph yet: a compact card with the hint, not half a page of void.
    const graph = screen.getByRole('region', { name: 'Зависимости сервисов' });
    expect(within(graph).getByText(/Проверьте конфигурацию/)).toBeInTheDocument();
  });

  it('cleanup lists what would go before pruning', async () => {
    const plan: DockerCleanupPlan = {
      stoppedContainers: [{ id: 'b', name: 'migrate', size: '0B', note: 'Exited (0)' }],
      danglingImages: [{ id: 'sha256:d', name: '<none>:<none>', size: '120MB', note: null }],
      unusedImages: [],
      unusedNetworks: [],
      unusedVolumes: [{ id: 'old', name: 'old_data', size: null, note: null }],
      disk: [
        {
          kind: 'Images',
          total: '3',
          active: '1',
          size: '1.2GB',
          reclaimable: '640MB (53%)',
          reclaimableBytes: 640_000_000,
        },
      ],
    };
    mock((cmd, a) => {
      if (cmd === 'docker_cleanup_plan') return plan;
      if (cmd === 'docker_prune') {
        expect(a.target).toEqual({ type: 'images', all: false });
        return { ok: true, exitCode: 0, output: 'Total reclaimed space: 120MB', truncated: false };
      }
      return undefined;
    });
    setup();
    fireEvent.click(screen.getByRole('button', { name: /Очистка/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Проанализировать' }));
    const images = await screen.findByRole('region', { name: 'Образы без тегов (dangling)' });
    expect(within(images).getByText('<none>:<none>')).toBeInTheDocument();
    expect(images.dataset.risk).toBe('low');
    // Docker's estimate is shown as an estimate, on the group it belongs to.
    const all = screen.getByRole('region', { name: 'Все неиспользуемые образы' });
    expect(within(all).getByText(/≈ 640MB \(53%\) \(оценка Docker\)/)).toBeInTheDocument();
    expect(all.dataset.risk).toBe('medium');
    expect(screen.getByRole('region', { name: 'Неиспользуемые тома' }).dataset.risk).toBe('high');
    const networks = screen.getByRole('region', { name: 'Неиспользуемые сети' });
    expect(within(networks).getByRole('button', { name: 'Очистить' })).toBeDisabled();
    const before = calls.filter((c) => c.cmd === 'docker_cleanup_plan').length;
    fireEvent.click(within(images).getByRole('button', { name: 'Очистить' }));
    await waitFor(() => expect(calls.some((c) => c.cmd === 'docker_prune')).toBe(true));
    // The plan was read again right before the prune.
    const prune = calls.findIndex((c) => c.cmd === 'docker_prune');
    expect(calls.slice(0, prune).filter((c) => c.cmd === 'docker_cleanup_plan').length).toBe(
      before + 1,
    );
  });

  it('cleanup refuses to prune when the list changed since the analysis', async () => {
    const base: DockerCleanupPlan = {
      stoppedContainers: [{ id: 'b', name: 'migrate', size: '0B', note: 'Exited (0)' }],
      danglingImages: [],
      unusedImages: [],
      unusedNetworks: [],
      unusedVolumes: [],
      disk: [],
    };
    let reads = 0;
    mock((cmd) => {
      if (cmd === 'docker_cleanup_plan') {
        reads += 1;
        // Another container stopped after the analysis.
        return reads === 1
          ? base
          : {
              ...base,
              stoppedContainers: [
                ...base.stoppedContainers,
                { id: 'c', name: 'worker', size: '0B', note: 'Exited (1)' },
              ],
            };
      }
      if (cmd === 'docker_prune') throw new Error('must not prune');
      return undefined;
    });
    setup();
    fireEvent.click(screen.getByRole('button', { name: /Очистка/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Проанализировать' }));
    const group = await screen.findByRole('region', { name: 'Остановленные контейнеры' });
    expect(within(group).queryByText('worker')).toBeNull();
    fireEvent.click(within(group).getByRole('button', { name: 'Очистить' }));
    // The new list is shown and nothing was pruned.
    expect(await within(group).findByText('worker')).toBeInTheDocument();
    expect(calls.some((c) => c.cmd === 'docker_prune')).toBe(false);
  });
});
