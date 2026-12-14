import type {
  AuditRecord,
  Device,
  Gateway,
  GatewaySession,
  GatewaySettings,
  Member,
  ServerGatewaySettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { Sha256, sha256Hex } from '../lib/sha256';
import { generateCast } from './casts';
import type { SessionSpec, TeamAdminSeed } from './seed-file';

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

/**
 * Gateways, settings and sessions of `teamAdmin.gateway` in seed.json. A
 * session there is a spec: its recording (from `casts`), certificate serials
 * and audit records are generated here, as the gateway and the server would
 * have written them.
 */
export function createGatewaySeed(
  seed: TeamAdminSeed,
  members: readonly Member[],
  devices: readonly Device[],
  servers: readonly TeamServer[],
) {
  const min = 60;
  const hour = 3600;
  const day = 86_400;
  const { gateways, settings, servers: serverSettings } = seed.gateway;

  const deviceOf = (memberId: string) =>
    devices.find((d) => d.memberId === memberId && d.status !== 'pending') ??
    devices.find((d) => d.memberId === memberId);

  let serial = seed.gateway.serialStart;
  const sessions: MockSession[] = [];
  const audit: AuditSeed[] = [];

  const encoder = new TextEncoder();

  function add(spec: SessionSpec) {
    const member = members.find((m) => m.id === spec.memberId)!;
    const device = deviceOf(spec.memberId)!;
    const server = servers.find((s) => s.id === spec.serverId)!;
    const gateway = gateways.find((g) => g.id === spec.gatewayId)!;
    const startedAt = spec.startedAt;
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

  for (const spec of seed.gateway.sessions) add(spec);

  sessions.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));

  // The gateways' own records: created, enrolled, host certificate.
  const actor = (id: string) => {
    const m = members.find((x) => x.id === id)!;
    return { memberId: m.id, memberLogin: m.login };
  };
  const by = (id: string) => {
    const m = members.find((x) => x.id === id)!;
    return { by: m.login, byMemberId: m.id };
  };
  const blank = {
    memberId: null,
    memberLogin: null,
    deviceId: null,
    serverId: null,
    serverName: null,
    environment: null,
  } as const;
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
  // Recordings an auditor downloaded, and the ones retention purged.
  for (const d of seed.gateway.downloads) {
    const s = sessions.find((x) => x.id === d.sessionId)!;
    audit.push({
      ...actor(d.memberId),
      deviceId: s.deviceId,
      serverId: s.serverId,
      serverName: s.serverName,
      environment: s.environment,
      at: d.at,
      source: 'server',
      kind: 'recording.download',
      details: {
        ...by(d.memberId),
        sessionId: s.id,
        ip: d.ip,
        live: false,
        recordingBytes: s.recordingBytes,
        recordingSha256: s.recordingSha256,
      },
    });
  }
  for (const purged of sessions.filter((s) => s.recordingPurged)) {
    audit.push({
      ...blank,
      memberId: purged.memberId,
      memberLogin: purged.memberLogin,
      serverId: purged.serverId,
      serverName: purged.serverName,
      environment: purged.environment,
      at: (purged.endedAt ?? purged.startedAt) + settings.retentionDays * day,
      source: 'server',
      kind: 'recording.purged',
      details: {
        sessionId: purged.id,
        recordingBytes: purged.recordingBytes,
        retentionDays: settings.retentionDays,
      },
    });
  }

  const state: MockGatewayState = {
    gateways,
    settings,
    servers: serverSettings,
    sessions,
    nextSerial: serial + 1,
  };
  return { state, audit };
}
