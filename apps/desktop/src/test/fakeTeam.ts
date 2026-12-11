import type {
  CoreEvent,
  ErrorPayload,
  SessionInfo,
  SudoChoice,
  TeamAccessSummary,
  TeamAdminOpened,
  TeamCatalog,
  TeamLoginInfo,
  TeamPrepareOutcome,
  TeamPreparePlan,
  TeamPrepareStep,
  TeamStatus,
} from '@jafari-terminal/shared-types';
import type {
  AccessRequest,
  AccessRequestInput,
  AccessRequestStatus,
  AccessibleServer,
  GatewayRoute,
  RequestableAccess,
} from '@jafari-terminal/shared-types/team';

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

/** The member's route to a server behind the gateway «gw-1» (recorded, no SFTP). */
export function gatewayRoute(
  server: AccessibleServer,
  over: Partial<GatewayRoute> = {},
): GatewayRoute {
  return {
    serverId: server.id,
    serverName: server.name,
    environment: server.environment,
    access: server.access ?? 'gateway',
    recorded: server.recorded ?? false,
    osUsers: server.osUsers,
    usernames: server.osUsers.map((u) => `${u}%${server.name}`),
    gateways: [{ id: 'gw-id-1', name: 'gw-1', address: 'gw-1.acme.test:2222' }],
    ...over,
  };
}

/** What `team_prepare_plan` answers for a server that can be prepared. */
export function preparePlan(
  sessionId: string,
  server: AccessibleServer,
  over: Partial<TeamPreparePlan> = {},
): TeamPreparePlan {
  return {
    sessionId,
    serverId: server.id,
    serverName: server.name,
    address: `${server.host}:${server.port}`,
    access: server.access ?? 'direct',
    opensshVersion: 'OpenSSH_9.6',
    hostKeyFingerprint: 'SHA256:hostkeyhostkeyhostkey',
    alreadyPrepared: false,
    files: [
      {
        path: '/etc/ssh/jafari-team/user_ca.pub',
        mode: '0644',
        content: 'ssh-ed25519 AAAAC3Nza… acme user CA',
        described: false,
      },
      {
        path: '/etc/ssh/sshd_config.d/50-jafari-team.conf',
        mode: '0600',
        content: 'TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub\n',
        described: false,
      },
      {
        path: '/etc/ssh/jafari-team/revoked.krl',
        mode: '0644',
        content: 'The key revocation list of the space, version 3',
        described: true,
      },
    ],
    commands: ['save the current files', 'arm the 180 s watchdog', 'sshd -t', 'reload sshd'],
    verifyOsUser: server.osUsers[0] ?? null,
    rollbackSecs: 180,
    warnings: [],
    blockers: [],
    ...over,
  };
}

/** How the fake's `team_prepare_apply` ends. */
export type FakePrepareResult =
  | 'ok'
  /** `sshd -t` refused the files: rolled back at `apply`. */
  | 'applyRejected'
  /** The test login failed: `verify` → `rollback` → `failed`. */
  | 'verifyFailed'
  /** The link was lost after the files were written: the server's watchdog rolls back. */
  | 'linkLost';

/** A request in the shape the Team Server returns (own or someone else's). */
export function accessRequest(over: Partial<AccessRequest> & { id: string }): AccessRequest {
  return {
    memberId: 'm1',
    memberLogin: 'alice',
    policyId: 'p-prod',
    policyName: 'Production on request',
    environment: 'production',
    groupId: null,
    principal: 'env-prod',
    durationSecs: 3600,
    reason: 'INC-42: restart the billing worker',
    status: 'pending',
    createdAt: TEAM_NOW - 120,
    expiresAt: TEAM_NOW + 3600,
    decidedByMemberId: null,
    decidedByLogin: null,
    decidedAt: null,
    comment: '',
    grantExpiresAt: null,
    ...over,
  };
}

