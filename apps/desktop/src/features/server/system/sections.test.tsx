import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ProcessRow,
  ServiceList,
  ServiceUnit,
  SystemActionOutcome,
} from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { fakeCapabilities } from '../../../test/fakeCore';
import { useCapabilities } from '../capabilities';
import { ConfirmOperationHost } from '../ConfirmOperation';
import { useFiles } from '../../../stores/files';
import { ArchiveMenu } from './ArchiveMenu';
import ProcessesSection from './ProcessesSection';
import ServicesSection from './ServicesSection';
import StorageSection from './StorageSection';
import { useSudoStore } from '../sudo';

const unit = (over: Partial<ServiceUnit>): ServiceUnit => ({
  name: 'nginx.service',
  description: 'nginx web server',
  loadState: 'loaded',
  activeState: 'inactive',
  subState: 'dead',
  unitFileState: 'enabled',
  mainPid: null,
  activeForSecs: null,
  memoryBytes: null,
  cpuNsec: null,
  restarts: 0,
  fragmentPath: '/usr/lib/systemd/system/nginx.service',
  result: 'success',
  accessCritical: false,
  ...over,
});

const LIST: ServiceList = {
  manager: 'systemd',
  support: {
    enable: true,
    reload: true,
    daemonReload: true,
    resetFailed: true,
    resources: true,
    dependencies: true,
  },
  version: 'systemd 255',
  units: [
    unit({}),
    unit({
      name: 'php-fpm.service',
      activeState: 'failed',
      subState: 'failed',
      result: 'exit-code',
    }),
    unit({ name: 'cron.service', activeState: 'active', subState: 'running', mainPid: 700 }),
  ],
  uptimeSecs: 1000,
  at: 1,
};

const outcome = (over: Partial<SystemActionOutcome> = {}): SystemActionOutcome => ({
  ok: true,
  exitCode: 0,
  message: '',
  needsRoot: false,
  durationMs: 5,
  ...over,
});

const preview = (command: string, line: string) => ({
  code: 'remote.confirmation_required',
  message: 'this action must be confirmed',
  details: {
    command,
    label: command,
    danger: 'caution',
    preview: line,
    sudo: false,
    targets: [
      {
        sessionId: 's1',
        profileId: 'p1',
        profileName: 'web-01',
        address: 'deploy@web1:22',
        environment: 'staging',
      },
    ],
  },
});

function setup() {
  useSessions.setState({ sessions: { s1: { id: 's1', state: 'connected' } as never } });
  useCapabilities.setState({
    bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'password' }) } },
  });
}

function view(node: React.ReactNode) {
  return render(
    <TooltipProvider>
      {node}
      <ConfirmOperationHost />
    </TooltipProvider>,
  );
}

beforeEach(setup);
afterEach(() => {
  clearMocks();
  useSudoStore.setState({ bySession: {} });
});

