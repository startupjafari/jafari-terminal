import type {
  ErrorPayload,
  SessionInfo,
  TeamCatalog,
  TeamLoginInfo,
  TeamStatus,
} from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

/**
 * A stand-in for the core's team client (docs/teams/CLIENT_IPC.md): the same
 * commands, states and error codes, driven by the test instead of a Team
 * Server — `approve()` / `deny()` / `expire()` answer the browser step,
 * `failNext()` makes a command fail once, `set()` moves the state. Part of the
 * fake core (`fakeCore.ts`), so tests and the e2e page drive the team flows
 * through the real IPC layer.
 */

/** All team times are Unix seconds. */
export const TEAM_NOW = 1_800_000_000;

export function personalStatus(over: Partial<TeamStatus> = {}): TeamStatus {
  return {
    mode: 'personal',
    state: 'signedOut',
    available: true,
    unavailableReason: null,
    space: null,
    member: null,
    device: null,
    certificate: null,
    sessionExpiresAt: null,
    personalServersAllowed: true,
    login: null,
    online: null,
    lastSyncAt: null,
    lastError: null,
    pendingEvents: 0,
    openSessions: 0,
    capabilities: { openAdmin: false, approveAccess: false, requestAccess: false },
    access: {
      pendingMine: 0,
      awaitingMyDecision: 0,
      activeGrants: 0,
      nextGrantEnd: null,
      checkedAt: null,
    },
    ...over,
  };
}

/** A member signed in to «Acme» on an approved device with a fresh certificate. */
export function signedInStatus(over: Partial<TeamStatus> = {}): TeamStatus {
  return {
    ...personalStatus(),
    mode: 'team',
    state: 'signedIn',
    space: {
      serverUrl: 'https://team.acme.test',
      spaceId: 'space-1',
      space: 'acme',
      spaceName: 'Acme',
    },
    member: {
      id: 'm1',
      login: 'alice',
      email: 'alice@acme.test',
      displayName: 'Alice Doe',
      role: 'member',
    },
    device: { id: 'd1', name: 'alice-laptop', status: 'active', fingerprint: 'SHA256:devicekey' },
    certificate: {
      serial: 7,
      keyId: 'alice@acme/alice-laptop',
      principals: ['env-prod'],
      validAfter: TEAM_NOW - 60,
      // Far ahead of any clock a test runs on.
      validBefore: 4_000_000_000,
      renewAfter: 3_999_999_000,
      state: 'valid',
    },
    sessionExpiresAt: 4_000_000_000,
    online: true,
    lastSyncAt: TEAM_NOW,
    ...over,
  };
}

export function teamServer(over: Partial<AccessibleServer> & { id: string }): AccessibleServer {
  return {
    name: over.id,
    host: `${over.id}.acme.test`,
    port: 22,
    environment: 'development',
    group: null,
    osUsers: ['deploy'],
    notes: '',
    ...over,
  };
}

export interface FakeTeamOptions {
  status?: TeamStatus;
  servers?: AccessibleServer[];
  /** The browser step approves itself after this many ms (the e2e/dev page). */
  autoApproveMs?: number;
}

/** Returned by `handle` for a command that is not a team command. */
export const NOT_TEAM = Symbol('not a team command');

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/;

