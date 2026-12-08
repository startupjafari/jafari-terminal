import type {
  ProcessRow,
  ProcessTable,
  ServiceList,
  ServiceUnit,
  StorageOverview,
} from '@jafari-terminal/shared-types';

/**
 * The fake core's answers for the system tools (Stage 3b, ADR-0024): the
 * same Ubuntu server as `fakeCapabilities` — systemd with one failed unit,
 * a handful of processes, one disk.
 */

/** Polls advance their counters (CPU time, I/O) like a live server. */
let ticks = 0;

const unit = (over: Partial<ServiceUnit>): ServiceUnit => ({
  name: 'nginx.service',
  description: 'A high performance web server and a reverse proxy server',
  loadState: 'loaded',
  activeState: 'active',
  subState: 'running',
  unitFileState: 'enabled',
  mainPid: 812,
  activeForSecs: 86_400,
  memoryBytes: 12 << 20,
  cpuNsec: 4_000_000_000,
  restarts: 0,
  fragmentPath: '/usr/lib/systemd/system/nginx.service',
  result: 'success',
  accessCritical: false,
  ...over,
});

export function fakeServices(tick = (ticks += 1)): ServiceList {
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
    version: 'systemd 255 (255.4-1ubuntu8)',
    units: [
      unit({ cpuNsec: 4_000_000_000 + tick * 500_000_000 }),
      unit({
        name: 'ssh.service',
        description: 'OpenBSD Secure Shell server',
        mainPid: 700,
        memoryBytes: 6 << 20,
        accessCritical: true,
      }),
      unit({
        name: 'backup.service',
        description: 'Nightly backup',
        activeState: 'failed',
        subState: 'failed',
        unitFileState: 'static',
        mainPid: null,
        activeForSecs: null,
        memoryBytes: null,
        cpuNsec: null,
        result: 'exit-code',
        fragmentPath: '/etc/systemd/system/backup.service',
      }),
    ],
    uptimeSecs: 1000 + tick * 10,
    at: 1_700_000_000_000 + tick * 10_000,
  };
}

const proc = (over: Partial<ProcessRow>): ProcessRow => ({
  pid: 1,
  ppid: 0,
  name: 'systemd',
  user: 'root',
  state: 'S',
  threads: 1,
  nice: 0,
  priority: 20,
  cpuTicks: 1000,
  rssBytes: 12 << 20,
  vszBytes: 160 << 20,
  startedAt: 1_700_000_000_000,
  command: '/sbin/init',
  kernel: false,
  ...over,
});

export function fakeProcesses(tick = (ticks += 1)): ProcessTable {
  return {
    at: 1_700_000_000_000 + tick * 2000,
    hz: 100,
    uptimeSecs: 1000 + tick * 2,
    memTotal: 8 * 2 ** 30,
    cpus: 4,
    procFs: true,
    processes: [
      proc({}),
      proc({ pid: 2, name: 'kthreadd', kernel: true, command: '', rssBytes: 0 }),
      proc({ pid: 700, ppid: 1, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D' }),
      proc({
        pid: 812,
        ppid: 1,
        name: 'nginx',
        command: 'nginx: master process /usr/sbin/nginx',
      }),
      proc({
        pid: 813,
        ppid: 812,
        name: 'nginx',
        user: 'www-data',
        command: 'nginx: worker process',
        cpuTicks: 5000 + tick * 100,
      }),
    ],
  };
}

export function fakeStorage(tick = (ticks += 1)): StorageOverview {
  return {
    at: 1_700_000_000_000 + tick * 5000,
    uptimeSecs: 1000 + tick * 5,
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
        rotational: false,
        readOnly: false,
        transport: 'sata',
      },
      {
        name: 'sda1',
        parent: 'sda',
        kind: 'part',
        size: 100 * 2 ** 30,
        fstype: 'ext4',
        mountpoint: '/',
        label: null,
        uuid: '0b9e',
        model: null,
        rotational: false,
        readOnly: false,
        transport: null,
      },
    ],
    filesystems: [
      {
        source: '/dev/sda1',
        mount: '/',
        fstype: 'ext4',
        readOnly: false,
        size: 100 * 2 ** 30,
        used: 61 * 2 ** 30,
        avail: 39 * 2 ** 30,
        pct: 61,
        inodes: 6_553_600,
        inodesUsed: 400_000,
        inodesFree: 6_153_600,
        inodesPct: 7,
        pseudo: false,
      },
    ],
    io: [
      {
        name: 'sda',
        readBytes: tick * (4 << 20),
        writtenBytes: tick * (1 << 20),
        busyMs: tick * 500,
      },
    ],
  };
}