/** What a member may ask for: production for up to 4 h, or the Billing group for 1 h. */
export function requestableAccess(): RequestableAccess[] {
  return [
    {
      policyId: 'p-prod',
      policyName: 'Production on request',
      environments: ['production'],
      groups: [],
      maxDurationSecs: 4 * 3600,
    },
    {
      policyId: 'p-billing',
      policyName: 'Billing on request',
      environments: [],
      groups: [{ id: 'g-billing', name: 'Billing', principal: 'grp-billing' }],
      maxDurationSecs: 3600,
    },
  ];
}

/** The badge counts the core derives from the lists (`TeamAccessSummary`). */
export function accessSummary(
  mine: AccessRequest[],
  inbox: AccessRequest[],
  nowSecs: number = Date.now() / 1000,
): TeamAccessSummary {
  const grants = mine
    .filter((r) => r.status === 'approved' && (r.grantExpiresAt ?? 0) > nowSecs)
    .map((r) => r.grantExpiresAt!);
  return {
    pendingMine: mine.filter((r) => r.status === 'pending').length,
    awaitingMyDecision: inbox.filter((r) => r.status === 'pending').length,
    activeGrants: grants.length,
    nextGrantEnd: grants.length ? Math.min(...grants) : null,
    checkedAt: TEAM_NOW,
  };
}

