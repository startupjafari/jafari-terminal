import { describe, expect, it } from 'vitest';

import { groupTeamServers, teamSessionStates } from './catalog';
import {
  defaultOsUser,
  parseTeamProfileId,
  rememberOsUser,
  teamEnvironment,
  teamProfileId,
} from './ids';
import { teamServer } from '../../test/fakeTeam';
import { parseServerUrl } from './url';

describe('parseServerUrl', () => {
  it('defaults to https', () => {
    expect(parseServerUrl(' team.example.com ')).toEqual({
      ok: true,
      url: 'https://team.example.com',
    });
    expect(parseServerUrl('https://team.example.com/')).toEqual({
      ok: true,
      url: 'https://team.example.com',
    });
  });

  it('accepts http for loopback only', () => {
    expect(parseServerUrl('http://localhost:8443')).toEqual({
      ok: true,
      url: 'http://localhost:8443',
    });
    expect(parseServerUrl('http://127.0.0.1:8443').ok).toBe(true);
    expect(parseServerUrl('http://[::1]:8443').ok).toBe(true);
    expect(parseServerUrl('http://team.example.com')).toEqual({
      ok: false,
      error: 'team.signIn.url.insecure',
    });
  });

  it('refuses what is not a server address', () => {
    expect(parseServerUrl('')).toEqual({ ok: false, error: 'team.signIn.url.empty' });
    expect(parseServerUrl('team example')).toEqual({ ok: false, error: 'team.signIn.url.invalid' });
    expect(parseServerUrl('ftp://team.example.com').ok).toBe(false);
    expect(parseServerUrl('https://user:pw@team.example.com').ok).toBe(false);
  });
});

describe('team ids', () => {
  it('round-trips a team profile id; an OS user may hold a colon-free name only once split', () => {
    const id = teamProfileId('0b7c', 'deploy');
    expect(id).toBe('team:0b7c:deploy');
    expect(parseTeamProfileId(id)).toEqual({ serverId: '0b7c', osUser: 'deploy' });
    expect(parseTeamProfileId('p12')).toBeNull();
    expect(parseTeamProfileId('team:broken')).toBeNull();
  });

  it('maps the catalog environment onto the app badges', () => {
    expect(teamEnvironment('testing')).toBe('test');
    expect(teamEnvironment('production')).toBe('production');
  });

  it('the default OS user: the only one, else the one picked last if still allowed', () => {
    localStorage.clear();
    const one = teamServer({ id: 'a', osUsers: ['deploy'] });
    const two = teamServer({ id: 'b', osUsers: ['deploy', 'root'] });
    expect(defaultOsUser(one)).toBe('deploy');
    expect(defaultOsUser(two)).toBeNull();
    rememberOsUser('b', 'root');
    expect(defaultOsUser(two)).toBe('root');
    // The right was taken away since.
    expect(defaultOsUser({ ...two, osUsers: ['deploy', 'www'] })).toBeNull();
  });
});

describe('team catalog lists', () => {
  const servers = [
    teamServer({ id: 'web2', name: 'web-2', group: 'Web' }),
    teamServer({ id: 'web1', name: 'web-1', group: 'Web' }),
    teamServer({ id: 'db', name: 'db', group: 'Billing', host: '192.0.2.5' }),
    teamServer({ id: 'lone', name: 'lone' }),
  ];

  it('groups by server group, named groups first, sorted by name', () => {
    expect(groupTeamServers(servers).map((g) => [g.name, g.servers.map((s) => s.id)])).toEqual([
      ['Billing', ['db']],
      ['Web', ['web1', 'web2']],
      [null, ['lone']],
    ]);
  });

  it('filters by name, address, group and OS user', () => {
    const ids = (q: string) =>
      groupTeamServers(servers, q).flatMap((g) => g.servers.map((s) => s.id));
    expect(ids('WEB-1')).toEqual(['web1']);
    expect(ids('192.0.2')).toEqual(['db']);
    expect(ids('billing')).toEqual(['db']);
    expect(ids('deploy')).toHaveLength(4);
    expect(ids('nothing')).toEqual([]);
  });

  it('takes the most telling session state per team server', () => {
    const session = (id: string, server: string | undefined, state: 'connected' | 'error') => ({
      id,
      kind: {
        type: 'ssh' as const,
        profileId: 'x',
        profileName: 'x',
        host: 'h',
        port: 22,
        username: 'u',
        viaJump: false,
        ...(server ? { teamServerId: server } : {}),
      },
      title: 'x',
      state,
      exit: null,
      error: null,
      createdAt: 1,
      revision: 1,
      logging: null,
    });
    expect(
      teamSessionStates({
        a: session('a', 'web1', 'error'),
        b: session('b', 'web1', 'connected'),
        c: session('c', undefined, 'connected'),
      }),
    ).toEqual({ web1: 'connected' });
  });
});
