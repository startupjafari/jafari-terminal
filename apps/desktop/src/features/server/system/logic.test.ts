import { describe, expect, it } from 'vitest';
import type {
  ProcessRow,
  ProcessTable,
  ServiceList,
  ServiceUnit,
  StorageOverview,
} from '@jafari-terminal/shared-types';

import { fakeCapabilities } from '../../../test/fakeCore';
import { archiveName, archiveTypeOf, extractDir, formatsOf, stem } from './archive';
import {
  cpuPercents,
  cpuTime,
  cpuTimeSecs,
  elapsedSecs,
  filterRows,
  processesUnavailable,
  stateGroup,
  toTree,
  usersOf,
} from './processes';
import {
  canToggleBoot,
  cpuRates,
  hasProblem,
  isEnabled,
  matches,
  servicesUnavailable,
} from './services';
import {
  arcPath,
  cleanPath,
  crumbs,
  deviceClass,
  deviceGroup,
  deviceTree,
  diskMedia,
  ioRates,
  isAuxDevice,
  isProtected,
  pie,
  storageUnavailable,
  treemap,
} from './storage';

const unit = (over: Partial<ServiceUnit> = {}): ServiceUnit => ({
  name: 'nginx.service',
  description: 'A high performance web server',
  loadState: 'loaded',
  activeState: 'active',
  subState: 'running',
  unitFileState: 'enabled',
  mainPid: 812,
  activeForSecs: 100,
  memoryBytes: 1024,
  cpuNsec: 1_000_000_000,
  restarts: 0,
  fragmentPath: '/usr/lib/systemd/system/nginx.service',
  result: 'success',
  accessCritical: false,
  ...over,
});

const list = (units: ServiceUnit[], uptimeSecs: number): ServiceList => ({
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
  units,
  uptimeSecs,
  at: uptimeSecs * 1000,
});

describe('services', () => {
  it('follows the server’s init system like the core does', () => {
    expect(servicesUnavailable(fakeCapabilities())).toBeNull();
    expect(servicesUnavailable(fakeCapabilities({ tools: [] }))).toBe('svc.reason.noSystemctl');
    expect(servicesUnavailable(fakeCapabilities({ init: 'openrc', tools: [] }))).toBeNull();
    expect(servicesUnavailable(fakeCapabilities({ init: 'runit', tools: [] }))).toBe(
      'svc.reason.noManager',
    );
    expect(
      servicesUnavailable(fakeCapabilities({ init: 'unknown', tools: ['service'] })),
    ).toBeNull();
  });

  it('finds problems and filters', () => {
    expect(hasProblem(unit({ activeState: 'failed' }))).toBe(true);
    expect(hasProblem(unit({ activeState: 'activating', subState: 'auto-restart' }))).toBe(true);
    expect(hasProblem(unit())).toBe(false);
    expect(matches(unit(), 'running', '')).toBe(true);
    expect(matches(unit(), 'stopped', '')).toBe(false);
    expect(matches(unit(), 'all', 'WEB SERVER')).toBe(true);
    expect(matches(unit(), 'all', 'ssh')).toBe(false);
    expect(matches(unit({ activeState: 'failed' }), 'problems', 'nginx')).toBe(true);
  });

  it('computes CPU % from cumulative nanoseconds over the server’s clock', () => {
    const a = list([unit({ cpuNsec: 1_000_000_000 })], 100);
    const b = list([unit({ cpuNsec: 1_500_000_000 })], 110);
    expect(cpuRates(null, b).size).toBe(0);
    expect(cpuRates(a, b).get('nginx.service')).toBeCloseTo(5);
    // A restarted unit (counter went down) gets no rate.
    const c = list([unit({ cpuNsec: 10 })], 120);
    expect(cpuRates(b, c).has('nginx.service')).toBe(false);
  });

  it('knows which boot states mean something', () => {
    expect(isEnabled(unit())).toBe(true);
    expect(isEnabled(unit({ unitFileState: 'disabled' }))).toBe(false);
    expect(isEnabled(unit({ unitFileState: 'default' }))).toBe(true); // OpenRC runlevel
    expect(isEnabled(unit({ unitFileState: '' }))).toBe(false);
    expect(canToggleBoot(unit({ unitFileState: 'static' }))).toBe(false);
    expect(canToggleBoot(unit({ unitFileState: 'disabled' }))).toBe(true);
  });
});

