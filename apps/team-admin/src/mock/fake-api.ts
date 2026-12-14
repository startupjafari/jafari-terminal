import type {
  AuditQuery,
  AuditRecord,
  PresenceEntry,
  Device,
  Member,
  Policy,
  PolicyInput,
  Revocation,
  LocalLoginResponse,
  Role,
  ServerGroup,
  ServerGroupInput,
  TeamServer,
  TeamServerInput,
  WebauthnKey,
  WebauthnLoginChallenge,
} from '@jafari-terminal/shared-types/team';

import type { Outcome, TeamApi } from '../api/types';
import { groupPrincipal, isValidPrincipal } from '../lib/principals';
import { createGatewayMock } from './gateway';
import { clientChallenge } from '../lib/webauthn';
import { createPhase2, privileged, touchesProduction, type Appliers } from './phase2';
import { appendAudit, createSeed, MOCK_TOTP, MOCK_TOTP_SECRET, type MockData } from './seed';
import { paginate } from './paging';
import { caState } from '../lib/ca';
import { agentHealth, type AgentHealth } from '../lib/health';
import { clone, fail } from './util';

/** The server's member sort order (http/admin.rs `role_rank`). */
const ROLE_RANK: Record<Member['role'], number> = { owner: 0, admin: 1, member: 2, auditor: 3 };
/** The server's `agent` sort of the servers table (http/admin.rs `AgentHealth`): worst first, no agent last. */
const AGENT_RANK: Record<AgentHealth, number | null> = {
  krlBehind: 0,
  stale: 1,
  neverSeen: 2,
  error: 3,
  ok: 4,
  notEnrolled: null,
};
/** The server's device sort order (http/admin.rs `device_status_rank`): what needs a decision first. */
const DEVICE_STATUS_RANK: Record<Device['status'], number> = { pending: 0, active: 1, disabled: 2 };

/** Limits of the real server (crates/jafari-team-server). */
const MIN_PASSWORD_LEN = 12;
const MIN_INITIAL_PASSWORD_LEN = 8;
const MIN_SESSION_TTL_SECS = 15 * 60;
const MAX_SESSION_TTL_SECS = 30 * 86_400;
const AUDIT_PAGE_DEFAULT = 100;
const AUDIT_PAGE_MAX = 500;
const ACCOUNT_FREE_FAILURES = 5;
const ENROLL_TOKEN_TTL_SECS = 3600;
/** `admin::FULL_RESET_WINDOW_SECS`: password and TOTP reset within a day = a full reset. */
const FULL_RESET_WINDOW_SECS = 86_400;
const MIN_REQUEST_SECS = 5 * 60;
const MAX_REQUEST_SECS = 7 * 86_400;
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const SESSION_KEY = 'jafari-team-admin.mock.session';
/** `webauthn::MAX_KEYS`. */
const MAX_WEBAUTHN_KEYS = 10;

/** A security key in the mock: what the owner sees plus the credential id. */
interface MockKey extends WebauthnKey {
  credentialId: string;
}

export interface FakeOptions {
  onUnauthorized?: () => void;
  /** Simulated latency; 0 in tests. */
  delayMs?: number;
  /** Clock in Unix seconds (tests pin it). */
  now?: () => number;
  /** Start signed in as this member id (tests); default: the stored mock session. */
  signedInAs?: string | null;
  /** Keep the mock session across reloads (browser only). */
  persistSession?: boolean;
  /** Demo shortcut `?mockAs=<login>`: start signed in as this member. */
  asLogin?: string | null;
  /** Four-eyes at start (`SecuritySettings.fourEyes`); the demo seed has it on. */
  fourEyes?: boolean;
}

export interface FakeTeamApi extends TeamApi {
  /** The in-memory state, for tests and for the mock-mode hint on the sign-in page. */
  readonly data: MockData;
}

/**
 * In-memory implementation of `TeamApi` for `dev:mocked` and component tests.
 * It enforces what the real server enforces from the UI's point of view:
 * the local sign-in steps (initial password → TOTP enrolment → TOTP code,
 * lockout after repeated failures), a session is required, admin calls need
 * owner/admin, only the owner manages owners and admins and saves settings,
 * the auditor reads audit and presence only, offboarding revokes devices and
 * bumps the KRL, every change lands in the audit log under the server's kinds.
 *
 * Not modelled: the CSRF header. It belongs to the HTTP transport and this
 * fake sits above it (see api/http.ts and its tests).
 */
