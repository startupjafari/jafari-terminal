import { describe, expect, it } from 'vitest';

import {
  asK8sKind,
  containerOfCgroup,
  dbDraftOf,
  dirOf,
  isDockerData,
  isLogFile,
  k8sKindOf,
  logSourceOf,
  logTitleOf,
  portCovered,
  portOf,
  publishedPort,
  relativeTo,
  repoOf,
  unitMatches,
} from './model';

describe('link rules (ADR-0030)', () => {
  it('turns a link source into the Log Viewer source', () => {
    expect(logSourceOf({ type: 'journal', unit: 'nginx.service' })).toEqual({
      type: 'journal',
      unit: 'nginx.service',
      priority: null,
    });
    expect(logSourceOf({ type: 'journal' })).toEqual({
      type: 'journal',
      unit: null,
      priority: null,
    });
    expect(logSourceOf({ type: 'pod', namespace: 'web', pod: 'api-1' })).toEqual({
      type: 'pod',
      namespace: 'web',
      pod: 'api-1',
    });
    expect(
      logSourceOf({
        type: 'pod',
        namespace: 'web',
        pod: 'api-1',
        container: 'app',
        context: 'k3s',
      }),
    ).toEqual({ type: 'pod', namespace: 'web', pod: 'api-1', container: 'app', context: 'k3s' });
    expect(logTitleOf({ type: 'file', path: '/var/log/nginx/error.log' })).toBe('error.log');
    expect(logTitleOf({ type: 'container', id: 'f'.repeat(64) })).toBe('f'.repeat(12));
    expect(logTitleOf({ type: 'container', id: 'web' })).toBe('web');
    expect(logTitleOf({ type: 'pod', namespace: 'web', pod: 'api', container: 'app' })).toBe(
      'api/app',
    );
  });

  it('finds a unit by the short name a link knows', () => {
    expect(unitMatches('nginx.service', 'nginx')).toBe(true);
    expect(unitMatches('nginx.service', 'nginx.service')).toBe(true);
    expect(unitMatches('nginx-debug.service', 'nginx')).toBe(false);
  });

  it('matches firewall rule ports', () => {
    expect(portCovered('22', 22)).toBe(true);
    expect(portCovered('80,443', 443)).toBe(true);
    expect(portCovered('6000:6007', 6003)).toBe(true);
    expect(portCovered('6000-6007', 6008)).toBe(false);
    expect(portCovered('8080/tcp', 8080)).toBe(true);
    expect(portCovered('ssh', 22)).toBe(true);
    expect(portCovered('ssh', 2222)).toBe(false);
    // No ports: the rule applies to every port.
    expect(portCovered(null, 5432)).toBe(true);
    expect(portCovered('', 5432)).toBe(true);
  });

  it('reads the port of socket addresses', () => {
    expect(portOf('0.0.0.0:22')).toBe(22);
    expect(portOf('[::]:443')).toBe(443);
    expect(portOf(':::5432')).toBe(5432);
    expect(portOf('*:80')).toBe(80);
    expect(portOf('/run/docker.sock')).toBe(null);
    expect(portOf('192.0.2.4:0')).toBe(null);
  });

  it('finds the Docker container of a process from its cgroup', () => {
    const id = 'a'.repeat(64);
    expect(containerOfCgroup(`/system.slice/docker-${id}.scope`)).toBe(id);
    expect(containerOfCgroup(`/docker/${id}`)).toBe(id);
    expect(containerOfCgroup('/system.slice/nginx.service')).toBe(null);
    expect(containerOfCgroup(`/kubepods/besteffort/pod1/cri-containerd-${id}.scope`)).toBe(null);
    expect(containerOfCgroup(null)).toBe(null);
  });

  it('recognises Docker data and log files', () => {
    expect(isDockerData('/var/lib/docker')).toBe(true);
    expect(isDockerData('/var/lib/docker/overlay2')).toBe(true);
    expect(isDockerData('/var/lib/dockerd')).toBe(false);
    expect(isLogFile('/var/log/syslog')).toBe(true);
    expect(isLogFile('/srv/app/app.log.1.gz')).toBe(true);
    expect(isLogFile('/var/log/wtmp')).toBe(false);
    expect(isLogFile('/var/log/journal/x/system.journal')).toBe(false);
    expect(isLogFile('/etc/nginx/nginx.conf')).toBe(false);
  });

  it('splits paths and finds the repository of a file', () => {
    expect(dirOf('/etc/nginx/nginx.conf')).toBe('/etc/nginx');
    expect(dirOf('/etc')).toBe('/');
    expect(dirOf('/srv/app/')).toBe('/srv');
    const repos = ['/srv/app', '/srv/app/vendor/lib', '/opt/site/'];
    expect(repoOf('/srv/app/src/main.ts', repos)).toBe('/srv/app');
    expect(repoOf('/srv/app/vendor/lib/x.js', repos)).toBe('/srv/app/vendor/lib');
    expect(repoOf('/srv/application/x', repos)).toBe(null);
    expect(repoOf('/opt/site', repos)).toBe('/opt/site');
    expect(relativeTo('/srv/app', '/srv/app/src/main.ts')).toBe('src/main.ts');
    expect(relativeTo('/', '/etc/hosts')).toBe('etc/hosts');
  });

  it('prefills a connection for a database container', () => {
    expect(
      dbDraftOf({
        image: 'postgres:16-alpine',
        name: 'db',
        ports: '0.0.0.0:15432->5432/tcp, :::15432->5432/tcp',
      }),
    ).toEqual({
      engine: 'postgres',
      name: 'db',
      host: '127.0.0.1',
      port: 15432,
      user: 'postgres',
      database: '',
    });
    expect(dbDraftOf({ image: 'mariadb:11', name: 'm', ports: '' })).toMatchObject({
      engine: 'mariadb',
      port: 3306,
      user: 'root',
    });
    expect(dbDraftOf({ image: 'docker.io/library/mysql:8.4', name: 'm', ports: '' })).toMatchObject(
      { engine: 'mysql' },
    );
    expect(
      dbDraftOf({ image: 'redis:7', name: 'r', ports: '127.0.0.1:6380->6379/tcp' }),
    ).toMatchObject({ engine: 'redis', port: 6380, database: '0' });
    expect(dbDraftOf({ image: 'mongo:7', name: 'mg', ports: '' })).toMatchObject({
      engine: 'mongo',
      port: 27017,
    });
    expect(dbDraftOf({ image: 'nginx:1.27', name: 'web', ports: '0.0.0.0:80->80/tcp' })).toBe(null);
    expect(dbDraftOf({ image: 'my-postgres-exporter:1', name: 'x', ports: '' })).toBe(null);
    expect(publishedPort('0.0.0.0:8080->80/tcp', 80)).toBe(8080);
    expect(publishedPort('80/tcp', 80)).toBe(null);
  });

  it('maps Kubernetes kinds', () => {
    expect(k8sKindOf('Pod')).toBe('pods');
    expect(k8sKindOf('PersistentVolumeClaim')).toBe('persistentVolumeClaims');
    expect(k8sKindOf('HorizontalPodAutoscaler')).toBe(null);
    expect(asK8sKind('nodes')).toBe('nodes');
    expect(asK8sKind('Pods')).toBe(null);
    expect(asK8sKind(undefined)).toBe(null);
  });
});