export function createFakeTeam(options: FakeTeamOptions = {}) {
  let status = options.status ?? personalStatus();
  let servers = options.servers ?? [];
  let syncedAt: number | null = TEAM_NOW;
  let waiter: { resolve: (s: TeamStatus) => void; reject: (e: ErrorPayload) => void } | null = null;
  let browserWorks = true;
  let sid = 1;
  const failures = new Map<string, ErrorPayload>();

  const err = (code: string, details?: ErrorPayload['details']): ErrorPayload => ({
    code,
    message: code,
    ...(details ? { details } : {}),
  });

  /** What a successful sign-in leaves: the member, the device, a certificate. */
  const finishLogin = (device: 'active' | 'pending' | 'disabled') => {
    const login = status.login;
    const signedIn = signedInStatus({
      space: {
        serverUrl: login?.serverUrl ?? 'https://team.acme.test',
        spaceId: 'space-1',
        space: 'acme',
        spaceName: login?.spaceName ?? 'Acme',
      },
    });
    status = {
      ...signedIn,
      device: { ...signedIn.device!, status: device },
      certificate: device === 'active' ? signedIn.certificate : null,
    };
    return status;
  };

  const settle = (f: (w: NonNullable<typeof waiter>) => void) => {
    const w = waiter;
    waiter = null;
    if (w) f(w);
  };

  const handle = (cmd: string, a: Record<string, unknown>): unknown => {
    if (!cmd.startsWith('team_')) return NOT_TEAM;
    const failure = failures.get(cmd);
    if (failure) {
      failures.delete(cmd);
      throw failure;
    }
    switch (cmd) {
      case 'team_status':
        return status;
      case 'team_login_start': {
        const url = String(a.serverUrl ?? '');
        if (!status.available) throw err('team.keychain_unavailable');
        if (status.mode === 'team' && status.state === 'signedIn')
          throw err('team.already_signed_in');
        if (!/^https?:\/\/[^/\s]+/.test(url)) throw err('team.invalid_url');
        if (url.startsWith('http://') && !LOOPBACK.test(url)) throw err('team.insecure_url');
        const login: TeamLoginInfo = {
          serverUrl: url,
          spaceName: 'Acme',
          verificationUrl: `${url}/device?code=WDJB-MJHT`,
          userCode: 'WDJB-MJHT',
          expiresAt: TEAM_NOW + 600,
          pollIntervalSecs: 5,
        };
        settle((w) => w.reject(err('team.login_cancelled')));
        status = { ...status, state: 'signingIn', login };
        return login;
      }
      case 'team_login_open_browser':
        if (!status.login) throw err('team.login_not_started');
        if (!browserWorks) throw err('team.browser_unavailable');
        return null;
      case 'team_login_wait':
        if (!status.login) throw err('team.login_not_started');
        return new Promise<TeamStatus>((resolve, reject) => {
          waiter = { resolve, reject };
          if (options.autoApproveMs !== undefined)
            setTimeout(() => controls.approve(), options.autoApproveMs);
        });
      case 'team_login_cancel':
        status = {
          ...status,
          state: status.mode === 'team' ? 'needsSignIn' : 'signedOut',
          login: null,
        };
        settle((w) => w.reject(err('team.login_cancelled')));
        return null;
      case 'team_logout':
        status = personalStatus({
          available: status.available,
          unavailableReason: status.unavailableReason,
        });
        servers = [];
        syncedAt = null;
        return status;
      case 'team_servers':
        if (status.mode !== 'team') throw err('team.not_signed_in');
        if (status.state !== 'signedIn') throw err('team.signed_out');
        return { servers: [...servers], syncedAt } satisfies TeamCatalog;
      case 'team_refresh':
        if (status.mode !== 'team') throw err('team.not_signed_in');
        return status;
      case 'team_renew_certificate':
        if (status.mode !== 'team') throw err('team.not_signed_in');
        if (status.certificate)
          status = {
            ...status,
            certificate: { ...status.certificate, serial: status.certificate.serial + 1 },
          };
        return status;
      case 'team_connect': {
        if (status.mode !== 'team') throw err('team.not_signed_in');
        if (status.state !== 'signedIn') throw err('team.signed_out');
        const server = servers.find((s) => s.id === a.serverId);
        if (!server) throw err('team.server_not_found');
        const osUser = String(a.osUser);
        if (!server.osUsers.includes(osUser)) throw err('team.os_user_not_allowed');
        const session: SessionInfo = {
          id: `team-sess-${sid++}`,
          kind: {
            type: 'ssh',
            profileId: `team:${server.id}:${osUser}`,
            profileName: server.name,
            host: server.host,
            port: server.port,
            username: osUser,
            viaJump: false,
            teamServerId: server.id,
          },
          title: server.name,
          state: 'connecting',
          exit: null,
          error: null,
          createdAt: 1,
          revision: 0,
          logging: null,
        };
        status = { ...status, openSessions: status.openSessions + 1 };
        return session;
      }
      default:
        throw `unknown command ${cmd}`;
    }
  };

  const controls = {
    handle,
    status: () => status,
    /** Replaces fields of the state (as a background sync or an administrator would). */
    set: (patch: Partial<TeamStatus>) => {
      status = { ...status, ...patch };
      return status;
    },
    setServers: (list: AccessibleServer[], at: number | null = TEAM_NOW) => {
      servers = list;
      syncedAt = at;
    },
    /** The next call of `cmd` fails with this error (once). */
    failNext: (cmd: string, code: string, details?: ErrorPayload['details']) => {
      failures.set(cmd, err(code, details));
    },
    setBrowserWorks: (works: boolean) => {
      browserWorks = works;
    },
    /** Whether `team_login_wait` is waiting for the browser step. */
    waiting: () => waiter !== null,
    /** The person confirmed the code in the browser. */
    approve: (device: 'active' | 'pending' | 'disabled' = 'active') => {
      const next = finishLogin(device);
      settle((w) => w.resolve(next));
    },
    deny: () => {
      status = { ...status, state: 'signedOut', login: null };
      settle((w) => w.reject(err('team.login_denied')));
    },
    expire: () => {
      status = { ...status, state: 'signedOut', login: null };
      settle((w) => w.reject(err('team.login_expired')));
    },
    /** `team_login_wait` fails with any code (`team.device_pending`…). */
    rejectWait: (code: string) => {
      settle((w) => w.reject(err(code)));
    },
  };
  return controls;
}

export type FakeTeam = ReturnType<typeof createFakeTeam>;