const proc = (over: Partial<ProcessRow>): ProcessRow => ({
  pid: 1,
  ppid: 0,
  name: 'init',
  user: 'root',
  state: 'S',
  threads: 1,
  nice: 0,
  priority: 20,
  cpuTicks: 0,
  rssBytes: 1024,
  vszBytes: 2048,
  startedAt: 1000,
  command: '/sbin/init',
  kernel: false,
  ...over,
});

const table = (processes: ProcessRow[], uptimeSecs: number): ProcessTable => ({
  at: uptimeSecs * 1000,
  hz: 100,
  uptimeSecs,
  memTotal: 8 * 2 ** 30,
  cpus: 4,
  procFs: true,
  processes,
});

describe('processes', () => {
  it('is available on Linux or with ps', () => {
    expect(processesUnavailable(fakeCapabilities())).toBeNull();
    expect(processesUnavailable(fakeCapabilities({ os: 'FreeBSD', tools: [] }))).toBe(
      'proc.reason.noPs',
    );
  });

  it('counts CPU like top and skips reused PIDs', () => {
    const a = table([proc({ pid: 5, cpuTicks: 100 }), proc({ pid: 6, cpuTicks: 0 })], 10);
    const b = table(
      [proc({ pid: 5, cpuTicks: 300 }), proc({ pid: 6, cpuTicks: 50, startedAt: 9999 })],
      12,
    );
    const r = cpuPercents(a, b);
    // 200 ticks / 100 Hz / 2 s = 1 core.
    expect(r.get(5)).toBeCloseTo(100);
    expect(r.has(6)).toBe(false);
  });

  it('builds the tree; orphans of a filter become roots', () => {
    const rows = [
      proc({ pid: 1, ppid: 0 }),
      proc({ pid: 300, ppid: 1, name: 'sshd' }),
      proc({ pid: 301, ppid: 300, name: 'bash' }),
      proc({ pid: 2, ppid: 1, name: 'cron' }),
      proc({ pid: 900, ppid: 777, name: 'orphan' }),
    ];
    expect(toTree(rows).map((r) => [r.row.pid, r.depth])).toEqual([
      [1, 0],
      [2, 1],
      [300, 1],
      [301, 2],
      [900, 0],
    ]);
    const only = filterRows(rows, { query: 'bash', user: '', kernel: false });
    expect(toTree(only).map((r) => [r.row.pid, r.depth])).toEqual([[301, 0]]);
  });

  it('filters by user, kernel threads and PID', () => {
    const rows = [
      proc({ pid: 2, name: 'kthreadd', kernel: true, command: '' }),
      proc({ pid: 812, user: 'www-data', name: 'nginx', command: 'nginx: worker process' }),
    ];
    expect(filterRows(rows, { query: '', user: '', kernel: false }).map((p) => p.pid)).toEqual([
      812,
    ]);
    expect(filterRows(rows, { query: '', user: '', kernel: true })).toHaveLength(2);
    expect(filterRows(rows, { query: '812', user: '', kernel: false })).toHaveLength(1);
    expect(filterRows(rows, { query: '', user: 'root', kernel: false })).toHaveLength(0);
    expect(usersOf([...rows, proc({ pid: 3 })])).toEqual(['root', 'www-data']);
  });

  it('filters by state, folding the ps aliases', () => {
    const rows = [
      proc({ pid: 10, state: 'R' }),
      proc({ pid: 11, state: 'S' }),
      proc({ pid: 12, state: 't' }),
      proc({ pid: 13, state: 'Z' }),
      proc({ pid: 14, state: 'X' }),
    ];
    const pids = (state: string) =>
      filterRows(rows, { query: '', user: '', kernel: false, state }).map((p) => p.pid);
    expect(pids('R')).toEqual([10]);
    expect(pids('T')).toEqual([12]);
    expect(pids('Z')).toEqual([13, 14]);
    expect(pids('')).toHaveLength(5);
    expect(stateGroup('Ss')).toBe('S');
    expect(stateGroup('')).toBe('');
  });

  it('reports run time and CPU time, «—» when unknown', () => {
    expect(elapsedSecs(1_000, 61_000)).toBe(60);
    expect(elapsedSecs(null, 61_000)).toBeNull();
    expect(elapsedSecs(70_000, 61_000)).toBeNull();
    expect(cpuTimeSecs(250, 100)).toBe(2.5);
    expect(cpuTimeSecs(null, 100)).toBeNull();
    expect(cpuTime(3723)).toBe('1:02:03');
    expect(cpuTime(65)).toBe('1:05');
    expect(cpuTime(null)).toBe('—');
  });
});

