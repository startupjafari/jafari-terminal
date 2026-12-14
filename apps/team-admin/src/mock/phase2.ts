import type {
  BreakGlassCertificate,
  AccessRequest,
  AuditRecord,
  CaEmergencyRetired,
  CaInfo,
  Member,
  Notification,
  PendingChange,
  Policy,
  PolicyInput,
  Revocation,
  Role,
  SecuritySettings,
  TeamServer,
  TeamServerInput,
} from '@jafari-terminal/shared-types/team';

import type { AccessRequestFilter, Outcome, PageQuery, TeamApi } from '../api/types';
import { ENV_PRINCIPAL } from '../lib/principals';
import type { MockData } from './seed';
import type { MockAction, MockBreakGlass } from './seed-phase2';
import { paginate } from './paging';
import { fail, rfc3339 } from './util';

/** Limits of the real server (crates/jafari-team-server/src/http/ops.rs, access.rs). */
const MAX_BREAK_GLASS = 10;
const LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/;
const ED25519_RE = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/=]{20,}( .*)?$/;
const DEFAULT_MAX_REQUEST_SECS = 8 * 3600;
const COMMENT_MAX = 500;

/** What the gated admin calls do once applied, in the author's name. */
export interface Appliers {
  policyCreate(author: Member, input: PolicyInput): Policy;
  policyUpdate(author: Member, id: string, input: PolicyInput): Policy;
  serverUpdate(author: Member, id: string, input: TeamServerInput): TeamServer;
  memberRole(author: Member, id: string, role: Role): Member;
  credentialsReset(author: Member, id: string, password: string | null, resetTotp: boolean): Member;
}

export interface MockContext {
  data: MockData;
  now: () => number;
  id: (prefix: string) => string;
  current(): Member;
  admin(): Member;
  reader(): Member;
  owner(): Member;
  /** Appends the audit record and answers it (its `seq` links a notification). */
  log(
    m: Member | null,
    kind: string,
    details: Record<string, unknown>,
    extra?: Partial<AuditRecord>,
  ): AuditRecord;
  addRevocation(by: Member, kind: Revocation['kind'], target: string, reason: string): Revocation;
  apply: Appliers;
}

type Phase2Api = Pick<
  TeamApi,
  | 'accessRequestsToDecide'
  | 'pageAccessRequestsToDecide'
  | 'listAccessRequests'
  | 'pageAccessRequests'
  | 'decideAccessRequest'
  | 'revokeAccessGrant'
  | 'accessCapabilities'
  | 'accessGrantsToEnd'
  | 'pageAccessGrantsToEnd'
  | 'endAccessGrant'
  | 'adminCounts'
  | 'listPendingChanges'
  | 'approvePendingChange'
  | 'rejectPendingChange'
  | 'cancelPendingChange'
  | 'getSecuritySettings'
  | 'saveSecuritySettings'
  | 'diagnostics'
  | 'rotateCa'
  | 'retireCa'
  | 'emergencyRetireCa'
  | 'listNotifications'
  | 'readNotification'
  | 'readAllNotifications'
  | 'listBreakGlass'
  | 'pageBreakGlass'
  | 'issueBreakGlass'
  | 'revokeBreakGlass'
  | 'scimStatus'
  | 'createScimToken'
  | 'deleteScimToken'
>;

export const privileged = (role: Role) => role === 'owner' || role === 'admin';

/** Principals a policy hands out (environments, then its server groups). */
export function policyPrincipals(data: MockData, policy: PolicyInput): string[] {
  return [
    ...policy.environments.map((e) => ENV_PRINCIPAL[e]),
    ...policy.groupIds.flatMap((g) => data.groups.find((x) => x.id === g)?.principal ?? []),
  ];
}

/** `admin::touches_production`: an enabled policy that reaches a production server. */
export function touchesProduction(data: MockData, policy: PolicyInput): boolean {
  if (!policy.enabled) return false;
  const principals = policyPrincipals(data, policy);
  if (principals.includes(ENV_PRINCIPAL.production)) return true;
  return data.servers.some(
    (s) =>
      s.environment === 'production' &&
      s.osUsers.some((u) => u.principals.some((p) => principals.includes(p))),
  );
}

function cleanComment(comment: string): string {
  const c = comment.trim();
  // eslint-disable-next-line no-control-regex
  if ([...c].length > COMMENT_MAX || /[\u0000-\u001f\u007f]/.test(c)) {
    fail(400, 'invalid', 'the comment must be at most 500 characters without control characters');
  }
  return c;
}

/** The wire shape: the mock-only CA link stays inside the fake. */
function publicBreakGlass(bg: MockBreakGlass): BreakGlassCertificate {
  const out: Partial<MockBreakGlass> = { ...bg };
  delete out.caId;
  return out as BreakGlassCertificate;
}

