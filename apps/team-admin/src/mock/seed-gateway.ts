import type {
  AuditRecord,
  Device,
  Gateway,
  GatewaySession,
  GatewaySessionStatus,
  GatewaySettings,
  Member,
  ServerGatewaySettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { DEFAULT_GATEWAY_SETTINGS } from '../lib/gateway';
import { Sha256, sha256Hex } from '../lib/sha256';
import { generateCast, type CastScript } from './casts';

type AuditSeed = Omit<AuditRecord, 'seq' | 'hash'>;

/** A gateway as the mock keeps it (the live count is computed, like the server's). */
export interface MockGatewayRow extends Omit<Gateway, 'liveSessions'> {
  hostCertExpiresAt: number | null;
}

/** A session with its cast (null when not recorded or purged). */
export interface MockSession extends GatewaySession {
  cast: string | null;
  /** The stored chain breaks at this byte: the download is cut off there (`recordingBroken`). */
  castBrokenAt: number | null;
  terminateRequestedAt: number | null;
}

export interface MockGatewayState {
  gateways: MockGatewayRow[];
  settings: GatewaySettings;
  /** `ServerGatewaySettings` per server id; absent = `direct`. */
  servers: Record<string, ServerGatewaySettings>;
  sessions: MockSession[];
  nextSerial: number;
}

/** `MAX_CHUNK_BYTES` of the contract: how the gateway cuts a recording. */
export const CHUNK_BYTES = 512 * 1024;

/** `gw::principal`: `gw-<16 hex of SHA-256(server id)>-<os user>`. */
export function gatewayPrincipal(serverId: string, osUser: string): string {
  return `gw-${sha256Hex(serverId).slice(0, 16)}-${osUser}`;
}

/** The recording chain of API.md §7.3 over `bytes`, cut into chunks. */
export function recordingChain(sessionId: string, bytes: Uint8Array) {
  let chain = sha256Hex(`jafari-recording-v1\n${sessionId}`);
  let chunks = 0;
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
    chain = new Sha256()
      .update(chain)
      .update('\n')
      .update(bytes.subarray(at, at + CHUNK_BYTES))
      .hex();
    chunks += 1;
  }
  return { chain, chunks };
}

interface SessionSpec {
  id: string;
  gatewayId: string;
  memberId: string;
  serverId: string;
  osUser: string;
  startedAgo: number;
  script: CastScript | null;
  status: GatewaySessionStatus;
  endReason?: string;
  /** Seconds between the end of the cast and the end of the session. */
  tail?: number;
  withInput?: boolean;
  purged?: boolean;
  broken?: boolean;
  clientAddress: string;
  denied?: { after: number; request: string; detail: string }[];
  terminateBy?: { memberId: string; reason: string; after: number };
}

