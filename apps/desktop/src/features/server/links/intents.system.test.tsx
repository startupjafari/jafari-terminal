import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessRow, ServiceUnit } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { fakeCapabilities } from '../../../test/fakeCore';
import { useCapabilities } from '../capabilities';
import { ConfirmOperationHost } from '../ConfirmOperation';
import { forgetTabIntents, openServerSection, pendingIntent } from '../navigate';
import ProcessesSection from '../system/ProcessesSection';
import ServicesSection from '../system/ServicesSection';
import StorageSection from '../system/StorageSection';
import { useSudoPref } from '../system/runner';

// Intent consumption of the 3b sections (ТЗ §32, ADR-0030): a link opens the
// section with a row selected, then the intent is gone.

const unit = (over: Partial<ServiceUnit>): ServiceUnit => ({
  name: 'nginx.service',
  description: 'nginx',
  loadState: 'loaded',
  activeState: 'active',
  subState: 'running',
  unitFileState: 'enabled',
  mainPid: 812,
  activeForSecs: 100,
  memoryBytes: null,
  cpuNsec: null,
  restarts: 0,
  fragmentPath: '/usr/lib/systemd/system/nginx.service',
  result: 'success',
  accessCritical: false,
  ...over,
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

const DETAIL = {
  serviceType: 'forking',
  restartPolicy: 'no',
  user: null,
  tasks: null,
  statusText: null,
  execMainStatus: 0,
  dropInPaths: [],
  canReload: true,
  deps: {
    requires: [],
    wants: [],
    bindsTo: [],
    partOf: [],
    after: [],
    before: [],
    requiredBy: [],
    wantedBy: [],
    conflicts: [],
    triggeredBy: ['certbot.timer'],
  },
  unitFile: '[Service]',
  unitFileTruncated: false,
  statusOutput: null,
  journal: [],
};

const view = (node: React.ReactNode) =>
  render(
    <TooltipProvider>
      {node}
      <ConfirmOperationHost />
    </TooltipProvider>,
  );

beforeEach(() => {
  useSessions.setState({ sessions: { s1: { id: 's1', state: 'connected' } as never } });
  useCapabilities.setState({
    bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'password' }) } },
  });
});
afterEach(() => {
  clearMocks();
  forgetTabIntents('t1');
  useSudoPref.setState({ bySession: {} });
});

