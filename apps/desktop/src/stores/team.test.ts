import { emit } from '@tauri-apps/api/event';
import { waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CoreEvent } from '@jafari-terminal/shared-types';

import { describeError } from '../ipc/errors';
import { CORE_EVENT } from '../ipc/events';
import { installFakeCore } from '../test/fakeCore';
import { personalStatus, signedInStatus, teamServer, TEAM_NOW } from '../test/fakeTeam';
import {
  inTeam,
  personalServersBlocked,
  seesCatalog,
  startTeamSync,
  teamConnectBlock,
  teamHealth,
  useTeam,
} from './team';

const reset = () =>
  useTeam.setState({
    status: null,
    catalog: null,
    catalogPhase: 'idle',
    catalogError: null,
    syncing: false,
  });

const called = (core: ReturnType<typeof installFakeCore>, cmd: string) =>
  core.calls.filter((c) => c.cmd === cmd).length;

describe('team store', () => {
  beforeEach(reset);

  it('personal mode: reads the local state and never asks for the catalog', async () => {
    const core = installFakeCore();
    await useTeam.getState().load();
    expect(useTeam.getState().status?.mode).toBe('personal');
    expect(inTeam(useTeam.getState().status)).toBe(false);
    expect(useTeam.getState().catalog).toBeNull();
    expect(core.calls.map((c) => c.cmd)).toEqual(['team_status']);
  });

  it('a core that answers nothing is the personal mode', () => {
    useTeam.getState().setStatus(null);
    expect(useTeam.getState().status).toBeNull();
    expect(inTeam(null)).toBe(false);
    expect(personalServersBlocked(null)).toBe(false);
  });

  it('signed in: loads the cached catalog without a sync', async () => {
    const core = installFakeCore([], {
      team: { status: signedInStatus(), servers: [teamServer({ id: 'web' })] },
    });
    await useTeam.getState().load();
    await waitFor(() => expect(useTeam.getState().catalogPhase).toBe('ready'));
    expect(useTeam.getState().catalog?.servers.map((s) => s.id)).toEqual(['web']);
    expect(core.calls.find((c) => c.cmd === 'team_servers')?.args).toEqual({ refresh: false });
  });

  it('follows teamStatusChanged and teamCatalogChanged', async () => {
    const core = installFakeCore([], { team: { status: signedInStatus(), servers: [] } });
    const stop = startTeamSync();
    await waitFor(() => expect(useTeam.getState().catalogPhase).toBe('ready'));

    core.team.setServers([teamServer({ id: 'db' })]);
    await emit(CORE_EVENT, { type: 'teamCatalogChanged' } satisfies CoreEvent);
    await waitFor(() => expect(useTeam.getState().catalog?.servers).toHaveLength(1));

    // The session ended (401): the catalog is hidden.
    await emit(CORE_EVENT, {
      type: 'teamStatusChanged',
      status: signedInStatus({ state: 'needsSignIn' }),
    } satisfies CoreEvent);
    await waitFor(() => expect(useTeam.getState().status?.state).toBe('needsSignIn'));
    expect(useTeam.getState().catalog).toBeNull();
    expect(seesCatalog(useTeam.getState().status)).toBe(false);

    // Signed in again: read anew.
    const before = called(core, 'team_servers');
    await emit(CORE_EVENT, {
      type: 'teamStatusChanged',
      status: signedInStatus(),
    } satisfies CoreEvent);
    await waitFor(() => expect(called(core, 'team_servers')).toBe(before + 1));
    stop();
  });

  it('a failed refresh keeps the cached list and says why', async () => {
    const core = installFakeCore([], {
      team: { status: signedInStatus(), servers: [teamServer({ id: 'web' })] },
    });
    await useTeam.getState().load();
    await waitFor(() => expect(useTeam.getState().catalog).not.toBeNull());
    core.team.failNext('team_servers', 'team.unreachable');
    await useTeam.getState().loadCatalog(true);
    const s = useTeam.getState();
    expect(s.catalog?.servers).toHaveLength(1);
    expect(s.catalogPhase).toBe('ready');
    expect(s.catalogError?.code).toBe('team.unreachable');
    expect(s.syncing).toBe(false);
  });

  it('logout clears the catalog and returns to the personal mode', async () => {
    installFakeCore([], {
      team: { status: signedInStatus(), servers: [teamServer({ id: 'web' })] },
    });
    await useTeam.getState().load();
    await waitFor(() => expect(useTeam.getState().catalog).not.toBeNull());
    await useTeam.getState().logout();
    expect(useTeam.getState().status?.mode).toBe('personal');
    expect(useTeam.getState().catalog).toBeNull();
  });
});

