import type {
  AccessRequest,
  AuditRecord,
  BreakGlassCertificate,
  CaInfo,
  Notification,
  PendingChange,
  PolicyInput,
  Role,
  SecuritySettings,
  TeamServerInput,
} from '@jafari-terminal/shared-types/team';

/**
 * Phase 2 state of mock mode: access on request, four-eyes, CA rotation,
 * notifications, break-glass, SCIM. Every list starts with the states the
 * screens must show (pending, decided, expired, blocked …).
 */

/** What an approved pending change does (the server's `changes::Action`). */
export type MockAction =
  | { kind: 'policy.create'; input: PolicyInput }
  | { kind: 'policy.update'; id: string; input: PolicyInput }
  | { kind: 'server.update'; id: string; input: TeamServerInput }
  | { kind: 'member.role'; id: string; role: Role }
  | { kind: 'member.credentials.reset'; id: string; password: string | null; resetTotp: boolean }
  | { kind: 'settings.security'; input: SecuritySettings; token: string | null }
  | { kind: 'ca.emergency_retire'; id: string; fingerprint: string; reason: string };

export interface MockBreakGlass extends BreakGlassCertificate {
  /** CA that signed it: a live one keeps that CA from being retired. */
  caId: string;
}

export interface MockPhase2 {
  security: SecuritySettings;
  /** Webhook token as stored (never answered). */
  notifyToken: string;
  /** When the KRL version last changed: a server behind it lags after `revocationLagSecs`. */
  krlChangedAt: number;
  changes: PendingChange[];
  changeActions: Record<string, MockAction>;
  accessRequests: AccessRequest[];
  notifications: Notification[];
  breakGlass: MockBreakGlass[];
  scim: {
    tokenCreatedAt: number | null;
    tokenLastUsedAt: number | null;
    users: number;
    groups: number;
  };
  /** Why a trust-only CA is still needed, besides break-glass certificates. */
  caNeeds: Record<string, { certsValidUntil: number | null; hosts: string[] }>;
  diagnostics: {
    proxyWarnings: string[];
    insecureHttpOverride: boolean;
    publicUrlHttps: boolean;
    trustedProxyHops: number;
  };
  /** Credential resets, for «full reset» within 24 hours. */
  resets: Record<string, { passwordAt: number | null; totpAt: number | null }>;
}

export const DEFAULT_SECURITY: SecuritySettings = {
  fourEyes: false,
  pendingChangeTtlSecs: 7 * 86_400,
  accessRequestTtlSecs: 86_400,
  revocationLagSecs: 300,
  agentSilenceSecs: 600,
  breakGlassTtlDays: 30,
  notifyWebhook: null,
};

const PUB = 'AAAAC3NzaC1lZDI1NTE5AAAAI';

type AuditSeed = Omit<AuditRecord, 'seq' | 'hash'>;