describe('ServicesSection intents', () => {
  it('selects the unit a link names (short name too) and links on from it', async () => {
    mockIPC((cmd) => {
      if (cmd === 'services_list')
        return {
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
          units: [unit({ name: 'cron.service', mainPid: 700 }), unit({})],
          uptimeSecs: 1,
          at: 1,
        };
      if (cmd === 'service_detail') return { ...DETAIL, unit: unit({}) };
      throw new Error(`unexpected ${cmd}`);
    });
    openServerSection('t1', { section: 'services', unit: 'nginx' });
    view(<ServicesSection sessionId="s1" tabId="t1" />);
    expect(await screen.findByRole('heading', { name: 'nginx.service' })).toBeInTheDocument();
    expect(pendingIntent('t1')).toBeNull();

    // Service → its journal (live), its process, its timer.
    fireEvent.click(await screen.findByRole('button', { name: 'Таймер certbot.timer' }));
    expect(pendingIntent('t1')).toEqual({ section: 'scheduler', timer: 'certbot.timer' });
    fireEvent.click(screen.getByRole('button', { name: 'Журнал (live)' }));
    expect(pendingIntent('t1')).toEqual({
      section: 'logs',
      source: { type: 'journal', unit: 'nginx.service' },
      title: 'nginx.service',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Процесс 812' }));
    expect(pendingIntent('t1')).toEqual({ section: 'processes', pid: 812 });
  });
});

describe('ProcessesSection intents', () => {
  const table = (processes: ProcessRow[], uptimeSecs = 10) => ({
    at: 1,
    hz: 100,
    uptimeSecs,
    memTotal: 1 << 30,
    cpus: 2,
    procFs: true,
    processes,
  });

  it('selects a PID and shows where the process leads', async () => {
    const cgroup = `/system.slice/docker-${'c'.repeat(64)}.scope`;
    mockIPC((cmd) => {
      if (cmd === 'processes_list')
        return table([proc({}), proc({ pid: 812, name: 'nginx', command: 'nginx: master' })]);
      if (cmd === 'process_detail')
        return {
          pid: 812,
          gone: false,
          denied: false,
          name: 'nginx',
          state: 'S',
          uid: 0,
          threads: 1,
          rssKb: 4,
          swapKb: 0,
          cwd: '/srv/www',
          exe: '/usr/sbin/nginx',
          cgroup,
          unit: 'nginx.service',
          files: [],
          fdCount: 0,
          connections: [
            { proto: 'tcp', local: '0.0.0.0:80', remote: '0.0.0.0:*', state: 'LISTEN' },
          ],
        };
      throw new Error(`unexpected ${cmd}`);
    });
    openServerSection('t1', { section: 'processes', pid: 812 });
    view(<ProcessesSection sessionId="s1" tabId="t1" />);
    const grid = await screen.findByRole('grid', { name: 'Процессы' });
    await waitFor(() =>
      expect(within(grid).getByText('nginx').closest('[role="row"]')).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(pendingIntent('t1')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Служба nginx.service' }));
    expect(pendingIntent('t1')).toEqual({ section: 'services', unit: 'nginx.service' });
    fireEvent.click(screen.getByRole('button', { name: 'Контейнер в Docker' }));
    expect(pendingIntent('t1')).toEqual({
      section: 'docker',
      tab: 'containers',
      container: 'c'.repeat(64),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Рабочая папка в «Файлах»' }));
    expect(pendingIntent('t1')).toEqual({ section: 'files', path: '/srv/www' });
    // A listening socket → its port in «Сеть».
    fireEvent.click(screen.getByRole('button', { name: /^Соединения/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Порт 80 в «Сети»' }));
    expect(pendingIntent('t1')).toEqual({ section: 'network', tab: 'ports', port: 80 });
  });

  it('goes to the process causing the load once two samples gave rates', async () => {
    let n = 0;
    mockIPC((cmd) => {
      if (cmd === 'processes_list') {
        n += 1;
        // The second sample: pid 42 used 300 ticks, pid 1 none.
        return table(
          [proc({ cpuTicks: 10 }), proc({ pid: 42, name: 'yes', cpuTicks: n > 1 ? 310 : 10 })],
          10 + n,
        );
      }
      if (cmd === 'process_detail') throw { code: 'remote.timeout', message: 'x' };
      throw new Error(`unexpected ${cmd}`);
    });
    openServerSection('t1', { section: 'processes', sort: 'cpu' });
    view(<ProcessesSection sessionId="s1" tabId="t1" />);
    const grid = await screen.findByRole('grid', { name: 'Процессы' });
    await waitFor(
      () =>
        expect(within(grid).getByText('yes').closest('[role="row"]')).toHaveAttribute(
          'aria-selected',
          'true',
        ),
      { timeout: 6000 },
    );
    expect(pendingIntent('t1')).toBeNull();
  }, 10_000);
});

describe('StorageSection intents', () => {
  it('analyzes the folder a link names', async () => {
    const usage: Record<string, unknown>[] = [];
    mockIPC((cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === 'storage_overview')
        return { at: 1, uptimeSecs: 1, blockSource: 'lsblk', devices: [], filesystems: [], io: [] };
      if (cmd === 'storage_usage') {
        usage.push(a);
        return {
          path: a.path,
          totalBytes: 10,
          entries: [{ name: 'docker', path: '/var/lib/docker', bytes: 10, dir: true }],
          entriesTotal: 1,
          denied: 0,
          truncated: false,
          at: 1,
          durationMs: 1,
        };
      }
      if (cmd === 'operations_list') return [];
      throw new Error(`unexpected ${cmd}`);
    });
    openServerSection('t1', { section: 'storage', path: '/var/lib' });
    view(<StorageSection sessionId="s1" tabId="t1" />);
    await waitFor(() => expect(usage[0]).toMatchObject({ path: '/var/lib' }));
    expect(pendingIntent('t1')).toBeNull();
    // /var/lib/docker inside: Docker's own cleanup is one click away.
    fireEvent.click(await screen.findByRole('button', { name: 'Очистка Docker' }));
    expect(pendingIntent('t1')).toEqual({ section: 'docker', tab: 'cleanup' });
    fireEvent.click(screen.getByRole('button', { name: 'Открыть в «Файлах»' }));
    expect(pendingIntent('t1')).toEqual({ section: 'files', path: '/var/lib' });
  });
});
