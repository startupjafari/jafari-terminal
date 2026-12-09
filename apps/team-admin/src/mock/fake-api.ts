import type {
  AuditRecord,
  Device,
  Member,
  Policy,
  Revocation,
  ServerGroup,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { TeamApiError } from '../api/errors';
import type { TeamApi } from '../api/types';
import { appendAudit, createSeed, type MockData } from './seed';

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
 * a session is required, admin calls need owner/admin, the auditor reads audit
 * and presence only, offboarding revokes devices and bumps the KRL, every
 * change lands in the audit log.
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
      fail(403, 'forbidden', 'Admin role required');
    }
    return member;
  }

  function reader(): Member {
    const member = current();
    if (member.role === 'member') fail(403, 'forbidden', 'Not allowed for members');
    return member;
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
    log(by, 'certificate.revoke', { kind, target, reason, krlVersion: data.krlVersion });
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
        const member = data.members.find(
          (m) => m.email.toLowerCase() === req.email.trim().toLowerCase(),
        );
        const cred = member ? data.credentials[member.id] : undefined;
        if (!member || !cred || cred.password !== req.password || !member.active) {
          log(null, 'member.login.failed', { email: req.email, reason: 'bad credentials' });
          fail(401, 'unauthorized', 'Wrong email or password');
        }
        if (cred.totp && !req.totp) fail(401, 'totp_required', 'A TOTP code is required');
        if (cred.totp && req.totp !== cred.totp) fail(401, 'totp_invalid', 'Wrong TOTP code');
        member.lastSeenAt = now();
        log(member, 'member.login', {
          method: cred.totp ? 'local+totp' : 'local',
          approvedLogin: req.login ?? null,
        });
        // Approving a Terminal/CLI login also signs this browser in.
        setSession(member.id);
      }),

    logout: () =>
      call(() => {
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
        requireText(input.login, 'login');
        requireText(input.email, 'email');
        if (data.members.some((m) => m.login === input.login || m.email === input.email)) {
          fail(409, 'conflict', 'A member with this login or email already exists');
        }
        if (input.role === 'owner' && by.role !== 'owner') {
          fail(403, 'forbidden', 'Only an owner can create an owner');
        }
        const member: Member = {
          id: id('m'),
          login: input.login,
          email: input.email,
          displayName: input.displayName || input.login,
          role: input.role,
          active: true,
          idpGroups: [],
          createdAt: now(),
          lastSeenAt: null,
        };
        data.members.push(member);
        if (input.initialPassword)
          data.credentials[member.id] = { password: input.initialPassword };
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
        const member = find(data.members, memberId, 'Member');
        const owners = data.members.filter((m) => m.role === 'owner' && m.active);
        const losesOwner =
          member.role === 'owner' &&
          ((patch.role != null && patch.role !== 'owner') || patch.active === false);
        if (losesOwner && owners.length <= 1) {
          fail(409, 'conflict', 'The space must keep at least one active owner');
        }
        if ((member.role === 'owner' || patch.role === 'owner') && by.role !== 'owner') {
          fail(403, 'forbidden', 'Only an owner can change owners');
        }
        if (patch.displayName != null) member.displayName = patch.displayName;
        if (patch.role != null && patch.role !== member.role) {
          log(by, 'member.role', { login: member.login, from: member.role, to: patch.role });
          member.role = patch.role;
        }
        if (patch.active === false && member.active) {
          member.active = false;
          log(by, 'member.deactivate', { target: member.login });
          addRevocation(by, 'member', member.id, 'Offboarded');
          for (const d of data.devices) if (d.memberId === member.id) d.status = 'disabled';
          data.presence = data.presence.filter((p) => p.memberId !== member.id);
          if (member.id === by.id) setSession(null);
        } else if (patch.active === true && !member.active) {
          member.active = true;
          log(by, 'member.activate', { target: member.login });
        }
        return member;
      }),

    listDevices: () => call(() => (admin(), data.devices)),

    approveDevice: (deviceId) =>
      call(() => {
        const by = admin();
        const device: Device = find(data.devices, deviceId, 'Device');
        if (device.status !== 'pending') fail(409, 'conflict', 'The device is not pending');
        device.status = 'active';
        log(by, 'device.approve', { name: device.name }, { deviceId });
      }),

    disableDevice: (deviceId) =>
      call(() => {
        const by = admin();
        const device: Device = find(data.devices, deviceId, 'Device');
        if (device.status === 'disabled') fail(409, 'conflict', 'The device is already disabled');
        device.status = 'disabled';
        log(by, 'device.disable', { name: device.name }, { deviceId });
        addRevocation(by, 'device', device.id, 'Device disabled');
        const owner = data.members.find((m) => m.id === device.memberId);
        data.presence = data.presence.filter(
          (p) => !(p.memberId === owner?.id && p.deviceName === device.name),
        );
      }),

    listGroups: () => call(() => (admin(), data.groups)),

    createGroup: (input) =>
      call(() => {
        const by = admin();
        requireText(input.name, 'name');
        requireText(input.principal, 'principal');
        if (data.groups.some((g) => g.principal === input.principal)) {
          fail(409, 'conflict', 'A group with this principal already exists');
        }
        const group: ServerGroup = { id: id('g'), ...input };
        data.groups.push(group);
        log(by, 'group.create', { name: group.name, principal: group.principal });
        return group;
      }),

    updateGroup: (groupId, input) =>
      call(() => {
        const by = admin();
        const group = find(data.groups, groupId, 'Group');
        requireText(input.name, 'name');
        if (data.groups.some((g) => g.id !== groupId && g.principal === input.principal)) {
          fail(409, 'conflict', 'A group with this principal already exists');
        }
        Object.assign(group, input);
        log(by, 'group.update', { name: group.name, principal: group.principal });
        return group;
      }),

    deleteGroup: (groupId) =>
      call(() => {
        const by = admin();
        const group = find(data.groups, groupId, 'Group');
        if (data.servers.some((s) => s.groupId === groupId)) {
          fail(409, 'conflict', 'The group still has servers');
        }
        data.groups = data.groups.filter((g) => g.id !== groupId);
        for (const p of data.policies) p.groupIds = p.groupIds.filter((g) => g !== groupId);
        log(by, 'group.delete', { name: group.name });
      }),

    listServers: () => call(() => (admin(), data.servers)),

    createServer: (input) =>
      call(() => {
        const by = admin();
        requireText(input.name, 'name');
        requireText(input.host, 'host');
        if (data.servers.some((s) => s.name === input.name)) {
          fail(409, 'conflict', 'A server with this name already exists');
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
          'server.enroll_token',
          {},
          { serverId, serverName: server.name, environment: server.environment },
        );
        return {
          token,
          expiresAt: now() + 15 * 60,
          installCommand: `curl -fsSL https://team.acme.example/agent/install.sh | sudo sh -s -- --server https://team.acme.example --token ${token}`,
        };
      }),

    listPolicies: () => call(() => (admin(), data.policies)),

    createPolicy: (input) =>
      call(() => {
        const by = admin();
        requireText(input.name, 'name');
        const policy: Policy = { id: id('p'), ...input };
        data.policies.push(policy);
        log(by, 'policy.create', { policy: policy.name });
        return policy;
      }),

    updatePolicy: (policyId, input) =>
      call(() => {
        const by = admin();
        const policy = find(data.policies, policyId, 'Policy');
        requireText(input.name, 'name');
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
        requireText(req.target, 'target');
        requireText(req.reason, 'reason');
        if (req.kind === 'certificate' && !/^\d+$/.test(req.target)) {
          fail(400, 'invalid', 'A certificate serial is a decimal number');
        }
        if (req.kind === 'device') {
          const device = find(data.devices, req.target, 'Device');
          device.status = 'disabled';
        }
        if (req.kind === 'member') {
          find(data.members, req.target, 'Member');
          for (const d of data.devices) if (d.memberId === req.target) d.status = 'disabled';
        }
        return addRevocation(by, req.kind, req.target, req.reason);
      }),

    audit: (query) =>
      call(() => {
        reader();
        const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
        // Newest first; the cursor is the sequence number to continue below.
        const before = query.cursor ? Number(query.cursor) : Number.POSITIVE_INFINITY;
        const matches = data.audit
          .filter(
            (r) =>
              r.seq < before &&
              (!query.memberId || r.memberId === query.memberId) &&
              (!query.serverId || r.serverId === query.serverId) &&
              (!query.kind || r.kind === query.kind) &&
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
        const by = admin();
        requireText(settings.spaceName, 'spaceName');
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