export function createPhase2(ctx: MockContext) {
  const { data, now } = ctx;
  const p2 = data.phase2;
  const find = <T extends { id: string }>(list: T[], id: string, what: string): T => {
    const item = list.find((x) => x.id === id);
    if (!item) fail(404, 'not_found', `${what} not found`);
    return item;
  };

  function raise(
    kind: string,
    severity: Notification['severity'],
    title: string,
    extra: Partial<Notification> = {},
  ): Notification {
    const n: Notification = {
      id: ctx.id('n'),
      at: now(),
      kind,
      severity,
      title,
      memberId: null,
      serverId: null,
      details: {},
      read: false,
      readByLogin: null,
      readAt: null,
      delivery: p2.security.notifyWebhook ? 'pending' : 'none',
      // `Notice::audit`: only the notices raised next to their audit record carry it.
      auditSeq: null,
      ...extra,
    };
    p2.notifications.unshift(n);
    return n;
  }

  /**
   * `changes::snapshot`: the target as its `GET` answers it when the change
   * is proposed, secrets left out; `null` for a creation.
   */
  function snapshot(action: MockAction): Record<string, unknown> | null {
    switch (action.kind) {
      case 'policy.create':
        return null;
      case 'policy.update': {
        const policy = data.policies.find((p) => p.id === action.id);
        return policy ? structuredClone(policy) : null;
      }
      case 'server.update': {
        const server = data.servers.find((s) => s.id === action.id);
        return server ? structuredClone(agentView(server)) : null;
      }
      case 'member.role': {
        const member = data.members.find((m) => m.id === action.id);
        return member ? { login: member.login, role: member.role } : null;
      }
      case 'member.credentials.reset': {
        const member = data.members.find((m) => m.id === action.id);
        if (!member) return null;
        const cred = data.credentials[member.id];
        return {
          login: member.login,
          role: member.role,
          passwordSet: Boolean(cred?.password),
          totpEnabled: cred?.totpConfirmed ?? false,
        };
      }
      case 'settings.security':
        return structuredClone(security());
      case 'ca.emergency_retire': {
        const ca = caList().find((c) => c.id === action.id);
        return ca ? structuredClone(ca) : null;
      }
    }
  }

  /** `rotation::emergency_reason`. */
  function emergencyReason(reason: string): string {
    const r = reason.trim();
    // eslint-disable-next-line no-control-regex
    if (!r || [...r].length > COMMENT_MAX || /[\u0000-\u001f\u007f]/.test(r)) {
      fail(
        400,
        'invalid',
        'the reason is required: at most 500 characters without control characters',
      );
    }
    return r;
  }

  /** `rotation::emergency_target`. */
  function emergencyTarget(caId: string, fingerprint: string): CaInfo {
    const ca = data.cas.find((c) => c.id === caId);
    if (!ca) fail(404, 'not_found', 'CA not found');
    if (ca.fingerprint !== fingerprint.trim()) {
      fail(
        400,
        'invalid',
        'the fingerprint does not name this CA: check which CA you are retiring',
      );
    }
    if (ca.state === 'retired') fail(409, 'conflict', 'this CA is retired already');
    if (ca.state === 'signing') {
      fail(
        409,
        'conflict',
        'this CA signs new certificates: start a rotation first, then retire it',
      );
    }
    return ca;
  }

  /** `rotation::retire_emergency`. */
  function retireEmergency(actor: Member, ca: CaInfo, reason: string): CaEmergencyRetired {
    if (actor.role !== 'owner' || !actor.active) {
      fail(
        409,
        'conflict',
        'only the owner retires a CA in an emergency, and the author is no longer the owner',
      );
    }
    const overridden = caList().find((c) => c.id === ca.id)?.blockers ?? [];
    ca.state = 'retired';
    ca.active = false;
    ca.retiredAt = now();
    delete p2.caNeeds[ca.id ?? ''];
    const manualServers = data.servers
      .filter((s) => !s.agent.enrolled && s.agent.hostCertificate)
      .map((s) => s.name);
    const details = {
      kind: ca.kind,
      caId: ca.id,
      fingerprint: ca.fingerprint,
      reason,
      overridden,
      manualServers,
      resigned: [],
    };
    const record = ctx.log(actor, 'ca.retire.emergency', details);
    raise(
      'ca.retired.emergency',
      'critical',
      `The previous ${ca.kind} CA was retired in an emergency by ${actor.login}: ${reason}`,
      { memberId: actor.id, details, auditSeq: record.seq },
    );
    return { cas: caList(), overridden, manualServers, resigned: [] };
  }

  /** `changes::propose`: the gated call answers `202` with this. */
  function propose(
    author: Member,
    kind: string,
    summary: string,
    targetId: string | null,
    action: MockAction,
    shown: Record<string, unknown>,
  ): Outcome<never> {
    const change: PendingChange = {
      id: ctx.id('pc'),
      kind,
      summary,
      targetId,
      authorMemberId: author.id,
      authorLogin: author.login,
      createdAt: now(),
      expiresAt: now() + p2.security.pendingChangeTtlSecs,
      status: 'pending',
      decidedByMemberId: null,
      decidedByLogin: null,
      decidedAt: null,
      comment: '',
      change: shown,
      before: snapshot(action),
    };
    p2.changes.unshift(change);
    p2.changeActions[change.id] = action;
    const record = ctx.log(author, 'change.proposed', {
      changeId: change.id,
      kind,
      summary,
      targetId,
      change: shown,
      expiresAt: change.expiresAt,
    });
    raise(
      'approval.pending',
      'info',
      `A change by ${author.login} waits for a second approval: ${summary}`,
      {
        memberId: author.id,
        details: { changeId: change.id, kind, what: 'change' },
        auditSeq: record.seq,
      },
    );
    return { status: 'pending', change: structuredClone(change) };
  }

  /** What the server answers for a server's agent: lag judged against the space's thresholds. */
  function agentView(server: TeamServer): TeamServer {
    const a = server.agent;
    const t = now();
    let lagReason = '';
    if (a.enrolled) {
      if (a.lastSeenAt === null || t - a.lastSeenAt > p2.security.agentSilenceSecs) {
        lagReason = 'silent';
      } else if (
        (a.krlVersion ?? 0) < data.krlVersion &&
        t - p2.krlChangedAt > p2.security.revocationLagSecs
      ) {
        lagReason = 'krl';
      }
    }
    return {
      ...server,
      agent: {
        ...a,
        expectedKrlVersion: a.enrolled ? data.krlVersion : null,
        lagging: lagReason !== '',
        lagReason,
      },
    };
  }

  /** `rotation::list`: state and, for a trust-only CA, what still needs it. */
  function caList(): CaInfo[] {
    const t = now();
    return data.cas.map((ca) => {
      if (ca.state !== 'trust-only') return { ...ca, neededUntil: null, blockers: [] };
      const blockers: string[] = [];
      let until: number | null = null;
      const need = p2.caNeeds[ca.id ?? ''];
      if (ca.kind === 'user') {
        if (need?.certsValidUntil && need.certsValidUntil > t) {
          until = need.certsValidUntil;
          blockers.push(
            `user certificates it signed are valid until ${rfc3339(need.certsValidUntil)}`,
          );
        }
        for (const bg of p2.breakGlass) {
          if (bg.caId === ca.id && bg.revokedAt === null && bg.validBefore > t) {
            until = Math.max(until ?? 0, bg.validBefore);
            blockers.push(
              `break-glass certificate \`${bg.label}\` it signed is valid until ${rfc3339(bg.validBefore)} (issue a new one and revoke it)`,
            );
          }
        }
      } else {
        for (const name of need?.hosts ?? []) {
          until = Math.max(until ?? 0, t + 30 * 86_400);
          blockers.push(`server \`${name}\` has not applied its new host certificate yet`);
        }
      }
      return { ...ca, neededUntil: until, blockers };
    });
  }

  function security(): SecuritySettings {
    const s = p2.security;
    return {
      ...s,
      notifyWebhook: s.notifyWebhook ? { url: s.notifyWebhook.url, token: '' } : null,
    };
  }

  function checkSecurity(input: SecuritySettings) {
    const within = (v: number, min: number, max: number, what: string) => {
      if (!Number.isInteger(v) || v < min || v > max) {
        fail(400, 'invalid', `${what} must be between ${min} and ${max}`);
      }
    };
    within(input.pendingChangeTtlSecs, 3600, 30 * 86_400, 'pendingChangeTtlSecs');
    within(input.accessRequestTtlSecs, 300, 7 * 86_400, 'accessRequestTtlSecs');
    within(input.revocationLagSecs, 60, 86_400, 'revocationLagSecs');
    within(input.agentSilenceSecs, 60, 7 * 86_400, 'agentSilenceSecs');
    within(input.breakGlassTtlDays, 1, 90, 'breakGlassTtlDays');
    const w = input.notifyWebhook;
    if (w) {
      let ok: boolean;
      try {
        const u = new URL(w.url);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
        ok =
          u.hostname !== '' &&
          !u.username &&
          !u.password &&
          (u.protocol === 'https:' || (u.protocol === 'http:' && loopback));
      } catch {
        ok = false;
      }
      if (!ok || w.url.length > 2048) {
        fail(
          400,
          'invalid',
          'the notification webhook must be an https:// URL (http:// only for loopback)',
        );
      }
    }
  }

  function applySecurity(author: Member, input: SecuritySettings, token: string | null) {
    checkSecurity(input);
    if (author.role !== 'owner') fail(403, 'forbidden', 'the owner only');
    if (input.fourEyes && !p2.security.fourEyes) {
      const approvers = data.members.filter((m) => m.active && privileged(m.role)).length;
      if (approvers < 2) {
        fail(
          409,
          'conflict',
          'four-eyes needs at least two active administrators (owner included)',
        );
      }
    }
    const before = security();
    const sameUrl = p2.security.notifyWebhook?.url === input.notifyWebhook?.url;
    const nextToken = input.notifyWebhook ? (token ?? (sameUrl ? p2.notifyToken : '')) : '';
    const tokenChanged = nextToken !== p2.notifyToken;
    p2.notifyToken = nextToken;
    p2.security = {
      ...input,
      notifyWebhook: input.notifyWebhook ? { url: input.notifyWebhook.url, token: '' } : null,
    };
    const record = ctx.log(author, 'settings.security.update', {
      before,
      after: security(),
      webhookTokenChanged: tokenChanged,
      webhookTokenSet: nextToken !== '',
    });
    if (before.fourEyes !== input.fourEyes) {
      raise(
        'settings.four_eyes',
        'warning',
        `Four-eyes was switched ${input.fourEyes ? 'ON' : 'OFF'} by ${author.login}`,
        { memberId: author.id, details: { fourEyes: input.fourEyes }, auditSeq: record.seq },
      );
    }
  }

  /** A pending change that can still be decided. */
  function openChange(changeId: string): PendingChange {
    const change = find(p2.changes, changeId, 'pending change');
    if (change.status !== 'pending') fail(409, 'conflict', 'this change was already decided');
    if (change.expiresAt <= now()) fail(409, 'conflict', 'this change has expired');
    return change;
  }

  function close(
    change: PendingChange,
    status: PendingChange['status'],
    by: Member,
    comment: string,
    auditKind: string,
  ) {
    change.status = status;
    change.decidedByMemberId = by.id;
    change.decidedByLogin = by.login;
    change.decidedAt = now();
    change.comment = comment;
    delete p2.changeActions[change.id];
    ctx.log(by, auditKind, {
      changeId: change.id,
      kind: change.kind,
      summary: change.summary,
      author: change.authorLogin,
      authorMemberId: change.authorMemberId,
      comment,
    });
    return change;
  }

  /** What `GET …/access/requests` and the admin list say a request is now. */
  const currentRequest = (r: AccessRequest): AccessRequest =>
    r.status === 'pending' && r.expiresAt <= now() ? { ...r, status: 'expired' } : r;

  const isApprover = (m: Member, policyId: string) =>
    privileged(m.role) ||
    (data.policies.find((p) => p.id === policyId)?.approverMemberIds ?? []).includes(m.id);

  /** `access::end_running_grant`: the audit record says who ended it (`via`). */
  function endRunningGrant(
    r: AccessRequest,
    by: Member,
    via: 'admin' | 'approver',
    comment: string,
  ): AccessRequest {
    if (r.status !== 'approved' || r.grantExpiresAt === null || r.grantExpiresAt <= now()) {
      fail(409, 'conflict', 'this request has no running grant');
    }
    r.status = 'revoked';
    r.grantExpiresAt = now();
    if (comment) r.comment = comment;
    ctx.log(by, 'access.request.revoked', {
      requestId: r.id,
      policyId: r.policyId,
      policy: r.policyName,
      principal: r.principal,
      environment: r.environment,
      groupId: r.groupId,
      durationSecs: r.durationSecs,
      reason: r.reason,
      comment: r.comment,
      grantExpiresAt: r.grantExpiresAt,
      requester: r.memberLogin,
      via,
    });
    return r;
  }

  /** Status order of the server's sort (`AccessRequestStatus`): undecided first. */
  const STATUS_RANK: Record<AccessRequest['status'], number> = {
    pending: 0,
    approved: 1,
    denied: 2,
    cancelled: 3,
    expired: 4,
    revoked: 5,
  };

  /**
   * `access::request_lister`: the same filters, search, sorts and tags. The
   * requester's display name is searched for an administrator only.
   */
  function pageRequests(rows: AccessRequest[], query: PageQuery<AccessRequestFilter>) {
    const me = ctx.current();
    const name = (id: string) =>
      privileged(me.role) ? data.members.find((m) => m.id === id)?.displayName : undefined;
    return paginate(rows, query, {
      filter: (r) =>
        (!query.status || r.status === query.status) &&
        (!query.memberId || r.memberId === query.memberId) &&
        (!query.id || r.id === query.id),
      search: (r) => [
        r.memberLogin,
        r.principal,
        r.groupName,
        r.policyName,
        r.reason,
        r.comment,
        r.decidedByLogin,
        name(r.memberId),
      ],
      sorts: {
        requested: (r) => r.createdAt,
        member: (r) => r.memberLogin,
        status: (r) => STATUS_RANK[r.status],
        expires: (r) => r.expiresAt,
        decided: (r) => r.decidedAt,
        until: (r) => r.grantExpiresAt,
      },
      tags: (r, add) => {
        add(r.status);
        add(
          'running',
          r.status === 'approved' && r.grantExpiresAt !== null && r.grantExpiresAt > now(),
        );
      },
    });
  }

  const reachesProduction = (principal: string) =>
    principal === ENV_PRINCIPAL.production ||
    data.servers.some(
      (s) =>
        s.environment === 'production' && s.osUsers.some((u) => u.principals.includes(principal)),
    );

  const api: Phase2Api = {
    accessRequestsToDecide: async () => {
      const me = ctx.current();
      return p2.accessRequests.filter(
        (r) =>
          r.status === 'pending' &&
          r.expiresAt > now() &&
          r.memberId !== me.id &&
          isApprover(me, r.policyId),
      );
    },

    pageAccessRequestsToDecide: async (query) =>
      pageRequests(await api.accessRequestsToDecide(), query),

    listAccessRequests: async (query = {}) => {
      ctx.reader();
      return p2.accessRequests
        .map(currentRequest)
        .filter((r) => !query.status || r.status === query.status)
        .filter((r) => !query.memberId || r.memberId === query.memberId);
    },

    pageAccessRequests: async (query) => {
      ctx.reader();
      return pageRequests(p2.accessRequests.map(currentRequest), query);
    },

    decideAccessRequest: async (requestId, decision) => {
      const me = ctx.current();
      const comment = cleanComment(decision.comment);
      const r = find(p2.accessRequests, requestId, 'access request');
      if (!isApprover(me, r.policyId) && r.memberId !== me.id) {
        fail(404, 'not_found', 'access request not found');
      }
      // Nobody approves their own access, whatever their role.
      if (r.memberId === me.id) {
        fail(403, 'forbidden', 'a request is decided by somebody other than the requester');
      }
      if (r.status !== 'pending') fail(409, 'conflict', 'this request was already decided');
      if (r.expiresAt <= now()) fail(409, 'conflict', 'this request has expired');
      if (decision.approve) {
        const policy = data.policies.find((p) => p.id === r.policyId);
        if (!policy?.enabled || !policy.requiresApproval) {
          fail(409, 'conflict', 'the policy of this request no longer offers it');
        }
        const max = policy.maxRequestSecs || DEFAULT_MAX_REQUEST_SECS;
        if (r.durationSecs > max || !policyPrincipals(data, policy).includes(r.principal)) {
          fail(409, 'conflict', 'the policy of this request no longer offers it');
        }
        const requester = data.members.find((m) => m.id === r.memberId);
        if (!requester?.active) {
          fail(409, 'conflict', 'the requester is no longer an active member');
        }
        r.status = 'approved';
        r.grantExpiresAt = now() + r.durationSecs;
      } else {
        r.status = 'denied';
      }
      r.decidedByMemberId = me.id;
      r.decidedByLogin = me.login;
      r.decidedAt = now();
      r.comment = comment;
      const record = ctx.log(
        me,
        decision.approve ? 'access.request.approved' : 'access.request.denied',
        {
          requestId: r.id,
          requester: r.memberLogin,
          principal: r.principal,
          durationSecs: r.durationSecs,
          comment,
        },
      );
      if (decision.approve && reachesProduction(r.principal)) {
        raise(
          'access.production_granted',
          'warning',
          `${me.login} approved production access \`${r.principal}\` for ${r.memberLogin} (${Math.round(r.durationSecs / 60)} min)`,
          {
            memberId: r.memberId,
            details: {
              requestId: r.id,
              principal: r.principal,
              approvedBy: me.login,
              reason: r.reason,
              grantExpiresAt: r.grantExpiresAt,
              standing: false,
            },
            auditSeq: record.seq,
          },
        );
      }
      return r;
    },

    revokeAccessGrant: async (requestId, comment) => {
      const me = ctx.admin();
      const clean = cleanComment(comment);
      const r = find(p2.accessRequests, requestId, 'access request');
      return endRunningGrant(r, me, 'admin', clean);
    },

    accessCapabilities: async () => {
      const me = ctx.current();
      return {
        approver:
          privileged(me.role) ||
          data.policies.some(
            (p) => p.enabled && p.requiresApproval && (p.approverMemberIds ?? []).includes(me.id),
          ),
      };
    },

    accessGrantsToEnd: async () => {
      const me = ctx.current();
      return p2.accessRequests.filter(
        (r) =>
          r.status === 'approved' &&
          r.grantExpiresAt !== null &&
          r.grantExpiresAt > now() &&
          r.memberId !== me.id &&
          isApprover(me, r.policyId),
      );
    },

    pageAccessGrantsToEnd: async (query) => pageRequests(await api.accessGrantsToEnd(), query),

    // `access::end_grant` (TD-040): the people who decide the policy's
    // requests now, never the requester; an outsider learns nothing.
    endAccessGrant: async (requestId, comment) => {
      const me = ctx.current();
      const clean = cleanComment(comment);
      const r = find(p2.accessRequests, requestId, 'access request');
      if (!isApprover(me, r.policyId) && r.memberId !== me.id) {
        fail(404, 'not_found', 'access request not found');
      }
      if (r.memberId === me.id) {
        fail(403, 'forbidden', 'a grant is ended by an approver, not by the requester');
      }
      return endRunningGrant(r, me, 'approver', clean);
    },

    // `client3::counts`: one read-only call for the badges.
    adminCounts: async () => {
      const me = ctx.reader();
      const open = p2.changes.filter((c) => c.status === 'pending' && c.expiresAt > now());
      return {
        pendingChanges: open.length,
        changesAwaitingMe: privileged(me.role)
          ? open.filter((c) => c.authorMemberId !== me.id).length
          : 0,
        unreadNotifications: p2.notifications.filter((n) => !n.read).length,
        approvalInbox: p2.accessRequests.filter(
          (r) =>
            r.status === 'pending' &&
            r.expiresAt > now() &&
            r.memberId !== me.id &&
            isApprover(me, r.policyId),
        ).length,
      };
    },

    listPendingChanges: async (status) => {
      ctx.reader();
      // Overdue proposals are expired by the server's worker; the mock at read time.
      for (const c of p2.changes) {
        if (c.status === 'pending' && c.expiresAt <= now()) c.status = 'expired';
      }
      return p2.changes.filter((c) => !status || c.status === status);
    },

    approvePendingChange: async (changeId, comment) => {
      const me = ctx.admin();
      const clean = cleanComment(comment);
      const change = openChange(changeId);
      // The whole point: two different people.
      if (change.authorMemberId === me.id) {
        fail(403, 'forbidden', 'a change is approved by somebody other than its author');
      }
      const author = data.members.find(
        (m) => m.id === change.authorMemberId && m.active && privileged(m.role),
      );
      if (!author) {
        fail(409, 'conflict', 'the author of this change is no longer an administrator');
      }
      const action = p2.changeActions[change.id];
      if (!action) fail(409, 'conflict', 'this change was already decided');
      switch (action.kind) {
        case 'policy.create':
          ctx.apply.policyCreate(author, action.input);
          break;
        case 'policy.update':
          ctx.apply.policyUpdate(author, action.id, action.input);
          break;
        case 'server.update':
          ctx.apply.serverUpdate(author, action.id, action.input);
          break;
        case 'member.role':
          ctx.apply.memberRole(author, action.id, action.role);
          break;
        case 'member.credentials.reset':
          ctx.apply.credentialsReset(author, action.id, action.password, action.resetTotp);
          break;
        case 'settings.security':
          applySecurity(author, action.input, action.token);
          break;
        case 'ca.emergency_retire':
          retireEmergency(author, emergencyTarget(action.id, action.fingerprint), action.reason);
          break;
      }
      return close(change, 'approved', me, clean, 'change.approved');
    },

    rejectPendingChange: async (changeId, comment) => {
      const me = ctx.admin();
      const clean = cleanComment(comment);
      const change = openChange(changeId);
      if (change.authorMemberId === me.id) {
        fail(
          403,
          'forbidden',
          'the author withdraws a change with cancel; rejecting is for the second person',
        );
      }
      return close(change, 'rejected', me, clean, 'change.rejected');
    },

    cancelPendingChange: async (changeId) => {
      const me = ctx.admin();
      const change = openChange(changeId);
      if (change.authorMemberId !== me.id) {
        fail(403, 'forbidden', 'only the author cancels a change');
      }
      return close(change, 'cancelled', me, '', 'change.cancelled');
    },

    getSecuritySettings: async () => {
      ctx.admin();
      return security();
    },

    saveSecuritySettings: async (input) => {
      const me = ctx.owner();
      checkSecurity(input);
      const token = input.notifyWebhook?.token ? input.notifyWebhook.token : null;
      // While four-eyes is on, its own switch is the first thing a lone attacker reaches for.
      if (p2.security.fourEyes) {
        const shown: SecuritySettings = {
          ...input,
          notifyWebhook: input.notifyWebhook ? { ...input.notifyWebhook, token: '' } : null,
        };
        return propose(
          me,
          'settings.security',
          input.fourEyes ? 'security settings: change' : 'security settings: switch four-eyes OFF',
          null,
          { kind: 'settings.security', input: shown, token },
          { ...shown },
        );
      }
      applySecurity(me, input, token);
      return { status: 'applied', value: security() };
    },

    diagnostics: async () => {
      ctx.admin();
      const servers = data.servers.map(agentView);
      return {
        serverVersion: '1.0.0',
        schemaVersion: 23,
        publicUrlHttps: p2.diagnostics.publicUrlHttps,
        insecureHttpOverride: p2.diagnostics.insecureHttpOverride,
        trustedProxyHops: p2.diagnostics.trustedProxyHops,
        proxyWarnings: [...p2.diagnostics.proxyWarnings],
        localLoginEnabled: true,
        scimEnabled: p2.scim.tokenCreatedAt !== null,
        fourEyes: p2.security.fourEyes,
        laggingServers: servers.filter((s) => s.agent.lagging).length,
        unreadNotifications: p2.notifications.filter((n) => !n.read).length,
        pendingChanges: p2.changes.filter((c) => c.status === 'pending' && c.expiresAt > now())
          .length,
        pendingAccessRequests: p2.accessRequests.filter(
          (r) => r.status === 'pending' && r.expiresAt > now(),
        ).length,
      };
    },

    rotateCa: async (kind) => {
      const me = ctx.owner();
      if (kind !== 'user' && kind !== 'host') {
        fail(400, 'invalid', 'the kind must be `user` or `host`');
      }
      const ofKind = data.cas.filter((c) => c.kind === kind && c.active);
      if (ofKind.length > 1) {
        fail(409, 'conflict', 'a rotation of this CA is still open: retire the previous CA first');
      }
      const previous = ofKind[0];
      if (!previous) fail(500, 'internal', `no active ${kind} CA`);
      const n = data.cas.filter((c) => c.kind === kind).length + 1;
      const fresh: CaInfo = {
        id: ctx.id(`ca-${kind}`),
        kind,
        publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${kind}${n}Rot${String(now()).slice(-6)}Mock jafari-team ${kind} CA ${data.space.slug} rotation ${n}`,
        fingerprint: `SHA256:${btoa(`${kind}-ca-${n}-${now()}`).replace(/=+$/, '')}`,
        signer: previous.signer,
        createdAt: Math.max(now(), previous.createdAt + 1),
        active: true,
        state: 'signing',
        retiredAt: null,
        neededUntil: null,
        blockers: [],
      };
      previous.state = 'trust-only';
      data.cas.unshift(fresh);
      // In the mock the agents that are in touch apply the new host certificate
      // at once; the others keep the previous host CA needed.
      p2.caNeeds[previous.id ?? ''] =
        kind === 'user'
          ? { certsValidUntil: now() + 12 * 3600, hosts: [] }
          : {
              certsValidUntil: null,
              hosts: data.servers
                .map(agentView)
                .filter((s) => s.agent.enrolled && s.agent.lagging)
                .map((s) => s.name),
            };
      ctx.log(me, 'ca.rotate.start', {
        kind,
        fingerprint: fresh.fingerprint,
        previousFingerprint: previous.fingerprint,
        signer: fresh.signer,
      });
      raise(
        'ca.rotation.started',
        'warning',
        `Rotation of the ${kind} CA was started by ${me.login}`,
        {
          memberId: me.id,
          details: {
            kind,
            fingerprint: fresh.fingerprint,
            previousFingerprint: previous.fingerprint,
          },
        },
      );
      return caList();
    },

    retireCa: async (caId) => {
      const me = ctx.owner();
      const ca = data.cas.find((c) => c.id === caId);
      if (!ca) fail(404, 'not_found', 'CA not found');
      if (ca.state === 'retired') fail(409, 'conflict', 'this CA is retired already');
      if (ca.state === 'signing') {
        fail(409, 'conflict', 'this CA signs new certificates: start a rotation first');
      }
      const blockers = caList().find((c) => c.id === caId)?.blockers ?? [];
      if (blockers.length) {
        fail(409, 'conflict', `this CA is still needed: ${blockers.join('; ')}`);
      }
      ca.state = 'retired';
      ca.active = false;
      ca.retiredAt = now();
      ctx.log(me, 'ca.retire', { kind: ca.kind, fingerprint: ca.fingerprint });
      raise('ca.retired', 'warning', `The previous ${ca.kind} CA was retired by ${me.login}`, {
        memberId: me.id,
        details: { kind: ca.kind, fingerprint: ca.fingerprint },
      });
      return caList();
    },

    emergencyRetireCa: async (caId, req) => {
      const me = ctx.owner();
      const reason = emergencyReason(req.reason);
      const ca = emergencyTarget(caId, req.fingerprint);
      if (p2.security.fourEyes) {
        return propose(
          me,
          'ca.emergency_retire',
          `emergency retirement of the previous ${ca.kind} CA ${ca.fingerprint}`,
          ca.id ?? null,
          { kind: 'ca.emergency_retire', id: ca.id ?? '', fingerprint: ca.fingerprint, reason },
          { kind: ca.kind, fingerprint: ca.fingerprint, reason },
        );
      }
      return { status: 'applied', value: retireEmergency(me, ca, reason) };
    },

    listNotifications: async (query = {}) => {
      ctx.reader();
      const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
      const kind = query.kind ?? '';
      return p2.notifications
        .filter((n) => !query.unread || !n.read)
        .filter((n) =>
          !kind
            ? true
            : kind.endsWith('*')
              ? n.kind.startsWith(kind.slice(0, -1))
              : n.kind === kind,
        )
        .slice(0, limit);
    },

    readNotification: async (notificationId) => {
      const me = ctx.admin();
      const n = find(p2.notifications, notificationId, 'notification');
      if (!n.read) Object.assign(n, { read: true, readByLogin: me.login, readAt: now() });
      return n;
    },

    readAllNotifications: async () => {
      const me = ctx.admin();
      for (const n of p2.notifications) {
        if (!n.read) Object.assign(n, { read: true, readByLogin: me.login, readAt: now() });
      }
    },

    listBreakGlass: async () => {
      ctx.reader();
      // The server never answers which CA signed it.
      return p2.breakGlass.map(publicBreakGlass);
    },

    pageBreakGlass: async (query) => {
      ctx.reader();
      // `ops::break_glass_list`: the state by the server's clock.
      const t = now();
      const state = (c: BreakGlassCertificate) =>
        c.revokedAt !== null ? 'revoked' : c.validBefore > t ? 'valid' : 'expired';
      return paginate(p2.breakGlass.map(publicBreakGlass), query, {
        filter: (c) => !query.state || state(c) === query.state,
        search: (c) => [c.label, c.justification, c.issuedByLogin, String(c.serial), c.fingerprint],
        sorts: {
          label: (c) => c.label,
          issued: (c) => c.issuedAt,
          used: (c) => c.lastUsedAt,
        },
        tags: (c, add) => {
          add(state(c));
          add('used', c.lastUsedAt !== null);
        },
      });
    },

    issueBreakGlass: async (input) => {
      const me = ctx.owner();
      const label = input.label.trim();
      if (!LABEL_RE.test(label)) {
        fail(400, 'invalid', 'the label must be 1-32 letters, digits, `-`, `_` or `.`');
      }
      // `admin::clean_text(&input.justification, 500, …)`: required since phase 3.
      const justification = (input.justification ?? '').trim();
      if (
        justification === '' ||
        [...justification].length > COMMENT_MAX ||
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f\u007f-\u009f]/.test(justification)
      ) {
        fail(
          400,
          'invalid',
          'the justification must be 1–500 characters without control characters',
        );
      }
      const key = input.publicKey.trim();
      if (!ED25519_RE.test(key)) fail(400, 'invalid', 'not an OpenSSH ed25519 public key');
      const days = input.ttlDays ?? p2.security.breakGlassTtlDays;
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        fail(400, 'invalid', 'ttlDays must be between 1 and 90');
      }
      if (data.devices.some((d) => d.publicKey.split(' ')[1] === key.split(' ')[1])) {
        fail(409, 'conflict', 'this key is registered as a device key: generate a separate one');
      }
      const live = p2.breakGlass.filter((b) => b.revokedAt === null && b.validBefore > now());
      if (live.some((b) => b.label === label)) {
        fail(
          409,
          'conflict',
          'a valid break-glass certificate with this label exists: revoke it first',
        );
      }
      if (live.length >= MAX_BREAK_GLASS) {
        fail(409, 'conflict', 'too many valid break-glass certificates: revoke one first');
      }
      const serial = (data.nextSerial += 1);
      const signing = data.cas.find((c) => c.kind === 'user' && c.state === 'signing');
      const info = {
        id: ctx.id('bg'),
        serial,
        keyId: `break-glass@${data.space.slug}/${label}/${serial}`,
        label,
        fingerprint: `SHA256:${btoa(key.split(' ')[1] ?? key)
          .replace(/=+$/, '')
          .slice(-43)}`,
        issuedByMemberId: me.id,
        issuedByLogin: me.login,
        issuedAt: now(),
        validBefore: now() + days * 86_400,
        revokedAt: null,
        revokedByLogin: null,
        lastUsedAt: null,
        justification,
      };
      p2.breakGlass.unshift({ ...info, caId: signing?.id ?? '' });
      const details = {
        id: info.id,
        serial,
        keyId: info.keyId,
        label,
        fingerprint: info.fingerprint,
        validBefore: info.validBefore,
        justification,
      };
      const record = ctx.log(me, 'breakglass.issued', details);
      raise(
        'breakglass.issued',
        'critical',
        `Break-glass certificate \`${label}\` was issued by ${me.login} (${days} days)`,
        { memberId: me.id, details, auditSeq: record.seq },
      );
      const blob = btoa(`${info.keyId}|${key}|${info.validBefore}`).replace(/=+$/, '');
      return {
        certificate: `ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t${blob} ${info.keyId}`,
        info,
      };
    },

    revokeBreakGlass: async (bgId, comment) => {
      const me = ctx.owner();
      const reason = cleanComment(comment);
      const bg = find(p2.breakGlass, bgId, 'break-glass certificate');
      if (bg.revokedAt !== null) fail(409, 'conflict', 'this certificate is revoked already');
      bg.revokedAt = now();
      bg.revokedByLogin = me.login;
      ctx.addRevocation(
        me,
        'certificate',
        String(bg.serial),
        reason || 'break-glass certificate revoked',
      );
      p2.krlChangedAt = now();
      const details = { id: bg.id, serial: bg.serial, keyId: bg.keyId, label: bg.label, reason };
      const record = ctx.log(me, 'breakglass.revoked', details);
      raise(
        'breakglass.revoked',
        'warning',
        `Break-glass certificate \`${bg.label}\` was revoked by ${me.login}`,
        { memberId: me.id, details, auditSeq: record.seq },
      );
      return publicBreakGlass(bg);
    },

    scimStatus: async () => {
      ctx.admin();
      return {
        enabled: p2.scim.tokenCreatedAt !== null,
        baseUrl: `${data.space.publicUrl}/scim/v2`,
        tokenCreatedAt: p2.scim.tokenCreatedAt,
        tokenLastUsedAt: p2.scim.tokenLastUsedAt,
        users: p2.scim.users,
        groups: p2.scim.groups,
      };
    },

    createScimToken: async () => {
      const me = ctx.owner();
      const rotated = p2.scim.tokenCreatedAt !== null;
      p2.scim.tokenCreatedAt = now();
      p2.scim.tokenLastUsedAt = null;
      ctx.log(me, rotated ? 'scim.token.rotate' : 'scim.token.create', {});
      // A fresh value on every call, like the server's 32 random bytes.
      const bytes = crypto.getRandomValues(new Uint8Array(40));
      const random = Array.from(bytes, (b) =>
        'abcdefghijkmnopqrstuvwxyz23456789'.charAt(b % 33),
      ).join('');
      return {
        token: `jtscim_${random}`,
        baseUrl: `${data.space.publicUrl}/scim/v2`,
        createdAt: now(),
      };
    },

    deleteScimToken: async () => {
      const me = ctx.owner();
      if (p2.scim.tokenCreatedAt !== null) {
        p2.scim.tokenCreatedAt = null;
        p2.scim.tokenLastUsedAt = null;
        ctx.log(me, 'scim.token.delete', {});
      }
    },
  };

  return { api, propose, raise, agentView, caList, privileged };
}