export interface FakeTeamOptions {
  status?: TeamStatus;
  servers?: AccessibleServer[];
  /** Access on request (phase 2): what may be asked for, own requests, the inbox. */
  requestable?: RequestableAccess[];
  requests?: AccessRequest[];
  inbox?: AccessRequest[];
  /** `false`: a phase 1 Team Server — every `team_access_*` is `team.access_unsupported`. */
  accessSupported?: boolean;
  /** Phase 3: the member's gateway routes (`TeamCatalog.routes`). */
  routes?: GatewayRoute[];
  /** Phase 3: grants of others in force that this member may end early. */
  granted?: AccessRequest[];
  /** `false`: a phase 2 Team Server — ending a grant is `team.end_grant_unsupported`. */
  endGrantSupported?: boolean;
  /** Core events of the team client (`teamPrepareProgress`); the fake core wires it. */
  emit?: (event: CoreEvent) => void;
  /** The console pass: on (default), switched off by the owner, or a Team Server without it. */
  handoff?: 'on' | 'disabled' | 'unsupported';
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
  let requestable = options.requestable ?? [];
  let mine = [...(options.requests ?? [])];
  let inbox = [...(options.inbox ?? [])];
  let accessSupported = options.accessSupported ?? true;
  let handoff = options.handoff ?? 'on';
  let rid = 1;
  let routes = [...(options.routes ?? [])];
  let granted = [...(options.granted ?? [])];
  let endGrantSupported = options.endGrantSupported ?? true;
  // «Подготовить сервер»: what the plan says, how the login user gets root, how it ends.
  let planPatch: Partial<TeamPreparePlan> = {};
  let prepareRoot: 'root' | 'sudo' = 'sudo';
  let prepareResult: FakePrepareResult = 'ok';
  let prepareGate: Promise<void> | null = null;
  // Lists given up front: the counts the core would have shown with them.
  if (options.requests || options.inbox) status = { ...status, access: accessSummary(mine, inbox) };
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
        return { servers: [...servers], syncedAt, routes: [...routes] } satisfies TeamCatalog;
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
        // The path is the core's decision, from the cached catalog (CLIENT_IPC.md).
        const access = server.access ?? 'direct';
        const via = (a.via as string | undefined) ?? 'auto';
        if (access === 'gateway' && via === 'direct') throw err('team.gateway_only');
        if (access === 'direct' && via === 'gateway') throw err('team.gateway_unavailable');
        const throughGateway = access === 'gateway' || (access === 'both' && via === 'gateway');
        const route = routes.find((r) => r.serverId === server.id);
        // A gateway-only server is never dialled directly: no route, no connection.
        if (throughGateway && !route?.gateways.length) throw err('team.gateway_unavailable');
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
            ...(throughGateway ? { teamGateway: route!.gateways[0]!.name } : {}),
            ...(throughGateway && (route!.recorded || server.recorded)
              ? { teamRecorded: true }
              : {}),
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
      case 'team_access_requestable':
        signedIn();
        return requestable.map((r) => ({ ...r }));
      case 'team_access_requests':
        signedIn();
        return newestFirst(mine);
      case 'team_access_request':
        return createRequest(a.input as AccessRequestInput);
      case 'team_access_cancel': {
        signedIn();
        const r = mine.find((x) => x.id === a.id);
        if (!r) throw err('team.not_found');
        if (r.status !== 'pending') throw err('team.conflict');
        const next = { ...r, status: 'cancelled' as const };
        mine = mine.map((x) => (x.id === r.id ? next : x));
        recount();
        return next;
      }
      case 'team_access_inbox':
        signedIn();
        return newestFirst(inbox.filter((r) => r.status === 'pending'));
      case 'team_access_decide': {
        signedIn();
        const comment = String(a.comment ?? '').trim();
        if ([...comment].length > 500) throw err('validation.invalid', { field: 'comment' });
        const r = inbox.find((x) => x.id === a.id) ?? mine.find((x) => x.id === a.id);
        if (!r) throw err('team.not_found');
        // The Team Server never lets the requester decide their own request.
        if (r.memberId === status.member?.id) throw err('team.forbidden');
        if (r.status !== 'pending') throw err('team.conflict');
        const approve = a.approve === true;
        const decided = decide(r, approve ? 'approved' : 'denied', comment);
        inbox = inbox.filter((x) => x.id !== r.id);
        recount();
        return decided;
      }
      case 'team_access_granted':
        signedIn();
        if (!endGrantSupported) throw err('team.end_grant_unsupported');
        return newestFirst(
          granted.filter(
            (r) => r.status === 'approved' && (r.grantExpiresAt ?? 0) > Date.now() / 1000,
          ),
        );
      case 'team_access_end_grant': {
        signedIn();
        if (!endGrantSupported) throw err('team.end_grant_unsupported');
        const comment = String(a.comment ?? '').trim();
        if ([...comment].length > 500) throw err('validation.invalid', { field: 'comment' });
        const r = granted.find((x) => x.id === a.id) ?? mine.find((x) => x.id === a.id);
        if (!r) throw err('team.not_found');
        // One's own grant is not ended this way (`team_access_cancel` is for own requests).
        if (r.memberId === status.member?.id) throw err('team.forbidden');
        const now = Math.floor(Date.now() / 1000);
        if (r.status !== 'approved' || (r.grantExpiresAt ?? 0) <= now) throw err('team.conflict');
        const ended: AccessRequest = {
          ...r,
          status: 'revoked',
          comment,
          decidedByMemberId: status.member?.id ?? null,
          decidedByLogin: status.member?.login ?? null,
          grantExpiresAt: now,
        };
        granted = granted.map((x) => (x.id === r.id ? ended : x));
        return ended;
      }
      case 'team_prepare_plan':
        return plan(String(a.sessionId), String(a.serverId));
      case 'team_prepare_apply':
        return applyPrepare(a);
      case 'team_open_admin': {
        if (status.mode !== 'team') throw err('team.not_signed_in');
        if (!browserWorks) throw err('team.browser_unavailable');
        const plain = (reason: string): TeamAdminOpened => ({ signedIn: false, reason });
        if (status.state !== 'signedIn') return plain('team.signed_out');
        if (!['owner', 'admin', 'auditor'].includes(status.member?.role ?? ''))
          return plain('team.forbidden');
        if (handoff === 'disabled') return plain('team.handoff_disabled');
        if (handoff === 'unsupported') return plain('team.handoff_unsupported');
        return { signedIn: true, reason: null } satisfies TeamAdminOpened;
      }
      default:
        throw `unknown command ${cmd}`;
    }
  };

  /** `team_prepare_plan`: who may, over which session, for which server. */
  const plan = (sessionId: string, serverId: string): TeamPreparePlan => {
    if (status.mode !== 'team') throw err('team.not_signed_in');
    if (status.state !== 'signedIn') throw err('team.signed_out');
    if (!['owner', 'admin'].includes(status.member?.role ?? '')) throw err('team.forbidden');
    // A team session depends on the very files the preparation replaces.
    if (sessionId.startsWith('team-sess-')) throw err('team.prepare_needs_personal_session');
    const server = servers.find((s) => s.id === serverId);
    if (!server) throw err('team.prepare_unsupported');
    return preparePlan(sessionId, server, planPatch);
  };

  /**
   * `team_prepare_apply`: the core's refusals, then the steps as
   * `teamPrepareProgress` events, one per turn of the event loop, and the end
   * the test chose (`setPrepareResult`).
   */
  const applyPrepare = async (a: Record<string, unknown>): Promise<TeamPrepareOutcome> => {
    const sessionId = String(a.sessionId);
    const serverId = String(a.serverId);
    if (a.confirmed !== true) throw err('team.prepare_not_confirmed');
    const found = plan(sessionId, serverId);
    const step = async (s: TeamPrepareStep) => {
      options.emit?.({ type: 'teamPrepareProgress', progress: { sessionId, serverId, step: s } });
      await new Promise((r) => setTimeout(r, 0));
    };
    const fail = async (e: ErrorPayload, ...steps: TeamPrepareStep[]): Promise<never> => {
      for (const s of [...steps, 'failed' as const]) await step(s);
      throw e;
    };
    await step('check');
    if (found.blockers.length > 0)
      return fail(err('team.prepare_blocked', { blockers: found.blockers }));
    const sudo = (a.sudo ?? { mode: 'none' }) as SudoChoice;
    if (prepareRoot === 'sudo' && sudo.mode === 'none') return fail(err('team.prepare_needs_root'));
    await step('certificate');
    await step('apply');
    if (prepareGate) await prepareGate;
    if (prepareResult === 'applyRejected')
      return fail(
        err('team.prepare_rolled_back', {
          step: 'apply',
          rollback: 'done',
          output:
            'sshd: /etc/ssh/sshd_config.d/50-jafari-team.conf line 1: Bad configuration option',
        }),
        'rollback',
      );
    await step('verify');
    if (prepareResult === 'verifyFailed')
      return fail(
        err('team.prepare_rolled_back', {
          step: 'verify',
          rollback: 'done',
          reason: 'Permission denied (publickey)',
          reasonCode: 'ssh.auth_failed',
        }),
        'rollback',
      );
    if (prepareResult === 'linkLost')
      return fail(err('team.prepare_rolled_back', { step: 'confirm', rollback: 'pending' }));
    await step('confirm');
    await step('done');
    return {
      serverId,
      serverName: found.serverName,
      verifiedAs: found.verifyOsUser ?? 'root',
      ...(found.access === 'gateway' ? { verifiedViaGateway: 'gw-1' } : {}),
      hostCertificateSerial: 41,
      hostCertificateValidBefore: TEAM_NOW + 30 * 86400,
      krlVersion: 3,
    };
  };

  /** What every `team_access_*` checks first, as the core does. */
  const signedIn = () => {
    if (status.mode !== 'team') throw err('team.not_signed_in');
    if (status.state !== 'signedIn') throw err('team.signed_out');
    if (!accessSupported) throw err('team.access_unsupported');
  };

  const newestFirst = (list: AccessRequest[]) =>
    [...list].sort((x, y) => y.createdAt - x.createdAt);

  /** The counts in `TeamStatus.access` follow the lists (the core's `teamStatusChanged`). */
  const recount = () => {
    status = { ...status, access: accessSummary(mine, inbox) };
  };

  const decide = (
    r: AccessRequest,
    to: 'approved' | 'denied',
    comment: string,
    by = status.member ?? { id: 'm-admin', login: 'root' },
  ): AccessRequest => {
    // Grants are read against the real clock (time left, in force or ended).
    const at = Math.floor(Date.now() / 1000);
    return {
      ...r,
      status: to,
      comment,
      decidedByMemberId: by.id,
      decidedByLogin: by.login,
      decidedAt: at,
      grantExpiresAt: to === 'approved' ? at + r.durationSecs : null,
    };
  };

  /** `team_access_request`: the core's form checks, then the Team Server's. */
  const createRequest = (input: AccessRequestInput): AccessRequest => {
    if ((input.environment === null) === (input.groupId === null))
      throw err('validation.invalid', { field: 'environment' });
    const reason = input.reason.trim();
    if (!reason || [...reason].length > 500) throw err('validation.invalid', { field: 'reason' });
    if (input.groupId && input.groupId.length > 128)
      throw err('validation.invalid', { field: 'groupId' });
    signedIn();
    // The policy that offers it and allows the longest stay.
    const offering = requestable.filter((p) =>
      input.environment
        ? p.environments.includes(input.environment)
        : p.groups.some((g) => g.id === input.groupId),
    );
    if (offering.length === 0) throw err('team.no_access');
    const policy = offering.reduce((a, b) => (b.maxDurationSecs > a.maxDurationSecs ? b : a));
    if (input.durationSecs < 300 || input.durationSecs > policy.maxDurationSecs)
      throw err('team.invalid');
    const group = policy.groups.find((g) => g.id === input.groupId);
    const created = accessRequest({
      id: `req-${rid++}`,
      memberId: status.member?.id ?? 'm1',
      memberLogin: status.member?.login ?? 'alice',
      policyId: policy.policyId,
      policyName: policy.policyName,
      environment: input.environment,
      groupId: input.groupId,
      principal: group ? group.principal : `env-${input.environment}`,
      durationSecs: input.durationSecs,
      reason,
      createdAt: TEAM_NOW + rid,
    });
    mine = [created, ...mine];
    recount();
    return created;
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
    /** Access on request: what may be asked for, own requests, the inbox. */
    setRequestable: (list: RequestableAccess[]) => {
      requestable = list;
    },
    setRequests: (list: AccessRequest[]) => {
      mine = [...list];
      recount();
    },
    setInbox: (list: AccessRequest[]) => {
      inbox = [...list];
      recount();
    },
    requests: () => newestFirst(mine),
    inbox: () => newestFirst(inbox),
    /** Phase 3: the gateway routes of the catalog. */
    setRoutes: (list: GatewayRoute[]) => {
      routes = [...list];
    },
    /** Phase 3: grants of others the member may end early. */
    setGranted: (list: AccessRequest[]) => {
      granted = [...list];
    },
    granted: () => newestFirst(granted),
    setEndGrantSupported: (supported: boolean) => {
      endGrantSupported = supported;
    },
    /** «Подготовить сервер»: fields of the plan (`blockers`, `warnings`…). */
    setPreparePlan: (patch: Partial<TeamPreparePlan>) => {
      planPatch = patch;
    },
    /** The session's login user: `root`, or one that needs `sudo`. */
    setPrepareRoot: (as: 'root' | 'sudo') => {
      prepareRoot = as;
    },
    setPrepareResult: (result: FakePrepareResult) => {
      prepareResult = result;
    },
    /** Holds a run after its `apply` step until the returned function is called. */
    holdPrepare: () => {
      let release = () => {};
      prepareGate = new Promise<void>((r) => {
        release = () => {
          prepareGate = null;
          r();
        };
      });
      return release;
    },
    setAccessSupported: (supported: boolean) => {
      accessSupported = supported;
    },
    setHandoff: (mode: 'on' | 'disabled' | 'unsupported') => {
      handoff = mode;
    },
    /**
     * The Team Server moved an own request on (an approver decided, the grant
     * was revoked, it expired undecided). The test then emits
     * `teamAccessChanged`, as the core's background poll would.
     */
    resolveRequest: (
      id: string,
      to: Exclude<AccessRequestStatus, 'pending'>,
      comment = '',
      by = { id: 'm-root', login: 'root' },
    ) => {
      mine = mine.map((r) => {
        if (r.id !== id) return r;
        if (to === 'approved' || to === 'denied') return decide(r, to, comment, by);
        if (to === 'revoked')
          return {
            ...r,
            status: to,
            comment,
            decidedByLogin: by.login,
            grantExpiresAt: Math.floor(Date.now() / 1000),
          };
        return { ...r, status: to };
      });
      recount();
      return status;
    },
    /** `team_login_wait` fails with any code (`team.device_pending`…). */
    rejectWait: (code: string) => {
      settle((w) => w.reject(err(code)));
    },
  };
  return controls;
}

export type FakeTeam = ReturnType<typeof createFakeTeam>;
