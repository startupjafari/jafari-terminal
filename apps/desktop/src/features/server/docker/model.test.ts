import { describe, expect, it } from 'vitest';
import type { DockerContainer, DockerImage, DockerStats } from '@jafari-terminal/shared-types';

import {
  composeCounts,
  composeLayers,
  composeStatus,
  containerCan,
  containerStatus,
  healthStatus,
  imageRepoGroup,
  imageUsers,
  networkKind,
  sameItems,
  imageRef,
  joinPath,
  parentPath,
  shortId,
  stateTone,
  statsById,
  unusedImages,
  uptimeSecs,
  validCidr,
  validImageRef,
  validIp,
  validName,
} from './model';

const container = (over: Partial<DockerContainer> = {}): DockerContainer => ({
  id: 'a1b2c3d4e5f6a7b8c9d0',
  name: 'web',
  image: 'nginx:1.27',
  imageId: 'sha256:1',
  command: 'nginx -g daemon off;',
  createdAt: '2026-12-01 10:00:00 +0000 UTC',
  state: 'running',
  status: 'Up 2 hours',
  health: null,
  startedAt: 1_000,
  restartPolicy: 'unless-stopped',
  ports: '0.0.0.0:80->80/tcp',
  networks: ['bridge'],
  mounts: [],
  composeProject: null,
  composeService: null,
  ...over,
});

const stats = (over: Partial<DockerStats> = {}): DockerStats => ({
  id: 'a1b2c3d4e5f6',
  name: 'web',
  cpuPercent: 1.5,
  memPercent: 3,
  memUsage: '30MiB / 1GiB',
  netIo: '1kB / 2kB',
  blockIo: '0B / 0B',
  pids: 3,
  ...over,
});

const image = (over: Partial<DockerImage> = {}): DockerImage => ({
  id: 'sha256:0123456789abcdef0123',
  repository: 'nginx',
  tag: '1.27',
  digest: '',
  createdAt: '',
  createdSince: '2 weeks ago',
  size: '190MB',
  sizeBytes: 190_000_000,
  containers: 1,
  dangling: false,
  ...over,
});

describe('docker model', () => {
  it('matches stats to containers by short id, full id or name', () => {
    const cs = [
      container(),
      container({ id: 'ffff', name: 'db' }),
      container({ id: 'eeee', name: 'x' }),
    ];
    const m = statsById(cs, [stats(), stats({ id: '', name: 'db', cpuPercent: 9 })]);
    expect(m.get('a1b2c3d4e5f6a7b8c9d0')?.cpuPercent).toBe(1.5);
    expect(m.get('ffff')?.cpuPercent).toBe(9);
    expect(m.has('eeee')).toBe(false);
  });

  it('shortens ids and names image references', () => {
    expect(shortId('sha256:0123456789abcdef0123')).toBe('0123456789ab');
    expect(imageRef(image())).toBe('nginx:1.27');
    expect(imageRef(image({ repository: '<none>', tag: '<none>' }))).toBe('0123456789ab');
    expect(imageRef(image({ tag: '<none>' }))).toBe('nginx');
    expect(unusedImages([image(), image({ id: 'x', containers: 0 })]).map((i) => i.id)).toEqual([
      'x',
    ]);
  });

  it('reads state and health as a tone', () => {
    expect(stateTone('running', null)).toBe('ok');
    expect(stateTone('running', 'starting')).toBe('warn');
    expect(stateTone('running', 'unhealthy')).toBe('crit');
    expect(stateTone('paused', null)).toBe('warn');
    expect(stateTone('exited', null)).toBe('muted');
    expect(stateTone('dead', null)).toBe('crit');
  });

  it('offers only the actions a state allows', () => {
    expect(containerCan({ state: 'running' })).toMatchObject({
      start: false,
      stop: true,
      pause: true,
      unpause: false,
      exec: true,
    });
    expect(containerCan({ state: 'exited' })).toMatchObject({
      start: true,
      stop: false,
      exec: false,
    });
    expect(containerCan({ state: 'paused' })).toMatchObject({
      unpause: true,
      pause: false,
      start: false,
    });
    expect(containerCan({ state: 'created' })).toMatchObject({ start: true, restart: false });
  });

  it('counts uptime only for started containers', () => {
    expect(uptimeSecs(null)).toBeNull();
    expect(uptimeSecs(1_000, 61_000)).toBe(60);
  });

  it('checks names, references and addresses like Docker does', () => {
    expect(validName('pg-data_1.v2')).toBe(true);
    expect(validName('-x')).toBe(false);
    expect(validName('a b')).toBe(false);
    expect(validName("x';rm")).toBe(false);
    expect(validImageRef('registry.example.com:5000/team/app:1.0')).toBe(true);
    expect(validImageRef('nginx@sha256:abc')).toBe(true);
    expect(validImageRef('nginx latest')).toBe(false);
    expect(validImageRef('$(id)')).toBe(false);
    expect(validCidr('192.0.2.0/24')).toBe(true);
    expect(validCidr('192.0.2.0/33')).toBe(false);
    expect(validCidr('300.1.1.1/8')).toBe(false);
    expect(validCidr('fd00::/64')).toBe(true);
    expect(validCidr('192.0.2.0')).toBe(false);
    expect(validIp('192.0.2.1')).toBe(true);
    expect(validIp('192.0.2')).toBe(false);
  });

  it('walks paths inside a container', () => {
    expect(joinPath('/', 'etc')).toBe('/etc');
    expect(joinPath('/etc', 'nginx')).toBe('/etc/nginx');
    expect(parentPath('/etc/nginx')).toBe('/etc');
    expect(parentPath('/etc')).toBe('/');
    expect(parentPath('/')).toBe('/');
  });

  it('lays out depends_on in layers and finds cycles', () => {
    const g = composeLayers([
      { name: 'web', image: 'nginx', build: false, dependsOn: ['api'] },
      { name: 'api', image: null, build: true, dependsOn: ['db', 'cache', 'missing'] },
      { name: 'db', image: 'postgres:16', build: false, dependsOn: [] },
      { name: 'cache', image: 'redis', build: false, dependsOn: [] },
    ]);
    expect(g.layers).toEqual([['cache', 'db'], ['api'], ['web']]);
    expect(g.edges).toContainEqual(['web', 'api']);
    expect(g.edges).not.toContainEqual(['api', 'missing']);
    expect(g.cycle).toEqual([]);

    const loop = composeLayers([
      { name: 'a', image: null, build: false, dependsOn: ['b'] },
      { name: 'b', image: null, build: false, dependsOn: ['a'] },
    ]);
    expect(loop.cycle.length).toBeGreaterThan(0);
    expect(loop.layers.flat().sort()).toEqual(['a', 'b']);
  });
});