describe('ServicesSection', () => {
  it('lists services, puts failures apart, and starts one with a sudo retry', async () => {
    const calls: { cmd: string; args: Record<string, unknown> }[] = [];
    mockIPC((cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: a });
      if (cmd === 'services_list') return LIST;
      if (cmd === 'service_detail')
        return {
          unit: LIST.units[0],
          serviceType: 'forking',
          restartPolicy: 'no',
          user: null,
          tasks: null,
          statusText: null,
          execMainStatus: 0,
          dropInPaths: [],
          canReload: true,
          deps: {
            requires: ['system.slice'],
            wants: [],
            bindsTo: [],
            partOf: [],
            after: ['network.target'],
            before: [],
            requiredBy: [],
            wantedBy: ['multi-user.target'],
            conflicts: [],
            triggeredBy: [],
          },
          unitFile: '[Service]\nExecStart=/usr/sbin/nginx',
          unitFileTruncated: false,
          statusOutput: null,
          journal: ['Dec 08 nginx[1]: started'],
        };
      if (cmd === 'service_action') {
        const sudo = a.sudo as { mode: string };
        if (sudo.mode === 'none')
          return outcome({ ok: false, exitCode: 4, needsRoot: true, message: 'Access denied' });
        return outcome();
      }
      throw new Error(`unexpected ${cmd}`);
    });
    view(<ServicesSection sessionId="s1" tabId="t1" />);

    expect(await screen.findByText('nginx.service')).toBeInTheDocument();
    // Failures are shown apart.
    const banner = screen.getByText(/Службы с ошибками и проблемами запуска: 1/);
    expect(banner).toBeInTheDocument();
    fireEvent.click(banner);
    await waitFor(() => expect(screen.queryByText('cron.service')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /^Все/ }));

    // Nothing selected: no details panel (and no «pick a service» placeholder).
    expect(screen.queryByRole('region', { name: 'nginx.service' })).toBeNull();
    expect(screen.queryByText('Служба не выбрана')).toBeNull();

    // Details: the unit's dependencies and its start button (the panel's main action).
    fireEvent.click(await screen.findByText('nginx.service'));
    const details = await screen.findByRole('region', { name: 'nginx.service' });
    const start = await within(details).findByRole('button', { name: 'Запустить' });
    // A stopped unit: «Запустить» is the one primary action; no «Остановить» to offer.
    expect(within(details).queryByRole('button', { name: 'Остановить' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Зависимости' }));
    expect(await screen.findByText('network.target')).toBeInTheDocument();

    // Refused for rights: asks for the sudo password and runs again with it.
    fireEvent.click(start);
    const pw = await screen.findByLabelText(/Пароль sudo/);
    fireEvent.change(pw, { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Повторить с sudo' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'service_action').map((c) => c.args.sudo)).toEqual([
        { mode: 'none' },
        { mode: 'password', password: 'secret' },
      ]),
    );
    const act = calls.find((c) => c.cmd === 'service_action')!.args;
    expect(act).toMatchObject({ unit: 'nginx.service', action: 'start', confirmed: false });
  });

  it('says why the list failed', async () => {
    mockIPC(() => {
      throw { code: 'services.no_manager', message: 'none' };
    });
    view(<ServicesSection sessionId="s1" tabId="t1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('менеджера служб');
  });
});

const proc = (over: Partial<ProcessRow>): ProcessRow => ({
  pid: 1,
  ppid: 0,
  name: 'systemd',
  user: 'root',
  state: 'S',
  threads: 1,
  nice: 0,
  priority: 20,
  cpuTicks: 10,
  rssBytes: 4096,
  vszBytes: 8192,
  startedAt: 1_700_000_000_000,
  command: '/sbin/init',
  kernel: false,
  ...over,
});

describe('ProcessesSection', () => {
  it('shows the table and kills a process only after the confirmation', async () => {
    const signals: Record<string, unknown>[] = [];
    mockIPC((cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === 'processes_list')
        return {
          at: 1,
          hz: 100,
          uptimeSecs: 10,
          memTotal: 1 << 30,
          cpus: 2,
          procFs: true,
          processes: [
            proc({}),
            proc({ pid: 812, ppid: 1, name: 'nginx', user: 'www-data', command: 'nginx: worker' }),
          ],
        };
      if (cmd === 'process_detail')
        return {
          pid: 812,
          gone: false,
          denied: true,
          name: 'nginx',
          state: 'S',
          uid: 33,
          threads: 1,
          rssKb: 4,
          swapKb: 0,
          cwd: null,
          exe: null,
          cgroup: '/system.slice/nginx.service',
          unit: 'nginx.service',
          files: [],
          fdCount: null,
          connections: [],
        };
      if (cmd === 'process_signal') {
        signals.push(a);
        if (!a.confirmed) throw preview('processes.kill', 'kill -s KILL 812 2>&1');
        return outcome();
      }
      throw new Error(`unexpected ${cmd}`);
    });
    view(<ProcessesSection sessionId="s1" tabId="t1" />);
    const grid = await screen.findByRole('grid', { name: 'Процессы' });
    expect(screen.queryByRole('region', { name: 'Сведения о процессе' })).toBeNull();
    fireEvent.click(await within(grid).findByText('nginx'));
    expect(await screen.findByRole('region', { name: 'Сведения о процессе' })).toBeInTheDocument();
    // Another user's process: the reason is shown with a way to sudo.
    expect(await screen.findByText(/процесс другого пользователя/)).toBeInTheDocument();
    expect(screen.getByText(/принадлежит службе nginx.service/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Убить' }));
    expect(await screen.findByText('kill -s KILL 812 2>&1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Выполнить' }));
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]).toMatchObject({ pids: [812], signal: 'kill', confirmed: false });
    expect(signals[1]).toMatchObject({ confirmed: true });
  });
});

