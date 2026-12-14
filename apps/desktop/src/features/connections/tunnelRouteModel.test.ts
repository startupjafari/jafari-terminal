import { describe, expect, it } from 'vitest';
import type { SshProfile, TunnelProfile } from '@jafari-terminal/shared-types';

import { formatUptime, portConflict, tunnelRoute } from './tunnelRouteModel';

const profile = (id: string, over: Partial<SshProfile> = {}): SshProfile =>
  ({
    id,
    name: id,
    host: `${id}.example.com`,
    port: 22,
    username: 'deploy',
    ...over,
  }) as SshProfile;

const tunnel = (id: string, over: Partial<TunnelProfile> = {}): TunnelProfile => ({
  id,
  name: id,
  profileId: 'db',
  kind: 'local',
  bindHost: '127.0.0.1',
  bindPort: 15432,
  targetHost: '192.0.2.5',
  targetPort: 5432,
  autoStart: false,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe('tunnelRoute', () => {
  it('draws local forwarding through the jump server', () => {
    const nodes = tunnelRoute(tunnel('pg'), profile('db'), profile('bastion', { port: 2222 }));
    expect(nodes.map((n) => n.role)).toEqual(['here', 'jump', 'server', 'target']);
    expect(nodes[0]?.detail).toBe('слушает 127.0.0.1:15432');
    expect(nodes[1]?.detail).toBe('deploy@bastion.example.com:2222');
    expect(nodes[2]?.detail).toBe('deploy@db.example.com');
    expect(nodes[3]?.detail).toBe('192.0.2.5:5432');
  });

  it('draws remote forwarding from the server back to this computer', () => {
    const nodes = tunnelRoute(
      tunnel('r', {
        kind: 'remote',
        bindHost: '::1',
        bindPort: 0,
        targetHost: 'localhost',
        targetPort: 3000,
      }),
      profile('db'),
      undefined,
    );
    expect(nodes.map((n) => n.role)).toEqual(['server', 'here', 'target']);
    expect(nodes[0]?.detail).toBe('deploy@db.example.com · слушает [::1]:авто');
    expect(nodes[2]?.detail).toBe('localhost:3000');
  });

  it('draws a SOCKS proxy to any address', () => {
    const nodes = tunnelRoute(
      tunnel('s', { kind: 'dynamic', bindPort: 1080 }),
      profile('db'),
      undefined,
    );
    expect(nodes.map((n) => n.detail)).toEqual([
      'SOCKS5 127.0.0.1:1080',
      'deploy@db.example.com',
      'любой адрес',
    ]);
  });
});

describe('portConflict', () => {
  const saved = [
    tunnel('pg'),
    tunnel('socks', { kind: 'dynamic', bindHost: '0.0.0.0', bindPort: 1080 }),
    tunnel('rev', { kind: 'remote', bindPort: 8080, profileId: 'web' }),
  ];

  it('finds another tunnel on the same local port', () => {
    expect(portConflict({ ...tunnel('x'), bindPort: 15432 }, saved, 'x')?.id).toBe('pg');
    // 0.0.0.0 takes the port on every address.
    expect(portConflict({ ...tunnel('x'), bindPort: 1080 }, saved, 'x')?.id).toBe('socks');
    expect(portConflict({ ...tunnel('x'), bindHost: 'localhost' }, saved, 'x')?.id).toBe('pg');
  });

  it('ignores the tunnel itself, other addresses and the other side', () => {
    expect(portConflict(tunnel('pg'), saved, 'pg')).toBeNull();
    expect(portConflict({ ...tunnel('x'), bindHost: '198.51.100.5' }, saved, 'x')).toBeNull();
    // Remote listens on the server: a local 8080 does not collide with it.
    expect(portConflict({ ...tunnel('x'), bindPort: 8080 }, saved, 'x')).toBeNull();
  });

  it('compares remote listeners on the same server only', () => {
    const r = { ...tunnel('x'), kind: 'remote' as const, bindPort: 8080 };
    expect(portConflict({ ...r, profileId: 'web' }, saved, 'x')?.id).toBe('rev');
    expect(portConflict({ ...r, profileId: 'db' }, saved, 'x')).toBeNull();
    expect(portConflict({ ...r, profileId: 'web', bindPort: 0 }, saved, 'x')).toBeNull();
  });
});

describe('formatUptime', () => {
  it('reads coarse', () => {
    expect(formatUptime(-5)).toBe('0 с');
    expect(formatUptime(42_000)).toBe('42 с');
    expect(formatUptime(185_000)).toBe('3 мин 5 с');
    expect(formatUptime((2 * 3600 + 4 * 60) * 1000)).toBe('2 ч 4 мин');
    expect(formatUptime(27 * 3600 * 1000)).toBe('1 д 3 ч');
  });
});