describe('ui3 helpers', () => {
  it('maps container states to StatusIndicator states', () => {
    expect(containerStatus('running', null)).toBe('ok');
    expect(containerStatus('running', 'unhealthy')).toBe('error');
    expect(containerStatus('paused', null)).toBe('warning');
    expect(containerStatus('exited', null)).toBe('stopped');
    expect(healthStatus(null)).toBeNull();
    expect(healthStatus('healthy')).toBe('ok');
    expect(healthStatus('starting')).toBe('connecting');
  });

  it('finds the containers made from an image by id', () => {
    const cs = [
      { name: 'web', imageId: 'sha256:abc123' },
      { name: 'db', imageId: 'sha256:def456' },
      { name: 'old', imageId: '' },
    ];
    expect(imageUsers({ id: 'sha256:abc123' }, cs)).toEqual(['web']);
    expect(imageUsers({ id: 'sha256:fff' }, cs)).toEqual([]);
    expect(imageRepoGroup({ repository: '<none>' })).toBe('<none>');
    expect(imageRepoGroup({ repository: 'nginx' })).toBe('nginx');
  });

  it('reads `docker compose ls` status', () => {
    expect(composeCounts('running(2), exited(1)')).toEqual({
      states: { running: 2, exited: 1 },
      running: 2,
      total: 3,
    });
    expect(composeStatus('running(3)')).toBe('ok');
    expect(composeStatus('running(1), exited(2)')).toBe('warning');
    expect(composeStatus('exited(2)')).toBe('stopped');
    expect(composeStatus('restarting(1)')).toBe('error');
    expect(composeStatus('')).toBe('unknown');
  });

  it('tells system, Compose and user networks apart', () => {
    expect(networkKind({ builtin: true, composeProject: null })).toBe('system');
    expect(networkKind({ builtin: false, composeProject: 'shop' })).toBe('compose');
    expect(networkKind({ builtin: false, composeProject: null })).toBe('user');
  });

  it('compares cleanup lists regardless of order', () => {
    const a = [
      { id: '1', name: 'a' },
      { id: '2', name: 'b' },
    ];
    expect(sameItems(a, [...a].reverse())).toBe(true);
    expect(sameItems(a, [a[0]!])).toBe(false);
    expect(sameItems(a, [a[0]!, { id: '3', name: 'c' }])).toBe(false);
    expect(sameItems(null, null)).toBe(true);
    expect(sameItems(null, a)).toBe(false);
  });
});
