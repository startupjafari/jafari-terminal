import type {
  AuditRecord,
  CaInfo,
  Device,
  Environment,
  Member,
  Policy,
  PresenceEntry,
  Revocation,
  ServerGroup,
  SpaceSettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { createGatewaySeed, type MockGatewayState } from './seed-gateway';
import {
  createPhase2Seed,
  linkNotificationAudit,
  phase2AuditSeed,
  type MockPhase2,
} from './seed-phase2';

/**
 * Seed data of mock mode: a small fictional company («Acme») with every state
 * the screens have to show: pending and disabled devices, a deactivated
 * member, agents that lag behind the KRL or went silent, a disabled policy,
 * audit records from all three sources. Times are relative to `now`.
 */
export interface MockData {
  krlVersion: number;
  members: Member[];
  /** Local-account state per member id (mock only). */
  credentials: Record<string, MockCredential>;
  devices: Device[];
  groups: ServerGroup[];
  servers: TeamServer[];
  policies: Policy[];
  revocations: Revocation[];
  presence: PresenceEntry[];
  audit: AuditRecord[];
  cas: CaInfo[];
  settings: SpaceSettings;
  nextId: number;
  nextSerial: number;
  /** Phase 2: access requests, four-eyes, notifications, break-glass, SCIM. */
  phase2: MockPhase2;
  /** Phase 3: gateways, gateway settings, sessions and their recordings. */
  gateway: MockGatewayState;
}

/**
 * A local account as the real server keeps it: a password that may be an
 * initial one (must be changed at first sign-in) and a TOTP enrolment that is
 * pending until the first right code. The mock does not compute TOTP: every
 * enrolled or enrolling account accepts `MOCK_TOTP`.
 */
export interface MockCredential {
  password: string;
  mustChangePassword: boolean;
  totpConfirmed: boolean;
  /** Wrong attempts in a row; from the fifth the account answers `rate_limited`. */
  failures: number;
}

export const MOCK_PASSWORD = 'demo';
export const MOCK_TOTP = '123456';
/** Base32 secret shown by the mock's TOTP enrolment step. */
export const MOCK_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
/** Initial password of the seeded member who has never signed in (`erlan`). */
export const MOCK_INITIAL_PASSWORD = 'welcome-erlan';

/** Not a real hash: a deterministic 64-hex string so the chain looks and links like one. */
export function fakeHash(input: string): string {
  let out = '';
  let h = 0x811c9dc5;
  for (let round = 0; round < 8; round += 1) {
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i) + round;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

export function appendAudit(
  data: MockData,
  record: Omit<AuditRecord, 'seq' | 'hash'>,
): AuditRecord {
  const prev = data.audit[data.audit.length - 1];
  const seq = (prev?.seq ?? 0) + 1;
  const hash = fakeHash(
    `${prev?.hash ?? ''}|${seq}|${record.at}|${record.kind}|${JSON.stringify(record.details)}`,
  );
  const full: AuditRecord = { ...record, seq, hash };
  data.audit.push(full);
  return full;
}

const KEY_A = 'AAAAC3NzaC1lZDI1NTE5AAAAI';

function pub(tag: string, comment: string): string {
  return `ssh-ed25519 ${KEY_A}${fakeHash(tag).slice(0, 43)} ${comment}`;
}

function fp(tag: string): string {
  return `SHA256:${btoa(fakeHash(`fp${tag}`).slice(0, 32))
    .replace(/=+$/, '')
    .slice(0, 43)}`;
}

export function createSeed(now: number, options: { fourEyes?: boolean } = {}): MockData {
  const min = 60;
  const hour = 3600;
  const day = 86400;

  const member = (
    id: string,
    login: string,
    displayName: string,
    role: Member['role'],
    extra: Partial<Member> = {},
  ): Member => ({
    id,
    login,
    email: `${login}@acme.example`,
    displayName,
    role,
    active: true,
    idpGroups: [],
    createdAt: now - 90 * day,
    lastSeenAt: now - 5 * min,
    ...extra,
  });

  const members: Member[] = [
    member('m-olga', 'olga', 'Olga Petrova', 'owner', {
      idpGroups: ['devops'],
      lastSeenAt: now - 40,
    }),
    member('m-timur', 'timur', 'Timur Akhmetov', 'admin', {
      idpGroups: ['devops'],
      lastSeenAt: now - 12 * min,
    }),
    member('m-alice', 'alice', 'Alice Kim', 'member', {
      idpGroups: ['backend', 'billing'],
      lastSeenAt: now - 2 * min,
    }),
    member('m-daniyar', 'daniyar', 'Daniyar Serikov', 'member', {
      idpGroups: ['backend'],
      lastSeenAt: now - 3 * hour,
    }),
    member('m-maria', 'maria', 'Maria Ivanova', 'member', {
      idpGroups: ['qa'],
      lastSeenAt: now - 26 * hour,
    }),
    member('m-erlan', 'erlan', 'Erlan Nurlanov', 'member', {
      idpGroups: ['frontend'],
      lastSeenAt: null,
      createdAt: now - 2 * day,
    }),
    member('m-ivan', 'ivan', 'Ivan Sokolov', 'member', {
      idpGroups: ['backend'],
      active: false,
      lastSeenAt: now - 9 * day,
    }),
    member('m-aigerim', 'aigerim', 'Aigerim Bekova', 'auditor', {
      idpGroups: ['security'],
      lastSeenAt: now - 50 * min,
    }),
  ];

  const credentials: MockData['credentials'] = {};
  for (const m of members) {
    credentials[m.id] = {
      password: MOCK_PASSWORD,
      mustChangePassword: false,
      totpConfirmed: true,
      failures: 0,
    };
  }
  // Invited two days ago, never signed in: initial password, no second factor yet.
  credentials['m-erlan'] = {
    password: MOCK_INITIAL_PASSWORD,
    mustChangePassword: true,
    totpConfirmed: false,
    failures: 0,
  };

  const device = (
    id: string,
    memberId: string,
    name: string,
    platform: string,
    status: Device['status'],
    createdAgo: number,
    certAgo: number | null,
  ): Device => ({
    id,
    memberId,
    name,
    platform,
    publicKey: pub(id, `${name}`),
    fingerprint: fp(id),
    status,
    createdAt: now - createdAgo,
    lastCertificateAt: certAgo === null ? null : now - certAgo,
  });

  const devices: Device[] = [
    device('d-olga-mbp', 'm-olga', 'olga-mbp', 'macos', 'active', 80 * day, 2 * hour),
    device('d-timur-ws', 'm-timur', 'timur-ws', 'linux', 'active', 75 * day, 5 * hour),
    device('d-alice-laptop', 'm-alice', 'laptop-1', 'windows', 'active', 60 * day, 40 * min),
    device('d-alice-home', 'm-alice', 'home-pc', 'windows', 'pending', 3 * hour, null),
    device('d-daniyar-mbp', 'm-daniyar', 'daniyar-mbp', 'macos', 'active', 45 * day, 4 * hour),
    device('d-maria-laptop', 'm-maria', 'maria-laptop', 'linux', 'active', 30 * day, 27 * hour),
    device('d-erlan-laptop', 'm-erlan', 'erlan-laptop', 'macos', 'pending', 20 * min, null),
    device('d-ivan-laptop', 'm-ivan', 'ivan-laptop', 'windows', 'disabled', 120 * day, 9 * day),
  ];

  const groups: ServerGroup[] = [
    { id: 'g-billing', name: 'Billing', principal: 'grp-billing' },
    { id: 'g-web', name: 'Web', principal: 'grp-web' },
    { id: 'g-data', name: 'Data platform', principal: 'grp-data' },
  ];

  const krlVersion = 14;

  const server = (
    id: string,
    name: string,
    host: string,
    environment: Environment,
    groupId: string | null,
    osUsers: TeamServer['osUsers'],
    agent: TeamServer['agent'],
    notes = '',
    port = 22,
  ): TeamServer => ({
    id,
    name,
    host,
    port,
    environment,
    groupId,
    osUsers,
    notes,
    agent,
    createdAt: now - 70 * day,
    enforceCertificatesOnly: false,
    breakGlassUsers: [],
  });

  const healthy: TeamServer['agent'] = {
    enrolled: true,
    lastSeenAt: now - 18,
    krlVersion,
    sshdVersion: 'OpenSSH_9.6p1',
    hostCertificate: true,
    lastError: '',
    appliedConfigVersion: 41,
    expectedConfigVersion: 41,
    sshdOk: true,
    agentVersion: '1.0.0',
    enforcement: 'off',
    enforcementAt: now - 20 * day,
  };

  const servers: TeamServer[] = [
    server(
      's-billing-1',
      'billing-prod-1',
      'billing-1.prod.acme.example',
      'production',
      'g-billing',
      [
        { user: 'deploy', principals: ['env-prod', 'grp-billing'] },
        { user: 'root', principals: ['grp-billing'] },
      ],
      healthy,
      'Primary billing node',
    ),
    server(
      's-billing-2',
      'billing-prod-2',
      'billing-2.prod.acme.example',
      'production',
      'g-billing',
      [{ user: 'deploy', principals: ['env-prod', 'grp-billing'] }],
      { ...healthy, lastSeenAt: now - 25, krlVersion: krlVersion - 2 },
      'Replica',
    ),
    server(
      's-web-1',
      'web-prod-1',
      'web-1.prod.acme.example',
      'production',
      'g-web',
      [{ user: 'www', principals: ['env-prod', 'grp-web'] }],
      { ...healthy, lastSeenAt: now - 47 * min, krlVersion: krlVersion - 1 },
    ),
    server(
      's-web-stage',
      'web-stage',
      'web.stage.acme.example',
      'staging',
      'g-web',
      [
        { user: 'www', principals: ['env-staging'] },
        { user: 'deploy', principals: ['env-staging', 'grp-web'] },
      ],
      { ...healthy, lastSeenAt: now - 9 },
    ),
    server(
      's-etl-stage',
      'etl-stage',
      '10.20.4.17',
      'staging',
      'g-data',
      [{ user: 'etl', principals: ['env-staging', 'grp-data'] }],
      { ...healthy, lastSeenAt: now - 22, sshdVersion: 'OpenSSH_8.9p1' },
      '',
      2222,
    ),
    server(
      's-dev-1',
      'dev-sandbox',
      'sandbox.dev.acme.example',
      'development',
      null,
      [{ user: 'dev', principals: ['env-dev'] }],
      { ...healthy, lastSeenAt: now - 14, hostCertificate: false },
    ),
    server(
      's-qa-1',
      'qa-runner',
      'qa-1.test.acme.example',
      'testing',
      null,
      [{ user: 'qa', principals: ['env-test'] }],
      {
        enrolled: false,
        lastSeenAt: null,
        krlVersion: null,
        sshdVersion: null,
        hostCertificate: false,
      },
      'Agent not installed yet',
    ),
  ];

  // Phase 2 states: certificates-only in every reported state, break-glass
  // users, an agent error, an older agent.
  const tune = (id: string, server: Partial<TeamServer>, agent: Partial<TeamServer['agent']>) => {
    const s = servers.find((x) => x.id === id);
    if (s) Object.assign(s, server, { agent: { ...s.agent, ...agent } });
  };
  tune(
    's-billing-1',
    { enforceCertificatesOnly: true, breakGlassUsers: ['root'] },
    { enforcement: 'on', enforcementAt: now - 3 * day },
  );
  tune(
    's-billing-2',
    { enforceCertificatesOnly: true, breakGlassUsers: ['root'] },
    {
      enforcement:
        'pending: no accepted login with a team certificate seen since the last change of the CA keys or principals files',
      enforcementAt: now - 3 * day,
      appliedConfigVersion: 39,
    },
  );
  tune(
    's-web-1',
    { enforceCertificatesOnly: true },
    {
      enforcement:
        'on, with exceptions: /etc/ssh/sshd_config line 131 sets passwordauthentication yes inside a Match block',
      enforcementAt: now - 6 * day,
      agentVersion: '0.9.4',
    },
  );
  tune(
    's-web-stage',
    { enforceCertificatesOnly: true },
    {
      enforcement:
        'not in effect: sshd uses passwordauthentication yes … /etc/ssh/sshd_config.d/50-cloud-init.conf line 1 sets it',
      enforcementAt: now - 2 * hour,
      lastError:
        'certificates only: not in effect: sshd uses passwordauthentication yes … /etc/ssh/sshd_config.d/50-cloud-init.conf line 1 sets it',
    },
  );
  tune(
    's-dev-1',
    {},
    {
      lastError:
        'sshd -t: /etc/ssh/sshd_config line 88: Bad configuration option: PubkeyAcceptedAlgoritms',
      sshdOk: false,
      appliedConfigVersion: 40,
    },
  );
  tune(
    's-qa-1',
    {},
    {
      lastError: '',
      appliedConfigVersion: null,
      expectedConfigVersion: null,
      agentVersion: '',
      enforcement: '',
    },
  );

  const policies: Policy[] = [
    {
      id: 'p-devops-prod',
      name: 'DevOps: production',
      subjects: { memberIds: [], roles: ['owner', 'admin'], idpGroups: ['devops'] },
      environments: ['production', 'staging'],
      groupIds: ['g-billing', 'g-web'],
      ttlSecs: 2 * hour,
      permitPortForwarding: false,
      permitAgentForwarding: false,
      sourceAddresses: ['10.0.0.0/8'],
      enabled: true,
    },
    {
      id: 'p-backend',
      name: 'Backend: staging and dev',
      subjects: { memberIds: [], roles: [], idpGroups: ['backend'] },
      environments: ['staging', 'development'],
      groupIds: ['g-data'],
      ttlSecs: 8 * hour,
      permitPortForwarding: true,
      permitAgentForwarding: false,
      sourceAddresses: [],
      enabled: true,
    },
    {
      id: 'p-qa',
      name: 'QA: test stands',
      subjects: { memberIds: ['m-maria'], roles: [], idpGroups: ['qa'] },
      environments: ['testing'],
      groupIds: [],
      ttlSecs: 8 * hour,
      permitPortForwarding: false,
      permitAgentForwarding: false,
      sourceAddresses: [],
      enabled: true,
    },
    {
      id: 'p-billing-oncall',
      name: 'Billing on-call (paused)',
      subjects: { memberIds: ['m-alice'], roles: [], idpGroups: [] },
      environments: ['production'],
      groupIds: ['g-billing'],
      ttlSecs: hour,
      permitPortForwarding: false,
      permitAgentForwarding: false,
      sourceAddresses: ['10.0.0.0/8', '192.168.40.0/24'],
      enabled: false,
    },
  ];

  const revocations: Revocation[] = [
    {
      id: 'r-3',
      kind: 'member',
      target: 'm-ivan',
      reason: 'Offboarded (left the company)',
      byMemberId: 'm-olga',
      at: now - 9 * day,
      krlVersion: 12,
    },
    {
      id: 'r-4',
      kind: 'device',
      target: 'd-ivan-laptop',
      reason: 'Offboarding',
      byMemberId: 'm-olga',
      at: now - 9 * day,
      krlVersion: 13,
    },
    {
      id: 'r-5',
      kind: 'certificate',
      target: '1087',
      reason: 'Issued to a laptop reported lost, later found',
      byMemberId: 'm-timur',
      at: now - 50 * min,
      krlVersion: 14,
    },
  ];

  const presence: PresenceEntry[] = [
    {
      memberId: 'm-alice',
      memberLogin: 'alice',
      deviceName: 'laptop-1',
      serverId: 's-web-stage',
      serverName: 'web-stage',
      environment: 'staging',
      osUser: 'deploy',
      since: now - 38 * min,
      lastHeartbeatAt: now - 11,
    },
    {
      memberId: 'm-alice',
      memberLogin: 'alice',
      deviceName: 'laptop-1',
      serverId: 's-etl-stage',
      serverName: 'etl-stage',
      environment: 'staging',
      osUser: 'etl',
      since: now - 6 * min,
      lastHeartbeatAt: now - 11,
    },
    {
      memberId: 'm-timur',
      memberLogin: 'timur',
      deviceName: 'timur-ws',
      serverId: 's-billing-1',
      serverName: 'billing-prod-1',
      environment: 'production',
      osUser: 'deploy',
      since: now - 14 * min,
      lastHeartbeatAt: now - 24,
    },
    {
      memberId: 'm-olga',
      memberLogin: 'olga',
      deviceName: 'olga-mbp',
      serverId: 's-dev-1',
      serverName: 'dev-sandbox',
      environment: 'development',
      osUser: 'dev',
      since: now - 2 * hour,
      lastHeartbeatAt: now - 5,
    },
  ];

  const p2 = createPhase2Seed(now, options.fourEyes ?? true);
  const cas: CaInfo[] = p2.cas;
  policies.push(p2.prodJitPolicy);

  const settings: SpaceSettings = {
    spaceName: 'Acme Engineering',
    requireDeviceApproval: true,
    personalServersAllowed: true,
    sessionTtlSecs: 12 * hour,
    oidc: {
      issuer: 'https://login.acme.example/realms/acme',
      clientId: 'jafari-team',
      clientSecret: '',
      groupsClaim: 'groups',
      autoProvision: false,
    },
    siem: { kind: 'syslog', target: 'siem.acme.example:6514', tls: true, token: '' },
  };

  const gw = createGatewaySeed(now, members, devices, servers);
  const data: MockData = {
    krlVersion,
    members,
    credentials,
    devices,
    groups,
    servers,
    policies,
    revocations,
    presence,
    audit: [],
    cas,
    settings,
    nextId: 100,
    nextSerial: 1100,
    phase2: p2.phase2,
    gateway: gw.state,
  };

  // Audit trail, oldest first (the chain is built in order).
  type Seed = Omit<AuditRecord, 'seq' | 'hash'>;
  const base = {
    memberId: null,
    memberLogin: null,
    deviceId: null,
    serverId: null,
    serverName: null,
    environment: null,
  } as const;
  const who = (id: string) => ({
    memberId: id,
    memberLogin: members.find((m) => m.id === id)?.login ?? null,
  });
  const on = (id: string) => {
    const s = servers.find((x) => x.id === id);
    return { serverId: id, serverName: s?.name ?? null, environment: s?.environment ?? null };
  };
  const events: Seed[] = [
    {
      ...base,
      at: now - 9 * day,
      source: 'server',
      kind: 'member.deactivate',
      ...who('m-olga'),
      details: { target: 'ivan', reason: 'offboarding' },
    },
    {
      ...base,
      at: now - 9 * day + 1,
      source: 'server',
      kind: 'certificate.revoke',
      ...who('m-olga'),
      details: { kind: 'member', target: 'm-ivan', krlVersion: 12 },
    },
    {
      ...base,
      at: now - 9 * day + 2,
      source: 'server',
      kind: 'certificate.revoke',
      ...who('m-olga'),
      details: { kind: 'device', target: 'd-ivan-laptop', krlVersion: 13 },
    },
    {
      ...base,
      at: now - 3 * day,
      source: 'server',
      kind: 'policy.update',
      ...who('m-timur'),
      details: { policy: 'Billing on-call (paused)', enabled: false },
    },
    {
      ...base,
      at: now - 27 * hour,
      source: 'server',
      kind: 'member.login',
      ...who('m-maria'),
      deviceId: 'd-maria-laptop',
      details: { method: 'oidc', ip: '10.8.3.21' },
    },
    {
      ...base,
      at: now - 27 * hour + 20,
      source: 'server',
      kind: 'certificate.issue',
      ...who('m-maria'),
      deviceId: 'd-maria-laptop',
      details: {
        serial: 1071,
        keyId: 'maria@acme/maria-laptop/1071',
        principals: ['env-test'],
        ttlSecs: 28800,
      },
    },
    {
      ...base,
      at: now - 5 * hour,
      source: 'server',
      kind: 'member.login',
      ...who('m-timur'),
      deviceId: 'd-timur-ws',
      details: { method: 'local+totp', ip: '10.8.1.4' },
    },
    {
      ...base,
      at: now - 5 * hour + 15,
      source: 'server',
      kind: 'certificate.issue',
      ...who('m-timur'),
      deviceId: 'd-timur-ws',
      details: {
        serial: 1087,
        keyId: 'timur@acme/timur-ws/1087',
        principals: ['env-prod', 'env-staging', 'grp-billing', 'grp-web'],
        ttlSecs: 7200,
      },
    },
    {
      ...base,
      at: now - 3 * hour,
      source: 'server',
      kind: 'device.register',
      ...who('m-alice'),
      deviceId: 'd-alice-home',
      details: { name: 'home-pc', platform: 'windows', status: 'pending' },
    },
    {
      ...base,
      at: now - 2 * hour,
      source: 'agent',
      kind: 'sshd.accepted',
      ...who('m-olga'),
      ...on('s-dev-1'),
      details: {
        osUser: 'dev',
        keyId: 'olga@acme/olga-mbp/1090',
        serial: 1090,
        sourceIp: '10.8.0.12',
      },
    },
    {
      ...base,
      at: now - 2 * hour + 2,
      source: 'client',
      kind: 'session.open',
      ...who('m-olga'),
      deviceId: 'd-olga-mbp',
      ...on('s-dev-1'),
      details: { osUser: 'dev' },
    },
    {
      ...base,
      at: now - 95 * min,
      source: 'agent',
      kind: 'sshd.rejected',
      ...on('s-billing-1'),
      details: {
        osUser: 'root',
        keyId: 'ivan@acme/ivan-laptop/0977',
        serial: 977,
        sourceIp: '203.0.113.54',
        reason: 'certificate revoked',
      },
    },
    {
      ...base,
      at: now - 80 * min,
      source: 'agent',
      kind: 'sshd.accepted.bypass',
      ...on('s-billing-1'),
      details: {
        osUser: 'root',
        keyId: '',
        serial: null,
        sourceIp: '10.8.0.77',
        reason: 'no certificate: publickey',
      },
    },
    {
      ...base,
      at: now - 70 * min,
      source: 'server',
      kind: 'member.login.failed',
      details: { method: 'local', reason: 'credentials', ip: '203.0.113.54', email: null },
    },
    {
      ...base,
      at: now - 50 * min,
      source: 'server',
      kind: 'certificate.revoke',
      ...who('m-timur'),
      details: {
        kind: 'certificate',
        target: '1087',
        reason: 'Issued to a laptop reported lost, later found',
        krlVersion: 14,
      },
    },
    {
      ...base,
      at: now - 40 * min,
      source: 'server',
      kind: 'certificate.issue',
      ...who('m-alice'),
      deviceId: 'd-alice-laptop',
      details: {
        serial: 1094,
        keyId: 'alice@acme/laptop-1/1094',
        principals: ['env-staging', 'env-dev', 'grp-data'],
        ttlSecs: 28800,
      },
    },
    {
      ...base,
      at: now - 38 * min,
      source: 'agent',
      kind: 'sshd.accepted',
      ...who('m-alice'),
      ...on('s-web-stage'),
      details: {
        osUser: 'deploy',
        keyId: 'alice@acme/laptop-1/1094',
        serial: 1094,
        sourceIp: '10.8.2.40',
      },
    },
    {
      ...base,
      at: now - 38 * min + 1,
      source: 'client',
      kind: 'session.open',
      ...who('m-alice'),
      deviceId: 'd-alice-laptop',
      ...on('s-web-stage'),
      details: { osUser: 'deploy' },
    },
    {
      ...base,
      at: now - 30 * min,
      source: 'client',
      kind: 'action',
      ...who('m-alice'),
      deviceId: 'd-alice-laptop',
      ...on('s-web-stage'),
      details: {
        command: 'service.restart',
        preview: 'systemctl restart nginx',
        sudo: true,
        outcome: 'ok',
        exitCode: 0,
        durationMs: 1840,
      },
    },
    {
      ...base,
      at: now - 20 * min,
      source: 'server',
      kind: 'device.register',
      ...who('m-erlan'),
      deviceId: 'd-erlan-laptop',
      details: { name: 'erlan-laptop', platform: 'macos', status: 'pending' },
    },
    {
      ...base,
      at: now - 14 * min,
      source: 'agent',
      kind: 'sshd.accepted',
      ...who('m-timur'),
      ...on('s-billing-1'),
      details: {
        osUser: 'deploy',
        keyId: 'timur@acme/timur-ws/1096',
        serial: 1096,
        sourceIp: '10.8.1.4',
      },
    },
    {
      ...base,
      at: now - 14 * min + 1,
      source: 'client',
      kind: 'session.open',
      ...who('m-timur'),
      deviceId: 'd-timur-ws',
      ...on('s-billing-1'),
      details: { osUser: 'deploy' },
    },
    {
      ...base,
      at: now - 9 * min,
      source: 'client',
      kind: 'action',
      ...who('m-timur'),
      deviceId: 'd-timur-ws',
      ...on('s-billing-1'),
      details: {
        command: 'logs.tail',
        preview: 'journalctl -u billing -n 200',
        sudo: false,
        outcome: 'ok',
        exitCode: 0,
        durationMs: 420,
      },
    },
    {
      ...base,
      at: now - 6 * min,
      source: 'agent',
      kind: 'sshd.accepted',
      ...who('m-alice'),
      ...on('s-etl-stage'),
      details: {
        osUser: 'etl',
        keyId: 'alice@acme/laptop-1/1094',
        serial: 1094,
        sourceIp: '10.8.2.40',
      },
    },
    {
      ...base,
      at: now - 4 * min,
      source: 'agent',
      kind: 'sshd.rejected',
      ...on('s-web-1'),
      details: {
        osUser: 'www',
        keyId: '',
        serial: null,
        sourceIp: '198.51.100.7',
        reason: 'no matching principal',
      },
    },
  ];
  const all = [...events, ...phase2AuditSeed(now, who, on), ...gw.audit].sort(
    (x, y) => x.at - y.at,
  );
  for (const e of all) appendAudit(data, e);
  linkNotificationAudit(data.phase2.notifications, data.audit);
  return data;
}