export function createGatewaySeed(
  now: number,
  members: readonly Member[],
  devices: readonly Device[],
  servers: readonly TeamServer[],
) {
  const min = 60;
  const hour = 3600;
  const day = 86_400;

  const gateways: MockGatewayRow[] = [
    {
      id: 'gw-fra',
      name: 'gw-fra-1',
      address: 'gw.acme.example:22',
      egressAddresses: ['10.20.0.5'],
      enrolled: true,
      hostCertificate: true,
      createdAt: now - 30 * day,
      lastSeenAt: now - 3,
      version: '1.0.0',
      hostCertExpiresAt: now + 24 * day,
    },
    {
      id: 'gw-ala',
      name: 'gw-ala-1',
      address: 'gw-ala.acme.example:2222',
      egressAddresses: ['10.30.0.0/28', '203.0.113.10'],
      enrolled: true,
      hostCertificate: true,
      createdAt: now - 21 * day,
      // Silent for two hours: the Overview flags it.
      lastSeenAt: now - 2 * hour - 7 * min,
      version: '0.9.0',
      hostCertExpiresAt: now + 9 * day,
    },
    {
      id: 'gw-new',
      name: 'gw-ast-1',
      address: 'gw-ast.acme.example',
      egressAddresses: ['10.40.0.9'],
      enrolled: false,
      hostCertificate: false,
      createdAt: now - 40 * min,
      lastSeenAt: null,
      version: null,
      hostCertExpiresAt: null,
    },
  ];

  const settings: GatewaySettings = { ...DEFAULT_GATEWAY_SETTINGS, retentionDays: 90 };

  const serverSettings: Record<string, ServerGatewaySettings> = {
    's-billing-1': { access: 'gateway', recordSessions: true, allowSftp: false },
    's-billing-2': { access: 'both', recordSessions: true, allowSftp: false },
    's-web-1': { access: 'gateway', recordSessions: true, allowSftp: true },
    's-etl-stage': { access: 'both', recordSessions: false, allowSftp: true },
    's-qa-1': { access: 'gateway', recordSessions: true, allowSftp: false },
  };

  const deviceOf = (memberId: string) =>
    devices.find((d) => d.memberId === memberId && d.status !== 'pending') ??
    devices.find((d) => d.memberId === memberId);

  let serial = 2100;
  const sessions: MockSession[] = [];
  const audit: AuditSeed[] = [];

  const encoder = new TextEncoder();

  function add(spec: SessionSpec) {
    const member = members.find((m) => m.id === spec.memberId)!;
    const device = deviceOf(spec.memberId)!;
    const server = servers.find((s) => s.id === spec.serverId)!;
    const gateway = gateways.find((g) => g.id === spec.gatewayId)!;
    const startedAt = now - spec.startedAgo;
    const recorded = spec.script !== null;
    const generated = spec.script
      ? generateCast({
          script: spec.script,
          seed: spec.id,
          user: spec.osUser,
          host: server.name,
          title: `${member.login} → ${spec.osUser}@${server.name}`,
          timestamp: startedAt,
          withInput: spec.withInput ?? false,
        })
      : null;
    const live = spec.status === 'live';
    const endedAt = live
      ? null
      : startedAt + Math.ceil(generated?.duration ?? 40 * min) + (spec.tail ?? 2);
    const bytes = generated ? encoder.encode(generated.text) : new Uint8Array();
    const { chain, chunks } = recordingChain(spec.id, bytes);
    const userCertSerial = (serial += 1);
    const sessionCertSerial = (serial += 1);
    const deadline = startedAt + 8 * hour;
    const session: MockSession = {
      id: spec.id,
      gatewayId: gateway.id,
      gatewayName: gateway.name,
      memberId: member.id,
      memberLogin: member.login,
      deviceId: device.id,
      deviceName: device.name,
      serverId: server.id,
      serverName: server.name,
      environment: server.environment,
      osUser: spec.osUser,
      clientAddress: spec.clientAddress,
      userCertSerial,
      sessionCertSerial,
      startedAt,
      deadline,
      endedAt,
      status: spec.status,
      endReason: live ? '' : (spec.endReason ?? 'closed'),
      recorded,
      recordInput: spec.withInput ?? false,
      recordingBytes: bytes.length,
      recordingChunks: chunks,
      recordingSha256: live || !recorded ? '' : sha256Hex(bytes),
      recordingPurged: spec.purged ?? false,
      terminateRequested: false,
      cast: spec.purged ? null : (generated?.text ?? null),
      castBrokenAt: spec.broken ? Math.floor(bytes.length / 2) : null,
      terminateRequestedAt: null,
    };
    sessions.push(session);

    const subject = {
      memberId: member.id,
      memberLogin: member.login,
      deviceId: device.id,
      serverId: server.id,
      serverName: server.name,
      environment: server.environment,
    };
    const base = { sessionId: spec.id, gatewayId: gateway.id, osUser: spec.osUser };
    audit.push({
      ...subject,
      at: startedAt,
      source: 'server',
      kind: 'gateway.session.started',
      details: {
        ...base,
        clientAddress: spec.clientAddress,
        principal: gatewayPrincipal(server.id, spec.osUser),
        serial: sessionCertSerial,
        userCertSerial,
        deadline,
        record: recorded,
        recordInput: spec.withInput ?? false,
      },
    });
    spec.denied?.forEach((d, i) =>
      audit.push({
        ...subject,
        at: startedAt + d.after,
        source: 'server',
        kind: 'gateway.session.denied_request',
        details: { ...base, request: d.request, detail: d.detail, count: i + 1 },
      }),
    );
    if (spec.terminateBy) {
      const by = members.find((m) => m.id === spec.terminateBy!.memberId)!;
      audit.push({
        ...subject,
        at: startedAt + spec.terminateBy.after,
        source: 'server',
        kind: 'gateway.session.terminate_requested',
        details: {
          sessionId: spec.id,
          reason: spec.terminateBy.reason,
          by: by.login,
          byMemberId: by.id,
        },
      });
    }
    if (endedAt !== null) {
      const integrity = spec.broken
        ? { recordingBroken: Math.max(1, Math.ceil(chunks / 2)) }
        : recorded
          ? { gatewayAgrees: true, gatewayChunks: chunks, gatewayBytes: bytes.length }
          : {};
      audit.push({
        ...subject,
        at: endedAt,
        source: 'server',
        kind: spec.status === 'terminated' ? 'gateway.session.terminated' : 'gateway.session.ended',
        details: {
          ...base,
          reason: session.endReason,
          recordingChunks: chunks,
          recordingBytes: bytes.length,
          recordingChain: recorded ? chain : '',
          recordingSha256: session.recordingSha256,
          ...integrity,
        },
      });
    }
    return session;
  }

  // Live now.
  add({
    id: 'gs-live-ops',
    gatewayId: 'gw-fra',
    memberId: 'm-timur',
    serverId: 's-billing-1',
    osUser: 'deploy',
    startedAgo: 23 * min,
    script: 'ops',
    status: 'live',
    clientAddress: '10.8.1.4',
    denied: [{ after: 4 * min, request: 'x11', detail: 'x11 forwarding' }],
  });
  add({
    id: 'gs-live-etl',
    gatewayId: 'gw-fra',
    memberId: 'm-alice',
    serverId: 's-etl-stage',
    osUser: 'etl',
    startedAgo: 4 * min,
    script: null,
    status: 'live',
    clientAddress: '10.8.2.40',
  });
  add({
    id: 'gs-live-web',
    gatewayId: 'gw-fra',
    memberId: 'm-daniyar',
    serverId: 's-web-1',
    osUser: 'www',
    startedAgo: 58 * min,
    script: 'short',
    status: 'live',
    withInput: true,
    clientAddress: '10.8.3.12',
    denied: [
      { after: 2 * min, request: 'direct-tcpip', detail: 'db-1.prod.acme.example:5432' },
      { after: 2 * min + 9, request: 'agent', detail: 'auth-agent@openssh.com' },
    ],
  });

  // Ended.
  add({
    id: 'gs-qa-closed',
    gatewayId: 'gw-fra',
    memberId: 'm-alice',
    serverId: 's-qa-1',
    osUser: 'qa',
    startedAgo: day + 3 * hour,
    script: 'qa',
    status: 'ended',
    endReason: 'closed',
    clientAddress: '10.8.2.40',
  });
  add({
    id: 'gs-qa-idle',
    gatewayId: 'gw-ala',
    memberId: 'm-maria',
    serverId: 's-qa-1',
    osUser: 'qa',
    startedAgo: 26 * hour,
    script: 'short',
    status: 'ended',
    endReason: 'idle',
    tail: 3600,
    clientAddress: '10.9.0.77',
  });
  add({
    id: 'gs-ops-input',
    gatewayId: 'gw-fra',
    memberId: 'm-timur',
    serverId: 's-billing-1',
    osUser: 'deploy',
    startedAgo: 2 * day + 5 * hour,
    script: 'ops',
    status: 'ended',
    endReason: 'deadline',
    withInput: true,
    tail: 30,
    clientAddress: '10.8.1.4',
  });
  add({
    id: 'gs-root-admin',
    gatewayId: 'gw-fra',
    memberId: 'm-daniyar',
    serverId: 's-billing-1',
    osUser: 'root',
    startedAgo: 3 * day + 2 * hour,
    script: 'short',
    status: 'terminated',
    endReason: 'admin',
    tail: 6 * min,
    clientAddress: '10.8.3.12',
    terminateBy: {
      memberId: 'm-olga',
      reason: 'Unplanned root session on a production billing node',
      after: 6 * min,
    },
  });
  add({
    id: 'gs-limit',
    gatewayId: 'gw-fra',
    memberId: 'm-timur',
    serverId: 's-web-1',
    osUser: 'www',
    startedAgo: 5 * day,
    script: 'exec',
    status: 'terminated',
    endReason: 'recording_limit',
    clientAddress: '10.8.1.4',
  });
  add({
    id: 'gs-broken',
    gatewayId: 'gw-ala',
    memberId: 'm-daniyar',
    serverId: 's-billing-2',
    osUser: 'deploy',
    startedAgo: 6 * day,
    script: 'ops',
    status: 'ended',
    endReason: 'closed',
    broken: true,
    clientAddress: '10.9.0.31',
  });
  add({
    id: 'gs-ivan-revoked',
    gatewayId: 'gw-ala',
    memberId: 'm-ivan',
    serverId: 's-billing-2',
    osUser: 'deploy',
    startedAgo: 9 * day + 20 * min,
    script: 'short',
    status: 'terminated',
    endReason: 'revoked',
    tail: 15 * min,
    clientAddress: '10.9.0.58',
  });
  add({
    id: 'gs-etl-lost',
    gatewayId: 'gw-ala',
    memberId: 'm-alice',
    serverId: 's-etl-stage',
    osUser: 'etl',
    startedAgo: 7 * day,
    script: null,
    status: 'ended',
    endReason: 'lost',
    clientAddress: '10.8.2.40',
  });
  add({
    id: 'gs-sftp',
    gatewayId: 'gw-fra',
    memberId: 'm-alice',
    serverId: 's-web-1',
    osUser: 'www',
    startedAgo: 4 * day,
    script: 'sftp',
    status: 'ended',
    endReason: 'closed',
    clientAddress: '10.8.2.40',
  });
  add({
    id: 'gs-old-purged',
    gatewayId: 'gw-fra',
    memberId: 'm-maria',
    serverId: 's-qa-1',
    osUser: 'qa',
    startedAgo: 120 * day,
    script: 'qa',
    status: 'ended',
    endReason: 'closed',
    purged: true,
    clientAddress: '10.9.0.77',
  });

  sessions.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));

  // Refused attempts (no session), admin actions, downloads, retention.
  const actor = (id: string) => {
    const m = members.find((x) => x.id === id)!;
    return { memberId: m.id, memberLogin: m.login };
  };
  const by = (id: string) => {
    const m = members.find((x) => x.id === id)!;
    return { by: m.login, byMemberId: m.id };
  };
  const onServer = (id: string) => {
    const s = servers.find((x) => x.id === id)!;
    return { serverId: s.id, serverName: s.name, environment: s.environment };
  };
  const blank = {
    memberId: null,
    memberLogin: null,
    deviceId: null,
    serverId: null,
    serverName: null,
    environment: null,
  } as const;
  const gatewayName = (id: string) => gateways.find((g) => g.id === id)?.name ?? id;
  for (const g of gateways) {
    audit.push({
      ...blank,
      ...actor('m-timur'),
      at: g.createdAt,
      source: 'server',
      kind: 'gateway.create',
      details: {
        ...by('m-timur'),
        gatewayId: g.id,
        name: g.name,
        address: g.address,
        egressAddresses: g.egressAddresses,
      },
    });
    if (g.enrolled) {
      audit.push({
        ...blank,
        at: g.createdAt + 20 * min,
        source: 'server',
        kind: 'gateway.enroll',
        details: { gatewayId: g.id, name: g.name, hostname: g.name, version: g.version },
      });
      audit.push({
        ...blank,
        at: g.createdAt + 20 * min,
        source: 'server',
        kind: 'gateway.host_certificate.issue',
        details: {
          gatewayId: g.id,
          serial: (serial += 1),
          host: g.address.split(':')[0],
          validBefore: g.hostCertExpiresAt,
        },
      });
    }
  }
  audit.push(
    {
      ...blank,
      ...actor('m-olga'),
      at: now - 20 * day,
      source: 'server',
      kind: 'gateway.settings.update',
      details: {
        ...by('m-olga'),
        before: { ...DEFAULT_GATEWAY_SETTINGS, retentionDays: 30 },
        after: settings,
      },
    },
    {
      ...blank,
      ...actor('m-timur'),
      ...onServer('s-billing-1'),
      at: now - 19 * day,
      source: 'server',
      kind: 'server.gateway.update',
      details: {
        ...by('m-timur'),
        before: { access: 'direct', recordSessions: false, allowSftp: false },
        after: serverSettings['s-billing-1'],
      },
    },
    {
      ...blank,
      ...actor('m-timur'),
      ...onServer('s-qa-1'),
      at: now - 10 * day,
      source: 'server',
      kind: 'server.host_certificate.sign',
      details: {
        ...by('m-timur'),
        hostKey: 'SHA256:0vQ0b2Jx4tqZr9mW3o8yJk2l1qv8n7C4QmA0aX1yZ9E',
        serial: 2050,
        agentless: true,
      },
    },
    {
      ...blank,
      ...actor('m-maria'),
      deviceId: deviceOf('m-maria')?.id ?? null,
      ...onServer('s-billing-1'),
      at: now - 5 * hour,
      source: 'server',
      kind: 'gateway.session.refused',
      details: {
        gatewayId: 'gw-fra',
        osUser: 'deploy',
        target: 'billing-prod-1',
        clientAddress: '10.9.0.77',
        reason: 'no_access',
      },
    },
    {
      ...blank,
      ...actor('m-alice'),
      deviceId: deviceOf('m-alice')?.id ?? null,
      ...onServer('s-web-stage'),
      at: now - 50 * min,
      source: 'server',
      kind: 'gateway.session.refused',
      details: {
        gatewayId: 'gw-fra',
        osUser: 'www',
        target: 'web-stage',
        clientAddress: '10.8.2.40',
        reason: 'direct_only',
      },
    },
    // API.md §9.5: logins the gateway refused itself, reported with its heartbeat.
    {
      ...blank,
      at: now - 35 * min,
      source: 'server',
      kind: 'gateway.login.refused',
      details: {
        gatewayId: 'gw-fra',
        gateway: gatewayName('gw-fra'),
        clientAddress: '203.0.113.45',
        username: 'root',
        reason: 'password',
        fingerprint: '',
        keyId: '',
        count: 14,
        firstAt: now - 35 * min - 20,
      },
    },
    {
      ...blank,
      at: now - 34 * min,
      source: 'server',
      kind: 'gateway.login.refused',
      details: {
        gatewayId: 'gw-fra',
        gateway: gatewayName('gw-fra'),
        clientAddress: '10.8.2.40',
        username: 'deploy%web-stage',
        reason: 'not signed by a user CA of this space, or not valid now',
        fingerprint: 'SHA256:b2xkQ2VydGlmaWNhdGVPZkFsaWNlTGFwdG9wMDAwMDE',
        keyId: 'alice@acme/laptop-1/1002',
        count: 1,
        firstAt: now - 34 * min - 4,
      },
    },
    {
      ...blank,
      at: now - 24 * min,
      source: 'server',
      kind: 'gateway.login.refused.suppressed',
      details: {
        gatewayId: 'gw-fra',
        gateway: gatewayName('gw-fra'),
        suppressed: 1730,
        windowStart: now - 34 * min,
        windowSecs: 600,
      },
    },
  );
  const downloaded = sessions.find((s) => s.id === 'gs-qa-closed')!;
  audit.push({
    ...actor('m-aigerim'),
    deviceId: downloaded.deviceId,
    serverId: downloaded.serverId,
    serverName: downloaded.serverName,
    environment: downloaded.environment,
    at: now - 3 * hour,
    source: 'server',
    kind: 'recording.download',
    details: {
      ...by('m-aigerim'),
      sessionId: downloaded.id,
      ip: '10.8.9.2',
      live: false,
      recordingBytes: downloaded.recordingBytes,
      recordingSha256: downloaded.recordingSha256,
    },
  });
  const purged = sessions.find((s) => s.id === 'gs-old-purged')!;
  audit.push({
    ...blank,
    memberId: purged.memberId,
    memberLogin: purged.memberLogin,
    serverId: purged.serverId,
    serverName: purged.serverName,
    environment: purged.environment,
    at: (purged.endedAt ?? now) + 90 * day,
    source: 'server',
    kind: 'recording.purged',
    details: { sessionId: purged.id, recordingBytes: purged.recordingBytes, retentionDays: 90 },
  });

  const state: MockGatewayState = {
    gateways,
    settings,
    servers: serverSettings,
    sessions,
    nextSerial: serial + 1,
  };
  return { state, audit };
}