const overview = (io: [string, number, number, number][], uptime: number): StorageOverview => ({
  at: uptime * 1000,
  uptimeSecs: uptime,
  blockSource: 'lsblk',
  devices: [],
  filesystems: [],
  io: io.map(([name, readBytes, writtenBytes, busyMs]) => ({
    name,
    readBytes,
    writtenBytes,
    busyMs,
  })),
});

describe('storage', () => {
  it('needs df outside Linux', () => {
    expect(storageUnavailable(fakeCapabilities())).toBeNull();
    expect(storageUnavailable(fakeCapabilities({ os: 'Darwin', tools: [] }))).toBe(
      'stor.reason.noDf',
    );
  });

  it('turns diskstats counters into rates', () => {
    const a = overview([['sda', 0, 0, 0]], 100);
    const b = overview([['sda', 2048, 4096, 500]], 102);
    expect(ioRates(a, b)).toEqual([{ name: 'sda', read: 1024, write: 2048, busy: 25 }]);
    expect(ioRates(null, b)).toEqual([]);
  });

  it('nests partitions under their disk', () => {
    const d = (name: string, parent: string | null) => ({
      name,
      parent,
      kind: parent ? 'part' : 'disk',
      size: 1,
      fstype: null,
      mountpoint: null,
      label: null,
      uuid: null,
      model: null,
      rotational: null,
      readOnly: false,
      transport: null,
    });
    const tree = deviceTree([d('sda', null), d('sda1', 'sda'), d('sdb', null), d('dm-0', 'sda1')]);
    expect(tree.map((n) => [n.dev.name, n.depth, n.root.name])).toEqual([
      ['sda', 0, 'sda'],
      ['sda1', 1, 'sda'],
      ['dm-0', 2, 'sda'],
      ['sdb', 0, 'sdb'],
    ]);
  });

  it('classifies devices from evidence, never a loop as an HDD', () => {
    const dev = (over: Partial<Parameters<typeof deviceClass>[0]>) => ({
      name: 'sda',
      parent: null,
      kind: 'disk',
      size: 1,
      fstype: null,
      mountpoint: null,
      label: null,
      uuid: null,
      model: null,
      rotational: null,
      readOnly: false,
      transport: null,
      ...over,
    });
    // A loop device reports ROTA=1 on many kernels: it is still a loop, no media.
    const loop = dev({ name: 'loop3', kind: 'loop', rotational: true, mountpoint: '/snap/core/1' });
    expect(deviceClass(loop)).toBe('loop');
    expect(diskMedia(loop)).toBeNull();
    expect(isAuxDevice(loop)).toBe(true);
    // zram and RAM disks call themselves «disk».
    expect(deviceClass(dev({ name: 'zram0', rotational: false }))).toBe('zram');
    expect(diskMedia(dev({ name: 'zram0', rotational: false }))).toBeNull();
    expect(deviceClass(dev({ name: 'ram0' }))).toBe('ram');
    // Virtual disks: by name or by the hypervisor's model; no HDD/SSD for them.
    expect(deviceClass(dev({ name: 'vda', rotational: true }))).toBe('virtualDisk');
    expect(diskMedia(dev({ name: 'vda', rotational: true }))).toBeNull();
    expect(deviceClass(dev({ model: 'QEMU HARDDISK', rotational: true }))).toBe('virtualDisk');
    expect(deviceGroup(dev({ name: 'xvda' }))).toBe('virtual');
    // A physical disk: media only when the kernel said.
    expect(diskMedia(dev({ rotational: true, transport: 'sata' }))).toBe('hdd');
    expect(diskMedia(dev({ name: 'nvme0n1', rotational: false }))).toBe('ssd');
    expect(diskMedia(dev({ rotational: null }))).toBeNull();
    expect(deviceGroup(dev({}))).toBe('physical');
    expect(deviceClass(dev({ name: 'sda1', kind: 'part' }))).toBe('partition');
    expect(deviceClass(dev({ name: 'dm-0', kind: 'lvm' }))).toBe('lvm');
    expect(deviceClass(dev({ name: 'dm-1', kind: 'crypt' }))).toBe('crypt');
    expect(deviceClass(dev({ name: 'md0', kind: 'raid1' }))).toBe('raid');
    expect(deviceClass(dev({ name: 'sr0', kind: 'rom' }))).toBe('rom');
  });

  it('protects what the core protects', () => {
    for (const p of [
      '/',
      '/etc',
      '/etc/passwd',
      '/usr/bin/x',
      '/var/lib/docker/x',
      '/boot/vmlinuz',
    ])
      expect(isProtected(p), p).toBe(true);
    for (const p of [
      '/var/log/syslog.1',
      '/tmp/x',
      '/home/u/big.iso',
      '/etcetera/x',
      '/var/library',
    ])
      expect(isProtected(p), p).toBe(false);
  });

  it('lays out a treemap that fills the box without overlap', () => {
    const values = [500, 250, 125, 0, 75, 50];
    const rects = treemap(values, 400, 200);
    expect(rects[3]).toBeNull();
    const area = rects.reduce((s, r) => s + (r ? r.w * r.h : 0), 0);
    expect(area).toBeCloseTo(400 * 200);
    // Areas are proportional to the values.
    expect(rects[0]!.w * rects[0]!.h).toBeCloseTo((500 / 1000) * 400 * 200);
    for (const r of rects) {
      if (!r) continue;
      expect(r.x).toBeGreaterThanOrEqual(-1e-9);
      expect(r.y).toBeGreaterThanOrEqual(-1e-9);
      expect(r.x + r.w).toBeLessThanOrEqual(400 + 1e-6);
      expect(r.y + r.h).toBeLessThanOrEqual(200 + 1e-6);
    }
    expect(treemap([], 10, 10)).toEqual([]);
    expect(treemap([0, 0], 10, 10)).toEqual([null, null]);
  });

  it('folds the tail of a pie into «other»', () => {
    const items = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    const s = pie(items, (x) => x, 4);
    expect(s.map((x) => x.item)).toEqual([10, 9, 8, null]);
    expect(s[3]!.value).toBe(7 + 6 + 5 + 4 + 3 + 2 + 1);
    expect(s[s.length - 1]!.end).toBeCloseTo(Math.PI * 2);
    expect(pie([0], (x) => x)).toEqual([]);
    expect(arcPath(80, 78, 46, 0, Math.PI * 2)).toMatch(/^M .* Z$/);
  });

  it('cleans paths the way the core accepts them', () => {
    expect(cleanPath('/var/log/')).toBe('/var/log');
    expect(cleanPath(' / ')).toBe('/');
    expect(cleanPath('//srv//www')).toBe('/srv/www');
    expect(cleanPath('var')).toBeNull();
    expect(cleanPath('/a/../etc')).toBeNull();
    expect(crumbs('/var/log')).toEqual([
      ['/', '/'],
      ['var', '/var'],
      ['log', '/var/log'],
    ]);
  });
});