export function createPhase2Seed(now: number, fourEyes: boolean) {
  const min = 60;
  const hour = 3600;
  const day = 86_400;

  const security: SecuritySettings = {
    ...DEFAULT_SECURITY,
    fourEyes,
    notifyWebhook: { url: 'https://hooks.acme.example/jafari-team', token: '' },
  };

  /** CA rotation of the user CA started four days ago and is still open. */
  const cas: CaInfo[] = [
    {
      id: 'ca-user-3',
      kind: 'user',
      publicKey: `ssh-ed25519 ${PUB}u3MkqvXpX3q0nP1ZbQ6s9rF4yH2kL8wE5tA7cD1fG jafari-team user CA acme 2026-12`,
      fingerprint: 'SHA256:Qm9vN2t5d0xhR2c4RjNqTUt1ZXlQdXJwbGVaYXp5MHg',
      signer: 'pkcs11',
      createdAt: now - 4 * day,
      active: true,
      state: 'signing',
      retiredAt: null,
      neededUntil: null,
      blockers: [],
    },
    {
      id: 'ca-user-2',
      kind: 'user',
      publicKey: `ssh-ed25519 ${PUB}u2Hd8Kq1WmZr5Tn0LpXc3Vb7Ys9Ae4Gf6Jh2Ni8Ok jafari-team user CA acme 2026`,
      fingerprint: 'SHA256:dXNlckNBMjAyNkFjbWVQcmV2aW91c0tleUZwMDAwMDE',
      signer: 'file',
      createdAt: now - 400 * day,
      active: true,
      state: 'trust-only',
      retiredAt: null,
      neededUntil: null,
      blockers: [],
    },
    {
      id: 'ca-user-1',
      kind: 'user',
      publicKey: `ssh-ed25519 ${PUB}u1Pz4Rt6Yu8Io0Pa2Sd4Fg6Hj8Kl0Zx2Cv4Bn6Mq8 jafari-team user CA acme 2024`,
      fingerprint: 'SHA256:b2xkVXNlckNBMjAyNFJldGlyZWRGb3JIaXN0b3J5MDE',
      signer: 'file',
      createdAt: now - 800 * day,
      active: false,
      state: 'retired',
      retiredAt: now - 395 * day,
      neededUntil: null,
      blockers: [],
    },
    {
      id: 'ca-host-1',
      kind: 'host',
      publicKey: `ssh-ed25519 ${PUB}h1Wq2Er4Ty6Ui8Op0As2Df4Gh6Jk8Lz0Xc2Vb4Nm6Q jafari-team host CA acme 2026`,
      fingerprint: 'SHA256:aG9zdENBMjAyNkFjbWVTaWduaW5nS2V5RnAwMDAwMDE',
      signer: 'pkcs11',
      createdAt: now - 100 * day,
      active: true,
      state: 'signing',
      retiredAt: null,
      neededUntil: null,
      blockers: [],
    },
  ];

  const breakGlass: MockBreakGlass[] = [
    {
      id: 'bg-1',
      serial: 1041,
      keyId: 'break-glass@acme/safe-2026/1041',
      label: 'safe-2026',
      fingerprint: 'SHA256:YnJlYWtHbGFzc1NhZmUyMDI2T2xkQ0FGcDAwMDAwMDE',
      issuedByMemberId: 'm-olga',
      issuedByLogin: 'olga',
      issuedAt: now - 60 * day,
      validBefore: now + 30 * day,
      revokedAt: null,
      revokedByLogin: null,
      lastUsedAt: null,
      // Issued before the justification was asked: the server answers it empty.
      justification: '',
      caId: 'ca-user-2',
    },
    {
      id: 'bg-2',
      serial: 1098,
      keyId: 'break-glass@acme/safe-1/1098',
      label: 'safe-1',
      fingerprint: 'SHA256:YnJlYWtHbGFzc1NhZmUxTmV3Q0FGcDAwMDAwMDAwMDE',
      issuedByMemberId: 'm-olga',
      issuedByLogin: 'olga',
      issuedAt: now - 3 * day,
      validBefore: now + 27 * day,
      revokedAt: null,
      revokedByLogin: null,
      lastUsedAt: now - 2 * day,
      justification: 'User CA rotation: the old safe certificate stops working, ticket OPS-412',
      caId: 'ca-user-3',
    },
    {
      id: 'bg-3',
      serial: 1012,
      keyId: 'break-glass@acme/safe-0/1012',
      label: 'safe-0',
      fingerprint: 'SHA256:YnJlYWtHbGFzc1NhZmUwUmV2b2tlZEZwMDAwMDAwMDE',
      issuedByMemberId: 'm-olga',
      issuedByLogin: 'olga',
      issuedAt: now - 120 * day,
      validBefore: now - 30 * day,
      revokedAt: now - 70 * day,
      revokedByLogin: 'olga',
      lastUsedAt: null,
      caId: 'ca-user-2',
    },
  ];

  const prodJit: PolicyInput = {
    name: 'Production on request',
    subjects: { memberIds: [], roles: [], idpGroups: ['backend'] },
    environments: ['production'],
    groupIds: ['g-billing'],
    ttlSecs: 30 * min,
    permitPortForwarding: false,
    permitAgentForwarding: false,
    sourceAddresses: ['10.0.0.0/8'],
    enabled: true,
    requiresApproval: true,
    approverMemberIds: ['m-daniyar'],
    maxRequestSecs: 4 * hour,
  };

  const request = (
    id: string,
    memberId: string,
    login: string,
    target:
      { environment: 'production' } | { groupId: string; principal: string; groupName: string },
    durationSecs: number,
    reason: string,
    createdAgo: number,
    extra: Partial<AccessRequest> = {},
  ): AccessRequest => ({
    id,
    memberId,
    memberLogin: login,
    policyId: 'p-prod-jit',
    policyName: prodJit.name,
    environment: 'environment' in target ? target.environment : null,
    groupId: 'groupId' in target ? target.groupId : null,
    principal: 'environment' in target ? 'env-prod' : target.principal,
    durationSecs,
    reason,
    status: 'pending',
    createdAt: now - createdAgo,
    expiresAt: now - createdAgo + security.accessRequestTtlSecs,
    decidedByMemberId: null,
    decidedByLogin: null,
    decidedAt: null,
    comment: '',
    grantExpiresAt: null,
    // The group's name as it was when asked; absent for an environment.
    ...('groupName' in target ? { groupName: target.groupName } : {}),
    ...extra,
  });
  const prod = { environment: 'production' } as const;
  const billing = { groupId: 'g-billing', principal: 'grp-billing', groupName: 'Billing' };
  const decided = (by: string, login: string, at: number, comment = '') => ({
    decidedByMemberId: by,
    decidedByLogin: login,
    decidedAt: at,
    comment,
  });

  const accessRequests: AccessRequest[] = [
    request(
      'ar-7',
      'm-alice',
      'alice',
      prod,
      hour,
      'INC-2041: invoices stuck in the billing queue',
      12 * min,
    ),
    request(
      'ar-6',
      'm-daniyar',
      'daniyar',
      billing,
      2 * hour,
      'CHG-311: rotate the billing DB credentials',
      40 * min,
    ),
    request(
      'ar-5',
      'm-alice',
      'alice',
      billing,
      hour,
      'INC-2039: replica lag on billing-prod-2',
      80 * min,
      {
        status: 'approved',
        ...decided('m-timur', 'timur', now - 20 * min, 'Incident is open, go ahead'),
        grantExpiresAt: now + 40 * min,
      },
    ),
    request(
      'ar-4',
      'm-daniyar',
      'daniyar',
      prod,
      4 * hour,
      'Check a slow query in production',
      day + 2 * hour,
      {
        status: 'denied',
        ...decided('m-olga', 'olga', now - day, 'Reproduce it on staging first'),
      },
    ),
    request(
      'ar-3',
      'm-alice',
      'alice',
      prod,
      30 * min,
      'Look at the logs of the nightly export',
      2 * day,
      {
        expiresAt: now - day,
      },
    ),
    request(
      'ar-2',
      'm-daniyar',
      'daniyar',
      billing,
      3 * hour,
      'CHG-298: billing schema migration',
      3 * day,
      {
        status: 'revoked',
        ...decided(
          'm-timur',
          'timur',
          now - 3 * day + 10 * min,
          'Migration finished, access no longer needed',
        ),
        grantExpiresAt: now - 3 * day + hour,
      },
    ),
    request('ar-1', 'm-alice', 'alice', prod, hour, 'Wrong environment, sorry', 5 * day, {
      status: 'cancelled',
      decidedAt: now - 5 * day + 2 * min,
    }),
  ];

  const changeBase = {
    decidedByMemberId: null,
    decidedByLogin: null,
    decidedAt: null,
    comment: '',
  };
  const devopsProd: PolicyInput = {
    name: 'DevOps: production',
    subjects: { memberIds: [], roles: ['owner', 'admin'], idpGroups: ['devops'] },
    environments: ['production', 'staging'],
    groupIds: ['g-billing', 'g-web'],
    ttlSecs: 4 * hour,
    permitPortForwarding: false,
    permitAgentForwarding: false,
    sourceAddresses: [],
    enabled: true,
    requiresApproval: false,
    approverMemberIds: [],
    maxRequestSecs: 0,
  };
  const changes: PendingChange[] = [
    {
      id: 'pc-5',
      kind: 'member.role',
      summary: 'member alice: role member -> admin',
      targetId: 'm-alice',
      authorMemberId: 'm-olga',
      authorLogin: 'olga',
      createdAt: now - 30 * min,
      expiresAt: now - 30 * min + security.pendingChangeTtlSecs,
      status: 'pending',
      ...changeBase,
      change: { memberId: 'm-alice', login: 'alice', role: 'admin', previousRole: 'member' },
      before: { login: 'alice', role: 'member' },
    },
    {
      id: 'pc-4',
      kind: 'policy.update',
      summary: 'policy DevOps: production: change (grants production)',
      targetId: 'p-devops-prod',
      authorMemberId: 'm-timur',
      authorLogin: 'timur',
      createdAt: now - 2 * hour,
      expiresAt: now - 2 * hour + security.pendingChangeTtlSecs,
      status: 'pending',
      ...changeBase,
      change: { ...devopsProd },
    },
    {
      id: 'pc-3',
      kind: 'server.update',
      summary: 'server billing-prod-1: access to a production server',
      targetId: 's-billing-1',
      authorMemberId: 'm-timur',
      authorLogin: 'timur',
      createdAt: now - 3 * day - hour,
      expiresAt: now - 3 * day - hour + security.pendingChangeTtlSecs,
      status: 'approved',
      decidedByMemberId: 'm-olga',
      decidedByLogin: 'olga',
      decidedAt: now - 3 * day,
      comment: 'Matches CHG-290',
      change: { name: 'billing-prod-1', breakGlassUsers: ['root'], enforceCertificatesOnly: true },
      // Decided days ago: only the snapshot still knows what it replaced.
      before: { name: 'billing-prod-1', breakGlassUsers: [], enforceCertificatesOnly: true },
    },
    {
      id: 'pc-2',
      kind: 'settings.security',
      summary: 'security settings: switch four-eyes OFF',
      targetId: null,
      authorMemberId: 'm-olga',
      authorLogin: 'olga',
      createdAt: now - 6 * day,
      expiresAt: now - 6 * day + security.pendingChangeTtlSecs,
      status: 'rejected',
      decidedByMemberId: 'm-timur',
      decidedByLogin: 'timur',
      decidedAt: now - 6 * day + hour,
      comment: 'Not during the audit period',
      change: { ...security, fourEyes: false },
    },
    {
      id: 'pc-1',
      kind: 'member.credentials.reset',
      summary: 'member maria: reset password and second factor',
      targetId: 'm-maria',
      authorMemberId: 'm-timur',
      authorLogin: 'timur',
      createdAt: now - 12 * day,
      expiresAt: now - 5 * day,
      status: 'expired',
      ...changeBase,
      change: { memberId: 'm-maria', login: 'maria', password: true, totp: true, full: true },
      before: { login: 'maria', role: 'member', passwordSet: true, totpEnabled: true },
    },
  ];
  const changeActions: Record<string, MockAction> = {
    'pc-5': { kind: 'member.role', id: 'm-alice', role: 'admin' },
    'pc-4': { kind: 'policy.update', id: 'p-devops-prod', input: devopsProd },
  };

  const note = (
    id: string,
    agoSecs: number,
    kind: string,
    severity: 'info' | 'warning' | 'critical',
    title: string,
    extra: Partial<Notification> = {},
  ): Notification => ({
    id,
    at: now - agoSecs,
    kind,
    severity,
    title,
    memberId: null,
    serverId: null,
    details: {},
    read: false,
    readByLogin: null,
    readAt: null,
    delivery: 'delivered',
    // Linked to the seeded audit trail by `linkNotificationAudit`.
    auditSeq: null,
    ...extra,
  });
  const readBy = (login: string, at: number) => ({ read: true, readByLogin: login, readAt: at });
  const notifications: Notification[] = [
    note(
      'n-12',
      4 * min,
      'revocation.lag',
      'critical',
      'Server billing-prod-2 has not applied KRL version 14',
      {
        serverId: 's-billing-2',
        details: { reason: 'krl', krlVersion: 12, expectedKrlVersion: 14 },
        delivery: 'pending',
      },
    ),
    note(
      'n-11',
      12 * min,
      'approval.pending',
      'info',
      'alice asks for env-prod for 60 min: INC-2041',
      {
        memberId: 'm-alice',
        details: { requestId: 'ar-7', principal: 'env-prod', what: 'request' },
      },
    ),
    note(
      'n-10',
      20 * min,
      'access.production_granted',
      'warning',
      'timur approved production access `grp-billing` for alice (60 min)',
      {
        memberId: 'm-alice',
        details: {
          requestId: 'ar-5',
          principal: 'grp-billing',
          approvedBy: 'timur',
          standing: false,
        },
      },
    ),
    note(
      'n-9',
      30 * min,
      'approval.pending',
      'info',
      'A change by olga waits for a second approval: member alice: role member -> admin',
      {
        memberId: 'm-olga',
        details: { changeId: 'pc-5', kind: 'member.role', what: 'change' },
      },
    ),
    note(
      'n-8',
      47 * min,
      'revocation.lag',
      'critical',
      'Server web-prod-1: the agent has been silent for 47 min',
      {
        serverId: 's-web-1',
        details: { reason: 'silent' },
        delivery: 'failed',
      },
    ),
    note(
      'n-7',
      2 * hour,
      'agent.enforcement',
      'critical',
      'Server web-stage: certificates-only is not in effect',
      {
        serverId: 's-web-stage',
        details: {
          enforcement:
            'not in effect: sshd uses passwordauthentication yes … /etc/ssh/sshd_config.d/50-cloud-init.conf line 1 sets it',
        },
      },
    ),
    note(
      'n-6',
      3 * hour,
      'agent.error',
      'warning',
      'Server dev-sandbox: sshd -t failed after applying the bundle',
      {
        serverId: 's-dev-1',
        details: {
          error:
            'sshd -t: /etc/ssh/sshd_config line 88: Bad configuration option: PubkeyAcceptedAlgoritms',
        },
        ...readBy('timur', now - 2 * hour),
      },
    ),
    note(
      'n-5',
      2 * day,
      'breakglass.used',
      'critical',
      'BREAK-GLASS certificate `safe-1` was used on server billing-prod-1',
      {
        serverId: 's-billing-1',
        details: { label: 'safe-1', serial: 1098, osUser: 'root', sourceIp: '10.8.9.2' },
        ...readBy('olga', now - 2 * day + 600),
      },
    ),
    note(
      'n-4',
      3 * day,
      'breakglass.issued',
      'critical',
      'Break-glass certificate `safe-1` was issued by olga (30 days)',
      {
        memberId: 'm-olga',
        details: { id: 'bg-2', serial: 1098, label: 'safe-1' },
        ...readBy('olga', now - 3 * day + 60),
      },
    ),
    note(
      'n-3',
      4 * day,
      'ca.rotation.started',
      'warning',
      'Rotation of the user CA was started by olga',
      {
        memberId: 'm-olga',
        details: { kind: 'user' },
        ...readBy('timur', now - 4 * day + hour),
      },
    ),
    note(
      'n-2',
      5 * day,
      'login.lockout',
      'warning',
      'Account maria@acme.example is locked after 5 failed sign-ins',
      {
        memberId: 'm-maria',
        ...readBy('timur', now - 5 * day + hour),
        delivery: 'none',
      },
    ),
    note(
      'n-1',
      8 * day,
      'sshd.bypass',
      'warning',
      'Server web-stage: a login without a team certificate was accepted',
      {
        serverId: 's-web-stage',
        details: { osUser: 'www', sourceIp: '10.8.4.77', reason: 'Accepted password for www' },
        ...readBy('olga', now - 8 * day + hour),
      },
    ),
  ];

  const phase2: MockPhase2 = {
    security,
    notifyToken: 'hook-secret',
    krlChangedAt: now - 50 * min,
    changes,
    changeActions,
    accessRequests,
    notifications,
    breakGlass,
    scim: { tokenCreatedAt: now - 30 * day, tokenLastUsedAt: now - 35 * min, users: 5, groups: 4 },
    caNeeds: { 'ca-user-2': { certsValidUntil: null, hosts: [] } },
    diagnostics: {
      proxyWarnings: [
        "requests arrive with X-Forwarded-For, but trusted_proxy_hops is 0: every client is seen under the proxy's address (shared throttling, wrong addresses in the audit log). Set trusted_proxy_hops to the number of your reverse proxies",
      ],
      insecureHttpOverride: false,
      publicUrlHttps: true,
      trustedProxyHops: 0,
    },
    resets: {},
  };

  const prodJitPolicy = { id: 'p-prod-jit', ...prodJit };
  return { phase2, cas, prodJitPolicy };
}