export function createFakeApi(options: FakeOptions = {}): FakeTeamApi {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const delayMs = options.delayMs ?? 180;
  const persist = options.persistSession ?? options.signedInAs === undefined;
  const data = createSeed(now(), { fourEyes: options.fourEyes });

  let sessionMemberId: string | null = null;
  if (options.signedInAs !== undefined) sessionMemberId = options.signedInAs;
  else if (persist) {
    try {
      sessionMemberId = sessionStorage.getItem(SESSION_KEY);
    } catch {
      sessionMemberId = null;
    }
  }

  const setSession = (id: string | null) => {
    sessionMemberId = id;
    if (!persist) return;
    try {
      if (id) sessionStorage.setItem(SESSION_KEY, id);
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Session lives in memory only.
    }
  };

  if (options.asLogin) {
    const member = data.members.find((m) => m.login === options.asLogin && m.active);
    if (member) setSession(member.id);
  }

  const wait = () =>
    delayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();

  const id = (prefix: string) => `${prefix}-${(data.nextId += 1)}`;

  // Phase 3: security keys per member and the open challenges (single use).
  const webauthnKeys: Record<string, MockKey[]> = {};
  const challenges = new Map<string, { memberId: string; purpose: 'login' | 'register' }>();
  const newChallenge = (memberId: string, purpose: 'login' | 'register') => {
    const challenge = `mock-${purpose}-${(data.nextId += 1)}`;
    challenges.set(challenge, { memberId, purpose });
    return challenge;
  };
  /** Takes the challenge a client-data JSON answers; a second use finds nothing. */
  const takeChallenge = (clientDataJSON: string, memberId: string, purpose: string) => {
    const challenge = clientChallenge(clientDataJSON);
    const open = challenge === null ? undefined : challenges.get(challenge);
    if (challenge !== null) challenges.delete(challenge);
    return open?.memberId === memberId && open.purpose === purpose;
  };
  const loginChallenge = (member: Member): WebauthnLoginChallenge => ({
    publicKey: {
      challenge: newChallenge(member.id, 'login'),
      rpId: 'localhost',
      timeout: 300_000,
      userVerification: 'preferred',
      allowCredentials: (webauthnKeys[member.id] ?? []).map((k) => ({
        type: 'public-key',
        id: k.credentialId,
      })),
    },
  });
  const publicKey = ({ credentialId: _, ...key }: MockKey): WebauthnKey => key;

  function current(): Member {
    const member = data.members.find((m) => m.id === sessionMemberId && m.active);
    if (!member) {
      setSession(null);
      options.onUnauthorized?.();
      fail(401, 'unauthorized', 'No session');
    }
    return member;
  }

  function admin(): Member {
    const member = current();
    if (member.role !== 'owner' && member.role !== 'admin') {
      fail(403, 'forbidden', 'administrators only');
    }
    return member;
  }

  function reader(): Member {
    const member = current();
    if (member.role === 'member') fail(403, 'forbidden', 'administrators and auditors only');
    return member;
  }

  function owner(): Member {
    const member = current();
    if (member.role !== 'owner') fail(403, 'forbidden', 'the owner only');
    return member;
  }

  /** Only the owner hands out or manages the roles that can change access for everyone. */
  function mayManage(by: Member, targetRole: Member['role']) {
    if ((targetRole === 'owner' || targetRole === 'admin') && by.role !== 'owner') {
      fail(403, 'forbidden', 'only the owner manages owners and administrators');
    }
  }

  function checkInitialPassword(password: string) {
    if (password.length < MIN_INITIAL_PASSWORD_LEN) {
      fail(400, 'invalid', 'the initial password must be at least 8 characters');
    }
  }

  /** Password check of a sign-in step: counts failures and locks like the server. */
  function checkCredentials(email: string, password: string) {
    const member = data.members.find((m) => m.email.toLowerCase() === email.trim().toLowerCase());
    const cred = member?.active ? data.credentials[member.id] : undefined;
    if (cred && cred.failures >= ACCOUNT_FREE_FAILURES) {
      fail(429, 'rate_limited', 'too many attempts, try again later');
    }
    if (!member || !cred || cred.password !== password) {
      if (cred) cred.failures += 1;
      log(member ?? null, 'member.login.failed', { method: 'local', reason: 'credentials' });
      fail(401, 'unauthorized', 'wrong email, password or code');
    }
    return { member, cred };
  }

  function wrongTotp(member: Member): never {
    const cred = data.credentials[member.id];
    if (cred) cred.failures += 1;
    log(member, 'member.login.failed', { method: 'local', reason: 'totp' });
    fail(401, 'unauthorized', 'wrong email, password or code');
  }

  const actor = (m: Member) => ({ memberId: m.id, memberLogin: m.login });
  const blank = {
    memberId: null,
    memberLogin: null,
    deviceId: null,
    serverId: null,
    serverName: null,
    environment: null,
  } as const;

  function log(
    m: Member | null,
    kind: string,
    details: Record<string, unknown>,
    extra: Partial<AuditRecord> = {},
  ): AuditRecord {
    return appendAudit(data, {
      ...blank,
      ...(m ? actor(m) : {}),
      at: now(),
      source: 'server',
      kind,
      details,
      ...extra,
    });
  }

  function addRevocation(by: Member, kind: Revocation['kind'], target: string, reason: string) {
    data.krlVersion += 1;
    const revocation: Revocation = {
      id: id('r'),
      kind,
      target,
      reason,
      byMemberId: by.id,
      at: now(),
      krlVersion: data.krlVersion,
    };
    data.phase2.krlChangedAt = now();
    data.revocations.push(revocation);
    // The server's kinds: `certificate.revoke`, `device.revoke`, `member.revoke`.
    log(by, `${kind}.revoke`, { target, reason, krlVersion: data.krlVersion });
    // Healthy agents pick the new KRL up at their next poll; in the mock, at once.
    for (const s of data.servers) {
      if (s.agent.enrolled && s.agent.lastSeenAt !== null && now() - s.agent.lastSeenAt < 120) {
        if ((s.agent.krlVersion ?? 0) >= data.krlVersion - 1) s.agent.krlVersion = data.krlVersion;
      }
    }
    return revocation;
  }

  function find<T extends { id: string }>(list: T[], itemId: string, what: string): T {
    const item = list.find((x) => x.id === itemId);
    if (!item) fail(404, 'not_found', `${what} not found`);
    return item;
  }

  function requireText(value: string, field: string) {
    if (!value.trim()) fail(400, 'invalid', `${field} is required`);
  }

  function checkPolicy(policyId: string, input: PolicyInput) {
    requireText(input.name, 'the policy name');
    if (input.subjects.memberIds.some((m) => !data.members.some((x) => x.id === m))) {
      fail(400, 'invalid', 'a listed member does not exist');
    }
    if (input.groupIds.some((g) => !data.groups.some((x) => x.id === g))) {
      fail(400, 'invalid', 'a listed server group does not exist');
    }
    if ((input.approverMemberIds ?? []).some((m) => !data.members.some((x) => x.id === m))) {
      fail(400, 'invalid', 'a listed approver does not exist');
    }
    const max = input.maxRequestSecs ?? 0;
    if (max !== 0 && (max < MIN_REQUEST_SECS || max > MAX_REQUEST_SECS)) {
      fail(
        400,
        'invalid',
        'the longest access request must be between 5 minutes and 7 days (or 0 for the default)',
      );
    }
    if (data.policies.some((p) => p.id !== policyId && p.name === input.name.trim())) {
      fail(409, 'conflict', 'a policy with this name exists');
    }
  }

  function normalizedPolicy(policyId: string, input: PolicyInput): Policy {
    return {
      id: policyId,
      ...input,
      name: input.name.trim(),
      requiresApproval: input.requiresApproval ?? false,
      approverMemberIds: [...new Set(input.approverMemberIds ?? [])],
      maxRequestSecs: input.maxRequestSecs ?? 0,
    };
  }

  function checkServer(serverId: string, input: TeamServerInput) {
    requireText(input.name, 'name');
    requireText(input.host, 'host');
    if (data.servers.some((s) => s.id !== serverId && s.name === input.name)) {
      fail(409, 'conflict', 'a server with this name exists');
    }
    if (input.groupId && !data.groups.some((g) => g.id === input.groupId)) {
      fail(400, 'invalid', 'the group does not exist');
    }
    if (input.osUsers.some((u) => u.principals.includes('break-glass'))) {
      fail(400, 'invalid', '`break-glass` is reserved: enable it with breakGlassUsers');
    }
    const users = [...new Set((input.breakGlassUsers ?? []).map((u) => u.trim()))];
    if (users.some((u) => !LOGIN_RE.test(u))) {
      fail(400, 'invalid', 'a break-glass OS user name is not a valid Unix user name');
    }
    if (users.length > 16) fail(400, 'invalid', 'too many break-glass OS users');
    return users;
  }

  /** What a production server's access depends on (`admin::production_relevant`). */
  const productionRelevant = (s: {
    environment: string;
    osUsers: unknown;
    breakGlassUsers?: string[];
    enforceCertificatesOnly?: boolean;
  }) =>
    JSON.stringify([
      s.environment,
      s.osUsers,
      s.breakGlassUsers ?? [],
      s.enforceCertificatesOnly ?? false,
    ]);

  // ── what the gated calls do once in effect (also run by an approved pending change) ──

  const apply: Appliers = {
    policyCreate(author, input) {
      checkPolicy('', input);
      const policy = normalizedPolicy(id('p'), input);
      data.policies.push(policy);
      log(author, 'policy.create', { policy: policy.name });
      notifyProductionPolicy(author, policy);
      return policy;
    },
    policyUpdate(author, policyId, input) {
      const policy = find(data.policies, policyId, 'Policy');
      checkPolicy(policyId, input);
      Object.assign(policy, normalizedPolicy(policyId, input));
      log(author, 'policy.update', { policy: policy.name, enabled: policy.enabled });
      notifyProductionPolicy(author, policy);
      return policy;
    },
    serverUpdate(author, serverId, input) {
      const server = find(data.servers, serverId, 'Server');
      const breakGlassUsers = checkServer(serverId, input);
      const enforcementChanged =
        (server.enforceCertificatesOnly ?? false) !== (input.enforceCertificatesOnly ?? false);
      Object.assign(server, {
        ...input,
        enforceCertificatesOnly: input.enforceCertificatesOnly ?? false,
        breakGlassUsers,
      });
      // An agent in touch answers at its next poll; in the mock, at once. It
      // never locks the other logins out before it saw a certificate login.
      if (enforcementChanged && server.agent.enrolled && server.agent.lastSeenAt !== null) {
        server.agent.enforcement = server.enforceCertificatesOnly
          ? 'pending: no accepted login with a team certificate seen since the last change of the CA keys or principals files'
          : 'off';
        server.agent.enforcementAt = now();
      }
      log(
        author,
        'server.update',
        {
          host: server.host,
          enforceCertificatesOnly: server.enforceCertificatesOnly,
          breakGlassUsers: server.breakGlassUsers,
        },
        { serverId, serverName: server.name, environment: server.environment },
      );
      return server;
    },
    memberRole(author, memberId, role) {
      const member = find(data.members, memberId, 'member');
      mayManage(author, member.role);
      mayManage(author, role);
      const previousRole = member.role;
      member.role = role;
      log(author, 'member.update', {
        role,
        previousRole,
        displayName: member.displayName,
        target: member.login,
      });
      return member;
    },
    credentialsReset(author, memberId, password, resetTotp) {
      const member = find(data.members, memberId, 'member');
      mayManage(author, member.role);
      const full = isFullReset(member, password !== null, resetTotp);
      const cred = (data.credentials[member.id] ??= {
        password: '',
        mustChangePassword: true,
        totpConfirmed: false,
        failures: 0,
      });
      const marks = (data.phase2.resets[member.id] ??= { passwordAt: null, totpAt: null });
      if (password !== null) {
        cred.password = password;
        cred.mustChangePassword = true;
        marks.passwordAt = now();
      }
      let keysRemoved = 0;
      if (resetTotp) {
        cred.totpConfirmed = false;
        marks.totpAt = now();
        // Security keys are the same second factor: the reset removes them.
        keysRemoved = webauthnKeys[member.id]?.length ?? 0;
        delete webauthnKeys[member.id];
        if (keysRemoved > 0) {
          log(author, 'member.webauthn.reset', { target: member.login, keysRemoved });
        }
      }
      cred.failures = 0;
      // Whatever was reset, nobody stays signed in on the old credentials.
      if (sessionMemberId === member.id) setSession(null);
      const details = { password: password !== null, totp: resetTotp, full };
      const record = log(author, 'member.credentials.reset', {
        target: member.login,
        ...details,
        webauthnKeysRemoved: keysRemoved,
      });
      phase2.raise(
        'member.credentials.reset',
        full ? 'critical' : 'warning',
        full
          ? `${author.login} reset BOTH the password and the second factor of ${member.login}`
          : `${author.login} reset credentials of ${member.login}`,
        {
          memberId: member.id,
          details: { by: author.login, byMemberId: author.id, reset: details },
          auditSeq: record.seq,
        },
      );
      return member;
    },
  };

  /** `admin::is_full_reset`: both factors now, or the other one within a day. */
  function isFullReset(member: Member, password: boolean, totp: boolean): boolean {
    const marks = data.phase2.resets[member.id];
    const recent = (t: number | null | undefined) =>
      t !== null && t !== undefined && now() - t < FULL_RESET_WINDOW_SECS;
    const totpConfirmed = data.credentials[member.id]?.totpConfirmed ?? false;
    return (
      (password && (totp || !totpConfirmed || recent(marks?.totpAt))) ||
      (totp && recent(marks?.passwordAt))
    );
  }

  /** «Production access granted» for a standing policy (just-in-time ones when approved). */
  function notifyProductionPolicy(author: Member, policy: Policy) {
    if (policy.requiresApproval || !touchesProduction(data, policy)) return;
    phase2.raise(
      'access.production_granted',
      'warning',
      `Policy \`${policy.name}\` grants production access (saved by ${author.login})`,
      {
        memberId: author.id,
        details: {
          policyId: policy.id,
          policy: policy.name,
          subjects: policy.subjects,
          standing: true,
        },
      },
    );
  }

  const fourEyes = () => data.phase2.security.fourEyes;
  const applied = <T>(value: T): Outcome<T> => ({ status: 'applied', value });

  /** Four-eyes for policies: creating or changing one that reaches production waits. */
  function policyChange(by: Member, policyId: string | null, input: PolicyInput) {
    if (policyId) find(data.policies, policyId, 'Policy');
    if (fourEyes()) {
      checkPolicy(policyId ?? '', input);
      const candidate = normalizedPolicy(policyId ?? 'candidate', input);
      if (touchesProduction(data, candidate)) {
        const name = candidate.name;
        return policyId
          ? phase2.propose(
              by,
              'policy.update',
              `policy ${name}: change (grants production)`,
              policyId,
              { kind: 'policy.update', id: policyId, input },
              { ...input },
            )
          : phase2.propose(
              by,
              'policy.create',
              `policy ${name}: create (grants production)`,
              null,
              { kind: 'policy.create', input },
              { ...input },
            );
      }
    }
    return applied(
      policyId ? apply.policyUpdate(by, policyId, input) : apply.policyCreate(by, input),
    );
  }

  const phase2 = createPhase2({
    data,
    now,
    id: (prefix) => id(prefix),
    current: () => current(),
    admin: () => admin(),
    reader: () => reader(),
    owner: () => owner(),
    log: (m, kind, details, extra) => log(m, kind, details, extra),
    addRevocation: (by, kind, target, reason) => addRevocation(by, kind, target, reason),
    apply,
  });
  const phase2Api = Object.fromEntries(
    Object.entries(phase2.api).map(([name, fn]) => [
      name,
      async (...args: unknown[]) => {
        await wait();
        return clone(await (fn as (...a: unknown[]) => Promise<unknown>)(...args));
      },
    ]),
  ) as typeof phase2.api;

  const gatewayApi = createGatewayMock(
    {
      data,
      now,
      admin: () => admin(),
      reader: () => reader(),
      owner: () => owner(),
      log: (m, kind, details, extra) => log(m, kind, details, extra),
    },
    wait,
  );

  /** `ServerGroupInput` → name and principal, as the server validates them. */
  function checkedGroup(groupId: string, input: ServerGroupInput) {
    const name = input.name.trim();
    requireText(name, 'the group name');
    const principal = input.principal?.trim() || groupPrincipal(name);
    if (!principal.startsWith('grp-') || principal.length < 5 || !isValidPrincipal(principal)) {
      fail(
        400,
        'invalid',
        'the group principal must look like `grp-billing` (letters, digits, `-`, `_`, `.`)',
      );
    }
    for (const other of data.groups) {
      if (other.id === groupId) continue;
      if (other.name === name) fail(409, 'conflict', 'a group with this name exists');
      if (other.principal === principal) {
        fail(409, 'conflict', 'a group with this principal exists');
      }
    }
    return { name, principal };
  }

  const call = async <T>(fn: () => T): Promise<T> => {
    await wait();
    return clone(fn());
  };

  return {
    data,

    meta: () =>
      call(() => ({
        apiVersion: 1,
        serverVersion: '1.0.0',
        spaceId: data.space.id,
        space: data.space.slug,
        spaceName: data.settings.spaceName,
        oidcEnabled: data.settings.oidc !== null,
        localLoginEnabled: true,
      })),

    me: () =>
      call(() => {
        const member = current();
        return {
          member,
          sessionId: `sess-${member.login}`,
          sessionExpiresAt: now() + data.settings.sessionTtlSecs,
          personalServersAllowed: data.settings.personalServersAllowed,
        };
      }),

    loginLocal: (req) =>
      call(() => {
        const { member, cred } = checkCredentials(req.email, req.password);
        const answer = (status: LocalLoginResponse['status']): LocalLoginResponse => ({
          status,
          totpEnrollment: null,
          csrfToken: null,
        });
        if (cred.mustChangePassword) return answer('password_change_required');
        const code = req.totp?.trim() || null;
        if (!cred.totpConfirmed && !code) {
          return {
            ...answer('totp_enroll_required'),
            totpEnrollment: {
              secret: MOCK_TOTP_SECRET,
              otpauthUrl: `otpauth://totp/${encodeURIComponent(data.settings.spaceName)}:${encodeURIComponent(member.email)}?secret=${MOCK_TOTP_SECRET}&issuer=${encodeURIComponent(data.settings.spaceName)}`,
            },
          };
        }
        if (!code) {
          const keys = webauthnKeys[member.id] ?? [];
          return keys.length > 0
            ? { ...answer('totp_required'), webauthn: loginChallenge(member) }
            : answer('totp_required');
        }
        if (code !== MOCK_TOTP) wrongTotp(member);
        if (!cred.totpConfirmed) {
          cred.totpConfirmed = true;
          log(member, 'member.totp.enroll', {});
        }
        cred.failures = 0;
        // The console never approves a pending Terminal/CLI login (that is the
        // server-rendered `/login` page), so the mock only opens a web session.
        member.lastSeenAt = now();
        log(member, 'member.login', { method: 'local', client: 'web' });
        setSession(member.id);
        return { ...answer('ok'), csrfToken: `mock-csrf-${member.login}` };
      }),

    changeLocalPassword: (req) =>
      call(() => {
        if (req.newPassword.length < MIN_PASSWORD_LEN) {
          fail(400, 'invalid', 'the password must be at least 12 characters');
        }
        if (req.newPassword === req.currentPassword) {
          fail(400, 'invalid', 'the new password must differ from the current one');
        }
        const { member, cred } = checkCredentials(req.email, req.currentPassword);
        if (cred.totpConfirmed) {
          const code = req.totp?.trim();
          if (!code) fail(400, 'invalid', 'the authenticator code is required');
          if (code !== MOCK_TOTP) wrongTotp(member);
        }
        cred.password = req.newPassword;
        cred.mustChangePassword = false;
        cred.failures = 0;
        // Whoever knew the old password loses every session opened with it.
        if (sessionMemberId === member.id) setSession(null);
        log(member, 'member.password.change', {});
      }),

    logout: () =>
      call(() => {
        const member = current();
        log(member, 'member.logout', {});
        setSession(null);
      }),

    trust: () =>
      call(() => {
        current();
        // A retired CA is trusted nowhere.
        const trusted = data.cas.filter((c) => c.state !== 'retired');
        return {
          hostCas: trusted.filter((c) => c.kind === 'host').map((c) => c.publicKey),
          userCas: trusted.filter((c) => c.kind === 'user').map((c) => c.publicKey),
          krlVersion: data.krlVersion,
        };
      }),

    myDevices: () =>
      call(() => {
        const member = current();
        return data.devices.filter((d) => d.memberId === member.id);
      }),
    pageMyDevices: (query) =>
      call(() => {
        const member = current();
        const own = data.devices.filter((d) => d.memberId === member.id);
        return paginate(own, query, {
          filter: (d) => !query.status || d.status === query.status,
          search: (d) => [d.name, d.platform, d.fingerprint],
          sorts: {
            name: (d) => d.name,
            status: (d) => DEVICE_STATUS_RANK[d.status],
            cert: (d) => d.lastCertificateAt,
          },
          tags: (d, add) => add(d.status),
        });
      }),

    loginWebauthn: (req) =>
      call(() => {
        const member = data.members.find(
          (m) => m.active && m.email.toLowerCase() === req.email.trim().toLowerCase(),
        );
        const cred = member ? data.credentials[member.id] : undefined;
        if (!member || !cred) fail(401, 'unauthorized', 'wrong email, password or code');
        if (cred.failures >= ACCOUNT_FREE_FAILURES) {
          fail(429, 'rate_limited', 'too many attempts, try again later');
        }
        const fresh = takeChallenge(req.credential.response.clientDataJSON, member.id, 'login');
        const key = (webauthnKeys[member.id] ?? []).find(
          (k) => k.credentialId === req.credential.id,
        );
        if (!fresh || !key) {
          cred.failures += 1;
          log(member, 'member.login.failed', { method: 'local', reason: 'webauthn' });
          fail(401, 'unauthorized', 'wrong email, password or code');
        }
        key.lastUsedAt = now();
        cred.failures = 0;
        member.lastSeenAt = now();
        log(member, 'member.login', { method: 'local', factor: 'webauthn', client: 'web' });
        setSession(member.id);
        return {
          status: 'ok' as const,
          totpEnrollment: null,
          csrfToken: `mock-csrf-${member.login}`,
        };
      }),

    myWebauthnKeys: () => call(() => (webauthnKeys[current().id] ?? []).map(publicKey)),
    pageMyWebauthnKeys: (query) =>
      call(() =>
        paginate((webauthnKeys[current().id] ?? []).map(publicKey), query, {
          search: (k) => [k.name, k.algorithm],
          sorts: { name: (k) => k.name, added: (k) => k.createdAt, used: (k) => k.lastUsedAt },
          tags: (k, add) => {
            add('verified', k.userVerified);
            add('never', k.lastUsedAt === null);
          },
        }),
      ),

    startWebauthnRegistration: (totp) =>
      call(() => {
        const member = current();
        if (!data.credentials[member.id]?.totpConfirmed) {
          fail(409, 'conflict', 'set up the authenticator app first');
        }
        if ((webauthnKeys[member.id]?.length ?? 0) >= MAX_WEBAUTHN_KEYS) {
          fail(409, 'conflict', `at most ${MAX_WEBAUTHN_KEYS} security keys: remove one first`);
        }
        if (totp.trim() !== MOCK_TOTP) {
          fail(400, 'invalid', 'the authenticator code is wrong or was used already');
        }
        return {
          publicKey: {
            challenge: newChallenge(member.id, 'register'),
            rp: { id: 'localhost', name: data.settings.spaceName },
            user: { id: member.id, name: member.email, displayName: member.displayName },
            pubKeyCredParams: [
              { type: 'public-key', alg: -8 },
              { type: 'public-key', alg: -7 },
            ],
            timeout: 300_000,
            attestation: 'none',
            authenticatorSelection: {
              userVerification: 'preferred',
              residentKey: 'discouraged',
              requireResidentKey: false,
            },
            excludeCredentials: (webauthnKeys[member.id] ?? []).map((k) => ({
              type: 'public-key',
              id: k.credentialId,
            })),
          },
        };
      }),

    finishWebauthnRegistration: (req) =>
      call(() => {
        const member = current();
        const name = req.name.trim();
        if (!name || name.length > 64) fail(400, 'invalid', 'name the key: 1-64 characters');
        if (!takeChallenge(req.credential.response.clientDataJSON, member.id, 'register')) {
          fail(400, 'invalid', 'the registration expired or was finished already: start again');
        }
        const keys = (webauthnKeys[member.id] ??= []);
        if (keys.some((k) => k.credentialId === req.credential.id)) {
          fail(409, 'conflict', 'this key is registered already');
        }
        const key: MockKey = {
          id: id('wk'),
          credentialId: req.credential.id,
          name,
          algorithm: 'ES256',
          userVerified: true,
          createdAt: now(),
          lastUsedAt: null,
        };
        keys.push(key);
        log(member, 'member.webauthn.register', { keyId: key.id, name, algorithm: 'ES256' });
        return publicKey(key);
      }),

    removeWebauthnKey: (keyId) =>
      call(() => {
        const member = current();
        const keys = webauthnKeys[member.id] ?? [];
        const key = find(keys, keyId, 'security key');
        webauthnKeys[member.id] = keys.filter((k) => k !== key);
        log(member, 'member.webauthn.remove', { keyId: key.id, name: key.name });
      }),

    listMembers: () => call(() => (admin(), data.members)),
    pageMembers: (query) =>
      call(() => {
        admin();
        const isPrivileged = (m: Member) => m.role === 'owner' || m.role === 'admin';
        return paginate(data.members, query, {
          filter: (m) =>
            (!query.role || m.role === query.role) &&
            (query.active == null || m.active === query.active),
          search: (m) => [m.login, m.email, m.displayName, ...m.idpGroups],
          sorts: {
            name: (m) => m.displayName,
            role: (m) => ROLE_RANK[m.role],
            status: (m) => m.active,
            seen: (m) => m.lastSeenAt,
          },
          tags: (m, add) => {
            add(m.active ? 'active' : 'inactive');
            add('privileged', m.active && isPrivileged(m));
            add('owner', m.active && m.role === 'owner');
            add('never', m.active && m.lastSeenAt === null);
          },
        });
      }),

    createMember: (input) =>
      call(() => {
        const by = admin();
        mayManage(by, input.role);
        const login = input.login.trim();
        if (!LOGIN_RE.test(login)) {
          fail(400, 'invalid', 'the login must be 1–32 lowercase letters, digits, `-`, `_` or `.`');
        }
        const email = input.email.trim();
        if (!email.includes('@') || /\s/.test(email)) {
          fail(400, 'invalid', 'the email is not an email address');
        }
        if (input.initialPassword) checkInitialPassword(input.initialPassword);
        if (data.members.some((m) => m.login === login)) {
          fail(409, 'conflict', 'this login is taken');
        }
        if (data.members.some((m) => m.email.toLowerCase() === email.toLowerCase())) {
          fail(409, 'conflict', 'a member with this email exists');
        }
        const member: Member = {
          id: id('m'),
          login,
          email,
          displayName: input.displayName.trim() || login,
          role: input.role,
          active: true,
          idpGroups: [],
          createdAt: now(),
          lastSeenAt: null,
        };
        data.members.push(member);
        if (input.initialPassword) {
          data.credentials[member.id] = {
            password: input.initialPassword,
            mustChangePassword: true,
            totpConfirmed: false,
            failures: 0,
          };
        }
        log(by, 'member.create', {
          login: member.login,
          role: member.role,
          local: Boolean(input.initialPassword),
        });
        return member;
      }),

    patchMember: (memberId, patch) =>
      call(() => {
        const by = admin();
        const member = find(data.members, memberId, 'member');
        mayManage(by, member.role);
        const myself = member.id === by.id;
        const before = { role: member.role, active: member.active };
        const role = patch.role != null && patch.role !== member.role ? patch.role : null;
        const active = patch.active != null && patch.active !== member.active ? patch.active : null;
        if (role) {
          mayManage(by, role);
          if (myself) fail(403, 'forbidden', 'you cannot change your own role');
          // Four-eyes (T3): a new administrator can change access for everyone.
          if (fourEyes() && privileged(role)) {
            if (patch.displayName != null || patch.active != null) {
              fail(
                400,
                'invalid',
                'with four-eyes on, a role change to admin or owner is sent on its own',
              );
            }
            return phase2.propose(
              by,
              'member.role',
              `member ${member.login}: role ${member.role} -> ${role}`,
              member.id,
              { kind: 'member.role', id: member.id, role },
              { memberId: member.id, login: member.login, role, previousRole: member.role },
            );
          }
        }
        if (active !== null && myself) fail(403, 'forbidden', 'you cannot deactivate yourself');
        const owners = data.members.filter((m) => m.role === 'owner' && m.active);
        const losesOwner =
          before.role === 'owner' &&
          before.active &&
          ((role !== null && role !== 'owner') || active === false);
        if (losesOwner && owners.length <= 1) {
          fail(409, 'conflict', 'the space must keep at least one active owner');
        }
        if (
          active === false &&
          fourEyes() &&
          privileged(member.role) &&
          data.members.filter((m) => m.active && privileged(m.role)).length <= 2
        ) {
          fail(409, 'conflict', 'with four-eyes on, the space must keep two active administrators');
        }
        const renamed = patch.displayName != null && patch.displayName !== member.displayName;
        if (patch.displayName != null) member.displayName = patch.displayName;
        if (role) member.role = role as Role;
        if (renamed || role) {
          log(by, 'member.update', {
            role: member.role,
            previousRole: before.role,
            displayName: member.displayName,
            target: member.login,
          });
        }
        if (active === false) {
          member.active = false;
          log(by, 'member.deactivate', { target: member.login });
          addRevocation(by, 'member', member.id, 'member deactivated');
          for (const d of data.devices) if (d.memberId === member.id) d.status = 'disabled';
          data.presence = data.presence.filter((p) => p.memberId !== member.id);
        } else if (active === true) {
          member.active = true;
          log(by, 'member.activate', { target: member.login });
        }
        return applied(member);
      }),

    resetMemberCredentials: (memberId, req) =>
      call(() => {
        const by = admin();
        const resetTotp = req.resetTotp ?? false;
        if (!req.initialPassword && !resetTotp) {
          fail(
            400,
            'invalid',
            'nothing to reset: give an initial password, set resetTotp, or both',
          );
        }
        if (req.initialPassword) checkInitialPassword(req.initialPassword);
        const member = find(data.members, memberId, 'member');
        mayManage(by, member.role);
        if (member.id === by.id) {
          fail(
            403,
            'forbidden',
            'you cannot reset your own credentials here; change your password instead',
          );
        }
        const password = req.initialPassword ? req.initialPassword : null;
        const full = isFullReset(member, password !== null, resetTotp);
        // Four-eyes (T3): one administrator alone must not walk into another
        // administrator's account, or fully into anybody's.
        if (fourEyes() && (privileged(member.role) || full)) {
          const what =
            password && resetTotp
              ? 'password and second factor'
              : password
                ? 'password'
                : 'second factor';
          return phase2.propose(
            by,
            'member.credentials.reset',
            `member ${member.login}: reset ${what}`,
            member.id,
            { kind: 'member.credentials.reset', id: member.id, password, resetTotp },
            {
              memberId: member.id,
              login: member.login,
              password: password !== null,
              totp: resetTotp,
              full,
            },
          );
        }
        return applied(apply.credentialsReset(by, member.id, password, resetTotp));
      }),

    listDevices: () => call(() => (admin(), data.devices)),
    pageDevices: (query) =>
      call(() => {
        admin();
        // `memberId` narrows the list itself (counts included), like the server.
        const rows = query.memberId
          ? data.devices.filter((d) => d.memberId === query.memberId)
          : data.devices;
        const owner = (d: Device) => data.members.find((m) => m.id === d.memberId);
        return paginate(rows, query, {
          filter: (d) => !query.status || d.status === query.status,
          search: (d) => [
            d.name,
            d.platform,
            d.fingerprint,
            owner(d)?.login,
            owner(d)?.displayName,
          ],
          sorts: {
            name: (d) => d.name,
            member: (d) => owner(d)?.displayName ?? d.memberId,
            status: (d) => DEVICE_STATUS_RANK[d.status],
            cert: (d) => d.lastCertificateAt,
          },
          tags: (d, add) => add(d.status),
        });
      }),

    approveDevice: (deviceId) =>
      call(() => {
        const by = admin();
        const device: Device = find(data.devices, deviceId, 'device');
        // Idempotent for an active device; a disabled key is revoked for good.
        if (device.status === 'active') return device;
        if (device.status === 'disabled') {
          fail(
            409,
            'conflict',
            'a disabled device cannot be approved; the member registers a new key',
          );
        }
        device.status = 'active';
        log(by, 'device.approve', { name: device.name }, { deviceId });
        return device;
      }),

    disableDevice: (deviceId) =>
      call(() => {
        const by = admin();
        const device: Device = find(data.devices, deviceId, 'device');
        if (device.status === 'disabled') return device;
        device.status = 'disabled';
        addRevocation(by, 'device', device.id, 'device disabled');
        const holder = data.members.find((m) => m.id === device.memberId);
        data.presence = data.presence.filter(
          (p) => !(p.memberId === holder?.id && p.deviceName === device.name),
        );
        return device;
      }),

    listGroups: () => call(() => (admin(), data.groups)),
    pageGroups: (query) =>
      call(() => {
        admin();
        const { groups, servers, policies } = data;
        const grouped = servers.filter((s) => groups.some((g) => g.id === s.groupId)).length;
        const rows = groups.map((g) => ({
          ...g,
          servers: servers.filter((s) => s.groupId === g.id).length,
          policies: policies.filter((p) => p.groupIds.includes(g.id)).length,
        }));
        return paginate(rows, query, {
          search: (g) => [g.name, g.principal],
          sorts: {
            name: (g) => g.name,
            principal: (g) => g.principal,
            servers: (g) => g.servers,
            policies: (g) => g.policies,
          },
          counts: {
            servers: servers.length,
            grouped,
            ungrouped: servers.length - grouped,
            policies: policies.length,
            policiesWithGroups: policies.filter((p) => p.groupIds.length > 0).length,
          },
        });
      }),

    createGroup: (input) =>
      call(() => {
        const by = admin();
        const group: ServerGroup = { id: id('g'), ...checkedGroup('', input) };
        data.groups.push(group);
        log(by, 'group.create', { name: group.name, principal: group.principal });
        return group;
      }),

    updateGroup: (groupId, input) =>
      call(() => {
        const by = admin();
        const group = find(data.groups, groupId, 'group');
        const next = checkedGroup(groupId, input);
        // Servers list principals by value: renaming one under them would cut access.
        if (
          next.principal !== group.principal &&
          data.servers.some((s) => s.osUsers.some((u) => u.principals.includes(group.principal)))
        ) {
          fail(409, 'conflict', "servers still use this group's principal; update them first");
        }
        Object.assign(group, next);
        log(by, 'group.update', { name: group.name, principal: group.principal });
        return group;
      }),

    deleteGroup: (groupId) =>
      call(() => {
        const by = admin();
        const group = find(data.groups, groupId, 'group');
        if (data.servers.some((s) => s.groupId === groupId)) {
          fail(409, 'conflict', 'servers still belong to this group');
        }
        if (data.policies.some((p) => p.groupIds.includes(groupId))) {
          fail(409, 'conflict', 'policies still grant this group');
        }
        data.groups = data.groups.filter((g) => g.id !== groupId);
        log(by, 'group.delete', { name: group.name });
      }),

    listServers: () => call(() => (admin(), data.servers.map(phase2.agentView))),
    pageServers: (query) =>
      call(() => {
        admin();
        const groupName = (s: TeamServer) => data.groups.find((g) => g.id === s.groupId)?.name;
        return paginate(data.servers.map(phase2.agentView), query, {
          filter: (s) =>
            (!query.environment || s.environment === query.environment) &&
            (!query.id || s.id === query.id),
          search: (s) => [s.name, s.host, s.notes, ...s.osUsers.map((u) => u.user), groupName(s)],
          sorts: {
            name: (s) => s.name,
            access: (s) => groupName(s) ?? null,
            agent: (s) => AGENT_RANK[agentHealth(s)],
          },
          tags: (s, add) => {
            const health = agentHealth(s);
            add('production', s.environment === 'production');
            add(health === 'notEnrolled' ? 'noAgent' : 'enrolled');
            if (health !== 'notEnrolled') add(health === 'ok' ? 'healthy' : 'attention');
          },
        });
      }),

    createServer: (input) =>
      call(() => {
        const by = admin();
        const breakGlassUsers = checkServer('', input);
        const server: TeamServer = {
          id: id('s'),
          ...input,
          enforceCertificatesOnly: input.enforceCertificatesOnly ?? false,
          breakGlassUsers,
          agent: {
            enrolled: false,
            lastSeenAt: null,
            krlVersion: null,
            sshdVersion: null,
            hostCertificate: false,
            lastError: '',
            appliedConfigVersion: null,
            expectedConfigVersion: null,
            sshdOk: true,
            agentVersion: '',
            enforcement: '',
          },
          createdAt: now(),
        };
        data.servers.push(server);
        log(
          by,
          'server.create',
          { host: server.host },
          { serverId: server.id, serverName: server.name, environment: server.environment },
        );
        return phase2.agentView(server);
      }),

    updateServer: (serverId, input) =>
      call(() => {
        const by = admin();
        const before = find(data.servers, serverId, 'Server');
        if (fourEyes()) {
          // Four-eyes (T3): who gets into a production server is not one person's decision.
          const breakGlassUsers = checkServer(serverId, input);
          const after = { ...input, breakGlassUsers };
          const production =
            before.environment === 'production' || input.environment === 'production';
          if (production && productionRelevant(before) !== productionRelevant(after)) {
            return phase2.propose(
              by,
              'server.update',
              `server ${before.name}: access to a production server`,
              before.id,
              { kind: 'server.update', id: before.id, input },
              { ...input },
            );
          }
        }
        return applied(phase2.agentView(apply.serverUpdate(by, serverId, input)));
      }),

    deleteServer: (serverId) =>
      call(() => {
        const by = admin();
        const server = find(data.servers, serverId, 'Server');
        data.servers = data.servers.filter((s) => s.id !== serverId);
        data.presence = data.presence.filter((p) => p.serverId !== serverId);
        log(
          by,
          'server.delete',
          { host: server.host },
          { serverName: server.name, environment: server.environment },
        );
      }),

    enrollServer: (serverId) =>
      call(() => {
        const by = admin();
        const server = find(data.servers, serverId, 'Server');
        const token = `jte_${id('tok').replace('tok-', '')}_${Math.random().toString(36).slice(2, 14)}`;
        log(
          by,
          'agent.enroll_token.create',
          { expiresAt: now() + ENROLL_TOKEN_TTL_SECS, reEnrolment: server.agent.enrolled },
          { serverId, serverName: server.name, environment: server.environment },
        );
        return {
          token,
          expiresAt: now() + ENROLL_TOKEN_TTL_SECS,
          // The server's default template since phase 2: the token goes to the
          // agent on standard input, never on a command line (`ps`, shell history).
          installCommand: [
            `sudo jafari-team-agent enroll --server ${data.space.publicUrl} --token-stdin <<'JAFARI_TEAM_TOKEN'`,
            token,
            'JAFARI_TEAM_TOKEN',
            'sudo systemctl enable --now jafari-team-agent',
          ].join('\n'),
        };
      }),

    listPolicies: () => call(() => (admin(), data.policies)),
    pagePolicies: (query) =>
      call(() => {
        admin();
        const login = (id: string) => data.members.find((m) => m.id === id)?.login ?? id;
        const group = (id: string) => data.groups.find((g) => g.id === id)?.name ?? id;
        return paginate(data.policies, query, {
          filter: (p) =>
            !query.state ||
            (query.state === 'enabled'
              ? p.enabled
              : query.state === 'disabled'
                ? !p.enabled
                : (p.requiresApproval ?? false)),
          search: (p) => [
            p.name,
            ...p.subjects.roles,
            ...p.subjects.memberIds.map(login),
            ...p.subjects.idpGroups,
            ...p.environments,
            ...p.groupIds.map(group),
          ],
          sorts: {
            name: (p) => p.name,
            mode: (p) => (p.enabled ? (p.requiresApproval ? 1 : 0) : 2),
          },
          tags: (p, add) => {
            add(p.enabled ? 'enabled' : 'disabled');
            add('standing', p.enabled && !p.requiresApproval);
            add('onRequest', p.enabled && (p.requiresApproval ?? false));
            add('production', p.enabled && p.environments.includes('production'));
          },
        });
      }),

    createPolicy: (input) => call(() => policyChange(admin(), null, input)),

    updatePolicy: (policyId, input) => call(() => policyChange(admin(), policyId, input)),

    deletePolicy: (policyId) =>
      call(() => {
        const by = admin();
        const policy = find(data.policies, policyId, 'Policy');
        data.policies = data.policies.filter((p) => p.id !== policyId);
        log(by, 'policy.delete', { policy: policy.name });
      }),

    listRevocations: () => call(() => (admin(), data.revocations)),
    pageRevocations: (query) =>
      call(() => {
        admin();
        // `admin::revocations`: the label the table shows (login, «device (owner)», `#serial`).
        const login = (id: string) => data.members.find((m) => m.id === id)?.login;
        const label = (r: Revocation) => {
          if (r.kind === 'member') return login(r.target) ?? r.target;
          if (r.kind === 'device') {
            const device = data.devices.find((d) => d.id === r.target);
            if (!device) return r.target;
            const owner = login(device.memberId);
            return owner ? `${device.name} (${owner})` : device.name;
          }
          return `#${r.target}`;
        };
        // Newest first, as the server's list.
        return paginate([...data.revocations].reverse(), query, {
          filter: (r) => !query.kind || r.kind === query.kind,
          search: (r) => [label(r), r.target, r.reason],
          sorts: { target: label, at: (r) => r.at, krl: (r) => r.krlVersion },
          tags: (r, add) => add(r.kind),
        });
      }),

    revoke: (req) =>
      call(() => {
        const by = admin();
        requireText(req.reason, 'the reason');
        const target = req.target.trim();
        if (req.kind === 'certificate' && !/^[1-9]\d*$/.test(target)) {
          fail(400, 'invalid', 'the target must be a certificate serial');
        }
        if (req.kind === 'device') {
          const device = find(data.devices, target, 'device');
          device.status = 'disabled';
        }
        if (req.kind === 'member') {
          find(data.members, target, 'member');
          for (const d of data.devices) if (d.memberId === target) d.status = 'disabled';
        }
        return addRevocation(by, req.kind, target, req.reason.trim());
      }),

    audit: (query) =>
      call(() => {
        reader();
        const limit = Math.min(Math.max(query.limit ?? AUDIT_PAGE_DEFAULT, 1), AUDIT_PAGE_MAX);
        // Newest first; the cursor is the sequence number to continue below.
        const matches = data.audit.filter(auditMatches(query)).sort((a, b) => b.seq - a.seq);
        const items = matches.slice(0, limit);
        const last = items[items.length - 1];
        return { items, next: matches.length > limit && last ? String(last.seq) : null };
      }),
    // `?page=` of the same route (http/admin.rs `audit_list`): the filters and a cursor
    // bound, newest first unless `dir=asc`, sort `at`/`seq` only, no search, no counts.
    pageAudit: (query) =>
      call(() => {
        reader();
        if (query.sort && query.sort !== 'at' && query.sort !== 'seq') {
          fail(400, 'invalid', `this list cannot be sorted by ${query.sort}`);
        }
        const ascending = query.dir ? query.dir === 'asc' : Boolean(query.sort);
        const rows = [...data.audit].sort((a, b) => (ascending ? a.seq - b.seq : b.seq - a.seq));
        return paginate(
          rows,
          { page: query.page, limit: query.limit },
          { filter: auditMatches(query) },
        );
      }),

    verifyAudit: () =>
      call(() => {
        reader();
        const head = data.audit[data.audit.length - 1];
        return { ok: true, records: data.audit.length, brokenAt: null, headHash: head?.hash ?? '' };
      }),

    presence: () => call(() => (reader(), data.presence)),
    pagePresence: (query) =>
      call(() => {
        reader();
        const distinct = (key: (p: PresenceEntry) => string) =>
          new Set(data.presence.map(key)).size;
        return paginate(data.presence, query, {
          search: (p) => [p.memberLogin, p.deviceName, p.serverName, p.osUser],
          sorts: {
            member: (p) => p.memberLogin,
            server: (p) => p.serverName,
            since: (p) => p.since,
            heartbeat: (p) => p.lastHeartbeatAt,
          },
          counts: {
            members: distinct((p) => p.memberId),
            servers: distinct((p) => p.serverId),
            devices: distinct((p) => `${p.memberId}/${p.deviceName}`),
          },
        });
      }),

    cas: () => call(() => (admin(), phase2.caList())),
    pageCas: (query) =>
      call(() => {
        admin();
        const kindRank = (kind: string) => Number(kind !== 'user');
        const stateRank = { signing: 0, 'trust-only': 1, retired: 2 } as const;
        // `admin::cas`: a page comes in the table's own order unless sorted.
        const rows = phase2
          .caList()
          .sort(
            (a, b) =>
              kindRank(a.kind) - kindRank(b.kind) ||
              stateRank[caState(a)] - stateRank[caState(b)] ||
              b.createdAt - a.createdAt,
          );
        return paginate(rows, query, {
          search: (c) => [c.kind, c.signer, c.fingerprint],
          sorts: {
            kind: (c) => kindRank(c.kind),
            state: (c) => stateRank[caState(c)],
            created: (c) => c.createdAt,
          },
          tags: (c, add) => {
            const state = caState(c);
            add(state);
            add('trusted', state !== 'retired');
            add('hsm', state !== 'retired' && c.signer === 'pkcs11');
          },
        });
      }),

    getSettings: () => call(() => (admin(), data.settings)),

    saveSettings: (settings) =>
      call(() => {
        const by = owner();
        requireText(settings.spaceName, 'the space name');
        if (
          settings.sessionTtlSecs < MIN_SESSION_TTL_SECS ||
          settings.sessionTtlSecs > MAX_SESSION_TTL_SECS
        ) {
          fail(400, 'invalid', 'the session lifetime must be between 15 minutes and 30 days');
        }
        if (settings.oidc && !/^https:\/\/.+/.test(settings.oidc.issuer.trim())) {
          fail(400, 'invalid', 'the OIDC issuer must be an https URL');
        }
        // Secrets are write-only: stored when sent, never echoed back.
        data.settings = {
          ...settings,
          oidc: settings.oidc ? { ...settings.oidc, clientSecret: '' } : null,
          siem: settings.siem ? { ...settings.siem, token: '' } : null,
        };
        log(by, 'settings.update', { oidc: settings.oidc !== null, siem: settings.siem !== null });
        return data.settings;
      }),

    ...phase2Api,
    ...gatewayApi,
  };
}

/**
 * The `WHERE` of an audit listing (store `audit_query`): every filter but the page.
 * `kind` is exact, or a prefix when it ends with `*` (`sshd.*`); the cursor is the
 * sequence number to stay below.
 */
function auditMatches(query: Partial<AuditQuery>): (r: AuditRecord) => boolean {
  if (query.cursor && !/^\d+$/.test(query.cursor)) {
    fail(400, 'invalid', 'the cursor is not one this server issued');
  }
  const kind = query.kind ?? '';
  const kindMatches = (k: string) =>
    !kind || (kind.endsWith('*') ? k.startsWith(kind.slice(0, -1)) : k === kind);
  const before = query.cursor ? Number(query.cursor) : Number.POSITIVE_INFINITY;
  return (r) =>
    r.seq < before &&
    (!query.memberId || r.memberId === query.memberId) &&
    (!query.serverId || r.serverId === query.serverId) &&
    kindMatches(r.kind) &&
    (!query.source || r.source === query.source) &&
    (!query.environment || r.environment === query.environment) &&
    (query.from == null || r.at >= query.from) &&
    (query.to == null || r.at <= query.to);
}