describe('archives', () => {
  it('knows the types by name like the core', () => {
    expect(archiveTypeOf('site.TAR.GZ')).toBe('tarGz');
    expect(archiveTypeOf('a.tgz')).toBe('tarGz');
    expect(archiveTypeOf('a.tar.xz')).toBe('tarXz');
    expect(archiveTypeOf('a.zip')).toBe('zip');
    expect(archiveTypeOf('.zip')).toBeNull();
    expect(archiveTypeOf('a.7z')).toBeNull();
    expect(stem('site.tar.gz')).toBe('site');
  });

  it('offers only what the server can make', () => {
    expect(formatsOf(fakeCapabilities({ tools: ['tar', 'gzip', 'zip'] }))).toEqual([
      'tarGz',
      'tar',
      'zip',
    ]);
    expect(formatsOf(fakeCapabilities({ tools: ['tar'] }))).toEqual(['tar']);
    expect(formatsOf(fakeCapabilities({ tools: [] }))).toEqual([]);
  });

  it('names new archives and extraction folders', () => {
    expect(archiveName(['www'], 'tarGz')).toBe('www.tar.gz');
    expect(archiveName(['a', 'b'], 'zip')).toBe('archive.zip');
    expect(archiveName(['.env'], 'tar')).toBe('env.tar');
    expect(extractDir('/srv', 'site.tar.gz')).toBe('/srv/site');
    expect(extractDir('/', 'x.zip')).toBe('/x');
  });
});