describe('what the team state means', () => {
  const now = TEAM_NOW;
  const cert = signedInStatus().certificate!;

  it('health: ok, expiring, offline, expired, needs sign-in, pending, disabled', () => {
    expect(teamHealth(signedInStatus(), now)).toBe('ok');
    expect(
      teamHealth(signedInStatus({ certificate: { ...cert, validBefore: now + 60 } }), now),
    ).toBe('expiring');
    expect(teamHealth(signedInStatus({ online: false }), now)).toBe('offline');
    expect(
      teamHealth(
        signedInStatus({ online: false, certificate: { ...cert, state: 'expired' } }),
        now,
      ),
    ).toBe('certExpired');
    expect(teamHealth(signedInStatus({ state: 'needsSignIn' }), now)).toBe('needsSignIn');
    const device = signedInStatus().device!;
    expect(teamHealth(signedInStatus({ device: { ...device, status: 'pending' } }), now)).toBe(
      'pending',
    );
    expect(teamHealth(signedInStatus({ device: { ...device, status: 'disabled' } }), now)).toBe(
      'disabled',
    );
  });

  it('connecting is blocked with the reason of the contract', () => {
    expect(teamConnectBlock(signedInStatus(), now)).toBeNull();
    // Offline with a valid certificate: connecting still works.
    expect(teamConnectBlock(signedInStatus({ online: false }), now)).toBeNull();
    expect(
      teamConnectBlock(
        signedInStatus({ online: false, certificate: { ...cert, state: 'expired' } }),
        now,
      ),
    ).toBe('team.certificate_expired');
    expect(teamConnectBlock(signedInStatus({ online: false, certificate: null }), now)).toBe(
      'team.certificate_unavailable',
    );
    expect(teamConnectBlock(signedInStatus({ state: 'needsSignIn' }), now)).toBe('team.signed_out');
    expect(teamConnectBlock(personalStatus(), now)).toBe('team.not_signed_in');
  });

  it('personal servers are blocked only by a space that forbids them', () => {
    expect(personalServersBlocked(personalStatus())).toBe(false);
    expect(personalServersBlocked(signedInStatus())).toBe(false);
    expect(personalServersBlocked(signedInStatus({ personalServersAllowed: false }))).toBe(true);
    // Still in the space after the session ended.
    expect(
      personalServersBlocked(
        signedInStatus({ state: 'needsSignIn', personalServersAllowed: false }),
      ),
    ).toBe(true);
  });
});

describe('team error texts', () => {
  it('every team.* code of the contract has a Russian text', () => {
    const codes = [
      'keychain_unavailable',
      'invalid_url',
      'insecure_url',
      'api_version',
      'unreachable',
      'tls',
      'server_error',
      'rate_limited',
      'protocol',
      'already_signed_in',
      'login_not_started',
      'login_denied',
      'login_expired',
      'login_cancelled',
      'browser_unavailable',
      'not_signed_in',
      'signed_out',
      'device_pending',
      'device_disabled',
      'device_key_missing',
      'no_access',
      'proof_rejected',
      'forbidden',
      'certificate_expired',
      'certificate_unavailable',
      'server_not_found',
      'os_user_not_allowed',
      'no_host_ca',
      'not_found',
      'invalid',
      'conflict',
    ];
    for (const c of codes) {
      const text = describeError({ code: `team.${c}`, message: 'english for the log' });
      expect(text, c).not.toBe('english for the log');
      expect(text, c).toMatch(/[а-яё]/i);
    }
  });

  it('an unknown team code falls back to the message', () => {
    expect(describeError({ code: 'team.brand_new', message: 'raw' })).toBe('raw');
  });

  it('names the reason a team host was refused', () => {
    const text = describeError({
      code: 'ssh.team_host_untrusted',
      message: 'x',
      details: { reason: 'unknownAuthority' },
    });
    expect(text).toContain('не подтверждён удостоверяющим центром команды');
    expect(text).toContain('не удостоверяющим центром этого пространства');
  });

  it('says exactly that the certificate expired while the Team Server is unreachable', () => {
    expect(describeError({ code: 'team.certificate_expired', message: 'x' })).toBe(
      'Сертификат истёк, а Team Server недоступен — получить новый сейчас нельзя. Подключение заработает, когда сервер команды снова будет на связи.',
    );
  });
});