describe('StorageSection', () => {
  it('shows file systems and analyzes a folder on demand', async () => {
    const usage: Record<string, unknown>[] = [];
    mockIPC((cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === 'storage_overview')
        return {
          at: 1,
          uptimeSecs: 10,
          blockSource: 'lsblk',
          devices: [
            {
              name: 'sda',
              parent: null,
              kind: 'disk',
              size: 100 * 2 ** 30,
              fstype: null,
              mountpoint: null,
              label: null,
              uuid: null,
              model: 'QEMU HARDDISK',
              rotational: true,
              readOnly: false,
              transport: 'sata',
            },
          ],
          filesystems: [
            {
              source: '/dev/sda1',
              mount: '/',
              fstype: 'ext4',
              readOnly: false,
              size: 100 * 2 ** 30,
              used: 92 * 2 ** 30,
              avail: 8 * 2 ** 30,
              pct: 92,
              inodes: 1000,
              inodesUsed: 100,
              inodesFree: 900,
              inodesPct: 10,
              pseudo: false,
            },
          ],
          io: [],
        };
      if (cmd === 'storage_usage') {
        usage.push(a);
        return {
          path: a.path,
          totalBytes: 3000,
          entries: [
            { name: 'log', path: '/var/log', bytes: 2000, dir: true },
            { name: 'big.iso', path: '/var/big.iso', bytes: 1000, dir: false },
          ],
          entriesTotal: 2,
          denied: 3,
          truncated: false,
          at: 1,
          durationMs: 12,
        };
      }
      if (cmd === 'operations_list') return [];
      throw new Error(`unexpected ${cmd}`);
    });
    view(<StorageSection sessionId="s1" tabId="t1" />);
    expect(await screen.findByText('/dev/sda1')).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: '/: 92%' })).toBeInTheDocument();
    expect(screen.getByText('QEMU HARDDISK')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Анализ папки' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Папка на сервере' }), {
      target: { value: '/var/' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Анализировать' }));
    expect(await screen.findAllByText('big.iso')).not.toHaveLength(0);
    expect(screen.getByText(/Нет доступа к 3 папкам/)).toBeInTheDocument();
    expect(usage[0]).toMatchObject({ path: '/var', sudo: { mode: 'none' } });
    // A folder opens deeper.
    fireEvent.click(screen.getByRole('button', { name: 'log' }));
    await waitFor(() => expect(usage[1]).toMatchObject({ path: '/var/log' }));
  });
});

describe('ArchiveMenu', () => {
  it('refuses to extract an archive that writes outside the folder', async () => {
    const entry = (name: string, kind: 'file' | 'dir') => ({
      name,
      path: `/srv/${name}`,
      kind,
      size: 10,
      modified: null,
      permissions: null,
      linkTarget: null,
      owner: null,
      group: null,
    });
    useFiles.setState({
      views: {
        'srv:s1': {
          sessionId: 's1',
          browser: { id: 'b1' },
          opening: false,
          disconnected: false,
          error: null,
          local: { path: '', entries: [], selected: [], cursor: null, loading: false, error: null },
          remote: {
            path: '/srv',
            entries: [entry('evil.tar.gz', 'file'), entry('www', 'dir')],
            selected: ['/srv/evil.tar.gz'],
            cursor: '/srv/evil.tar.gz',
            loading: false,
            error: null,
          },
        },
      } as never,
    });
    useCapabilities.setState({
      bySession: {
        s1: { status: 'ready', caps: fakeCapabilities({ tools: ['tar', 'gzip'] }) },
      },
    });
    mockIPC((cmd) => {
      if (cmd === 'archive_list')
        return {
          path: '/srv/evil.tar.gz',
          archiveType: 'tarGz',
          entries: [],
          entriesTotal: 1,
          totalBytes: 5,
          unsafePaths: ['../../etc/cron.d/x'],
          error: null,
        };
      throw new Error(`unexpected ${cmd}`);
    });
    view(<ArchiveMenu sessionId="s1" viewId="srv:s1" />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Архивы' }), { button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Распаковать/ }));
    expect(await screen.findByText(/пишет файлы за пределы папки/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Куда распаковать' })).toHaveValue('/srv/evil');
    expect(screen.getByRole('button', { name: 'Распаковать' })).toBeDisabled();
  });
});