/**
 * Seeded notifications that report an event with an audit record
 * (`Notice::audit` on the server): notification id → the record's kind and
 * the detail that identifies it. The rest are states the server noticed
 * itself and keep `auditSeq: null`.
 */
const NOTIFICATION_AUDIT: Record<string, { kind: string; key: string; value: unknown }> = {
  'n-11': { kind: 'access.request.create', key: 'requestId', value: 'ar-7' },
  'n-10': { kind: 'access.request.approved', key: 'requestId', value: 'ar-5' },
  'n-9': { kind: 'change.proposed', key: 'changeId', value: 'pc-5' },
  'n-5': { kind: 'breakglass.used', key: 'serial', value: 1098 },
  'n-4': { kind: 'breakglass.issued', key: 'id', value: 'bg-2' },
};

/** Fills `Notification.auditSeq` once the seeded audit trail has its sequence numbers. */
export function linkNotificationAudit(
  notifications: Notification[],
  audit: readonly AuditRecord[],
): void {
  for (const n of notifications) {
    const link = NOTIFICATION_AUDIT[n.id];
    if (!link) continue;
    const record = audit.find((r) => r.kind === link.kind && r.details[link.key] === link.value);
    n.auditSeq = record?.seq ?? null;
  }
}

/** Audit records of phase 2 kinds, merged into the seed's trail by time. */
export function phase2AuditSeed(
  now: number,
  who: (id: string) => { memberId: string; memberLogin: string | null },
  on: (id: string) => {
    serverId: string;
    serverName: string | null;
    environment: AuditRecord['environment'];
  },
): AuditSeed[] {
  const min = 60;
  const hour = 3600;
  const day = 86_400;
  const base = {
    memberId: null,
    memberLogin: null,
    deviceId: null,
    serverId: null,
    serverName: null,
    environment: null,
  } as const;
  return [
    {
      ...base,
      at: now - 4 * day,
      source: 'server',
      kind: 'ca.rotate.start',
      ...who('m-olga'),
      details: { kind: 'user', signer: 'pkcs11' },
    },
    {
      ...base,
      at: now - 3 * day,
      source: 'server',
      kind: 'breakglass.issued',
      ...who('m-olga'),
      details: { id: 'bg-2', serial: 1098, keyId: 'break-glass@acme/safe-1/1098', label: 'safe-1' },
    },
    {
      ...base,
      at: now - 3 * day + 60,
      source: 'server',
      kind: 'change.approved',
      ...who('m-olga'),
      details: {
        changeId: 'pc-3',
        kind: 'server.update',
        author: 'timur',
        comment: 'Matches CHG-290',
      },
    },
    {
      ...base,
      at: now - 2 * day,
      source: 'agent',
      kind: 'breakglass.used',
      ...on('s-billing-1'),
      details: {
        osUser: 'root',
        keyId: 'break-glass@acme/safe-1/1098',
        serial: 1098,
        label: 'safe-1',
        sourceIp: '10.8.9.2',
        revoked: false,
        unverified: false,
      },
    },
    {
      ...base,
      at: now - day - 3 * hour,
      source: 'server',
      kind: 'scim.user.create',
      details: { login: 'erlan', email: 'erlan@acme.example', externalId: 'f3a1c2d4' },
    },
    {
      ...base,
      at: now - 5 * hour,
      source: 'agent',
      kind: 'sshd.accepted',
      ...on('s-web-stage'),
      details: {
        osUser: 'deploy',
        keyId: 'alice@acme/laptop-1/1080',
        serial: 1080,
        sourceIp: '10.8.2.40',
        reason: 'unverified log line',
        unverified: true,
        claimedMemberId: 'm-alice',
      },
    },
    {
      ...base,
      at: now - 2 * hour,
      source: 'agent',
      kind: 'agent.enforcement',
      ...on('s-web-stage'),
      details: {
        enforcement:
          'not in effect: sshd uses passwordauthentication yes … /etc/ssh/sshd_config.d/50-cloud-init.conf line 1 sets it',
      },
    },
    {
      ...base,
      at: now - 2 * hour + 30,
      source: 'server',
      kind: 'change.proposed',
      ...who('m-timur'),
      details: {
        changeId: 'pc-4',
        kind: 'policy.update',
        summary: 'policy DevOps: production: change (grants production)',
      },
    },
    {
      ...base,
      at: now - 80 * min,
      source: 'server',
      kind: 'access.request.create',
      ...who('m-alice'),
      details: { requestId: 'ar-5', principal: 'grp-billing', durationSecs: hour },
    },
    {
      ...base,
      at: now - 50 * min + 20,
      source: 'agent',
      kind: 'sshd.terminated',
      ...on('s-billing-1'),
      details: {
        osUser: 'deploy',
        serial: 1087,
        keyId: 'timur@acme/timur-ws/1087',
        reason: 'certificate revoked',
      },
    },
    {
      ...base,
      at: now - 47 * min,
      source: 'agent',
      kind: 'sshd.revoked_active',
      ...on('s-web-1'),
      details: {
        osUser: 'www',
        serial: 1087,
        keyId: 'timur@acme/timur-ws/1087',
        reason: 'kill failed: EPERM',
      },
    },
    {
      ...base,
      at: now - 30 * min,
      source: 'server',
      kind: 'change.proposed',
      ...who('m-olga'),
      details: {
        changeId: 'pc-5',
        kind: 'member.role',
        summary: 'member alice: role member -> admin',
      },
    },
    {
      ...base,
      at: now - 20 * min,
      source: 'server',
      kind: 'access.request.approved',
      ...who('m-alice'),
      details: { requestId: 'ar-5', principal: 'grp-billing', decidedBy: 'timur' },
    },
    {
      ...base,
      at: now - 12 * min,
      source: 'server',
      kind: 'access.request.create',
      ...who('m-alice'),
      details: { requestId: 'ar-7', principal: 'env-prod', durationSecs: hour },
    },
    {
      ...base,
      at: now - 4 * min + 1,
      source: 'server',
      kind: 'agent.lagging',
      ...on('s-billing-2'),
      details: { reason: 'krl', krlVersion: 12, expectedKrlVersion: 14 },
    },
  ];
}
