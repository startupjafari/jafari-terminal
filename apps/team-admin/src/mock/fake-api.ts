import type {
  AuditRecord,
  Device,
  Member,
  Policy,
  PolicyInput,
  Revocation,
  LocalLoginResponse,
  ServerGroup,
  ServerGroupInput,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { TeamApiError } from '../api/errors';
import type { TeamApi } from '../api/types';
import { groupPrincipal, isValidPrincipal } from '../lib/principals';
import { appendAudit, createSeed, MOCK_TOTP, MOCK_TOTP_SECRET, type MockData } from './seed';

/** Limits of the real server (crates/jafari-team-server). */
const MIN_PASSWORD_LEN = 12;
const MIN_INITIAL_PASSWORD_LEN = 8;
const MIN_SESSION_TTL_SECS = 15 * 60;
const MAX_SESSION_TTL_SECS = 30 * 86_400;
const AUDIT_PAGE_DEFAULT = 100;
const AUDIT_PAGE_MAX = 500;
const ACCOUNT_FREE_FAILURES = 5;
const ENROLL_TOKEN_TTL_SECS = 3600;
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const SESSION_KEY = 'jafari-team-admin.mock.session';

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
}

export interface FakeTeamApi extends TeamApi {
  /** The in-memory state, for tests and for the mock-mode hint on the sign-in page. */
  readonly data: MockData;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function fail(status: number, code: string, message: string): never {
  throw new TeamApiError(status, code, message);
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
  const data = createSeed(now());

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
  ) {
    appendAudit(data, {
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
    if (data.policies.some((p) => p.id !== policyId && p.name === input.name.trim())) {
      fail(409, 'conflict', 'a policy with this name exists');
    }
  }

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
        serverVersion: '1.0.0-mock',
        spaceId: 'sp-acme',
        space: 'acme',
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
        if (!code) return answer('totp_required');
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
        return {
          hostCas: data.cas.filter((c) => c.kind === 'host').map((c) => c.publicKey),
          userCas: data.cas.filter((c) => c.kind === 'user').map((c) => c.publicKey),
          krlVersion: data.krlVersion,
        };
      }),

    myDevices: () =>
      call(() => {
        const member = current();
        return data.devices.filter((d) => d.memberId === member.id);
      }),

    listMembers: () => call(() => (admin(), data.members)),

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
        const renamed = patch.displayName != null && patch.displayName !== member.displayName;
        if (patch.displayName != null) member.displayName = patch.displayName;
        if (role) member.role = role;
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
        return member;
      }),

    resetMemberCredentials: (memberId, req) =>
      call(() => {
        const by = admin();
        checkInitialPassword(req.initialPassword);
        const member = find(data.members, memberId, 'member');
        mayManage(by, member.role);
        data.credentials[member.id] = {
          password: req.initialPassword,
          mustChangePassword: true,
          totpConfirmed: false,
          failures: 0,
        };
        if (sessionMemberId === member.id) setSession(null);
        log(by, 'member.credentials.reset', { target: member.login });
        return member;
      }),

    listDevices: () => call(() => (admin(), data.devices)),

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

    listServers: () => call(() => (admin(), data.servers)),

    createServer: (input) =>
      call(() => {
        const by = admin();
        requireText(input.name, 'name');
        requireText(input.host, 'host');
        if (data.servers.some((s) => s.name === input.name)) {
          fail(409, 'conflict', 'a server with this name exists');
        }
        if (input.groupId && !data.groups.some((g) => g.id === input.groupId)) {
          fail(400, 'invalid', 'the group does not exist');
        }
        const server: TeamServer = {
          id: id('s'),
          ...input,
          agent: {
            enrolled: false,
            lastSeenAt: null,
            krlVersion: null,
            sshdVersion: null,
            hostCertificate: false,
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
        return server;
      }),

    updateServer: (serverId, input) =>
      call(() => {
        const by = admin();
        const server = find(data.servers, serverId, 'Server');
        requireText(input.name, 'name');
        requireText(input.host, 'host');
        if (data.servers.some((s) => s.id !== serverId && s.name === input.name)) {
          fail(409, 'conflict', 'a server with this name exists');
        }
        Object.assign(server, input);
        log(
          by,
          'server.update',
          { host: server.host },
          { serverId, serverName: server.name, environment: server.environment },
        );
        return server;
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
          // The server's default template (`agent_install_command` in its configuration).
          installCommand: `sudo jafari-team-agent enroll --server https://team.acme.example --token ${token} && sudo systemctl enable --now jafari-team-agent`,
        };
      }),

    listPolicies: () => call(() => (admin(), data.policies)),

    createPolicy: (input) =>
      call(() => {
        const by = admin();
        checkPolicy('', input);
        const policy: Policy = { id: id('p'), ...input };
        data.policies.push(policy);
        log(by, 'policy.create', { policy: policy.name });
        return policy;
      }),

    updatePolicy: (policyId, input) =>
      call(() => {
        const by = admin();
        const policy = find(data.policies, policyId, 'Policy');
        checkPolicy(policyId, input);
        Object.assign(policy, input);
        log(by, 'policy.update', { policy: policy.name, enabled: policy.enabled });
        return policy;
      }),

    deletePolicy: (policyId) =>
      call(() => {
        const by = admin();
        const policy = find(data.policies, policyId, 'Policy');
        data.policies = data.policies.filter((p) => p.id !== policyId);
        log(by, 'policy.delete', { policy: policy.name });
      }),

    listRevocations: () => call(() => (admin(), data.revocations)),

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
        if (query.cursor && !/^\d+$/.test(query.cursor)) {
          fail(400, 'invalid', 'the cursor is not one this server issued');
        }
        // `kind` is exact, or a prefix when it ends with `*` (`sshd.*`).
        const kind = query.kind ?? '';
        const kindMatches = (k: string) =>
          !kind || (kind.endsWith('*') ? k.startsWith(kind.slice(0, -1)) : k === kind);
        // Newest first; the cursor is the sequence number to continue below.
        const before = query.cursor ? Number(query.cursor) : Number.POSITIVE_INFINITY;
        const matches = data.audit
          .filter(
            (r) =>
              r.seq < before &&
              (!query.memberId || r.memberId === query.memberId) &&
              (!query.serverId || r.serverId === query.serverId) &&
              kindMatches(r.kind) &&
              (!query.source || r.source === query.source) &&
              (!query.environment || r.environment === query.environment) &&
              (query.from == null || r.at >= query.from) &&
              (query.to == null || r.at <= query.to),
          )
          .sort((a, b) => b.seq - a.seq);
        const items = matches.slice(0, limit);
        const last = items[items.length - 1];
        return { items, next: matches.length > limit && last ? String(last.seq) : null };
      }),

    verifyAudit: () =>
      call(() => {
        reader();
        const head = data.audit[data.audit.length - 1];
        return { ok: true, records: data.audit.length, brokenAt: null, headHash: head?.hash ?? '' };
      }),

    presence: () => call(() => (reader(), data.presence)),

    cas: () => call(() => (admin(), data.cas)),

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
  };
}
