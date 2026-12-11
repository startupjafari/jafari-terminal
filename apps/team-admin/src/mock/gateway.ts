import type {
  EnrollmentToken,
  Gateway,
  GatewayInput,
  GatewaySession,
  GatewaySessionQuery,
  GatewaySettings,
  Member,
  Page,
  Paged,
  ServerAccess,
  ServerGatewayInfo,
  ServerGatewaySettings,
} from '@jafari-terminal/shared-types/team';

import type { CastDownload, GatewayApi, SessionQuery } from '../api/gateway';
import type { PageQuery } from '../api/types';
import {
  DEFAULT_GATEWAY_SETTINGS,
  ED25519_LINE_RE,
  GATEWAY_LIMITS,
  gatewayHealth,
  type GatewayHealth,
  isGatewayAddress,
  isIpOrCidr,
} from '../lib/gateway';
import { sha256Hex } from '../lib/sha256';
import type { MockContext } from './phase2';
import {
  gatewayPrincipal,
  recordingChain,
  type MockGatewayRow,
  type MockSession,
} from './seed-gateway';
import { paginate } from './paging';
import { clone, fail } from './util';

/** Limits of the real server (crates/jafari-team-server/src/http/gateway.rs). */
const MAX_GATEWAYS = 100;
const SESSION_PAGE_DEFAULT = 50;
const SESSION_PAGE_MAX = 200;
const ENROLL_TTL_SECS = 3600;
const HOST_CERT_TTL_SECS = 30 * 86_400;
/** The gateway confirms a terminate request at its next heartbeat (≤ 5 s). */
const TERMINATE_AFTER_SECS = 5;
const ACCESS: readonly ServerAccess[] = ['direct', 'gateway', 'both'];
/** The server's `state` sort of the gateways table (http/gateway.rs `GatewayHealth`). */
const HEALTH_RANK: Record<GatewayHealth, number> = {
  online: 0,
  noHostCertificate: 1,
  stale: 2,
  notEnrolled: 3,
};

type MockGatewayCtx = Pick<MockContext, 'data' | 'now' | 'admin' | 'reader' | 'owner' | 'log'>;

/**
 * The phase 3 part of the fake: gateways, gateway settings, per-server
 * gateway settings, sessions and recordings, with the server's role gates,
 * validation and audit kinds. A terminate request is confirmed by «the
 * gateway» five seconds later, the next time anything reads the sessions.
 */
export function createGatewayMock(ctx: MockGatewayCtx, wait: () => Promise<void>) {
  const { data, now } = ctx;
  const g = data.gateway;

  const findGateway = (id: string): MockGatewayRow => {
    const row = g.gateways.find((x) => x.id === id);
    if (!row) fail(404, 'not_found', 'gateway not found');
    return row;
  };
  const findServer = (id: string) => {
    const server = data.servers.find((s) => s.id === id);
    if (!server) fail(404, 'not_found', 'server not found');
    return server;
  };
  const findSession = (id: string, recordedOnly = false): MockSession => {
    const s = g.sessions.find((x) => x.id === id && (x.recorded || !recordedOnly));
    if (!s) fail(404, 'not_found', recordedOnly ? 'recording not found' : 'session not found');
    return s;
  };

  const live = (gatewayId: string) =>
    g.sessions.filter((s) => s.gatewayId === gatewayId && s.status === 'live').length;
  const out = (row: MockGatewayRow): Gateway => {
    const copy: Partial<MockGatewayRow> = { ...row };
    delete copy.hostCertExpiresAt;
    return { ...(copy as Omit<Gateway, 'liveSessions'>), liveSessions: live(row.id) };
  };
  const sessionOut = (s: MockSession): GatewaySession => {
    const copy: Partial<MockSession> = { ...s };
    delete copy.cast;
    delete copy.castBrokenAt;
    delete copy.terminateRequestedAt;
    return copy as GatewaySession;
  };

  /** `AuditDraft::by`: the acting member goes into the details. */
  const byOf = (m: Member) => ({ by: m.login, byMemberId: m.id });

  const subject = (s: MockSession) => ({
    memberId: s.memberId,
    memberLogin: s.memberLogin,
    deviceId: s.deviceId,
    serverId: s.serverId,
    serverName: s.serverName,
    environment: s.environment,
  });

  /** «The gateway» ends sessions whose terminate request is due. */
  function tick() {
    const at = now();
    for (const s of g.sessions) {
      if (
        s.status !== 'live' ||
        s.terminateRequestedAt === null ||
        at - s.terminateRequestedAt < TERMINATE_AFTER_SECS
      ) {
        continue;
      }
      const bytes = new TextEncoder().encode(s.cast ?? '');
      const { chain, chunks } = recordingChain(s.id, bytes);
      s.status = 'terminated';
      s.endReason = 'admin';
      s.endedAt = at;
      s.terminateRequested = false;
      s.recordingChunks = s.recorded ? chunks : 0;
      s.recordingBytes = s.recorded ? bytes.length : 0;
      s.recordingSha256 = s.recorded ? sha256Hex(bytes) : '';
      ctx.log(
        null,
        'gateway.session.terminated',
        {
          sessionId: s.id,
          gatewayId: s.gatewayId,
          osUser: s.osUser,
          reason: 'admin',
          recordingChunks: s.recordingChunks,
          recordingBytes: s.recordingBytes,
          recordingChain: s.recorded ? chain : '',
          recordingSha256: s.recordingSha256,
          ...(s.recorded
            ? { gatewayAgrees: true, gatewayChunks: chunks, gatewayBytes: bytes.length }
            : {}),
        },
        subject(s),
      );
    }
  }

  function checkGateway(input: GatewayInput, exceptId: string | null) {
    const name = input.name.trim();
    // eslint-disable-next-line no-control-regex
    if (!name || [...name].length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
      fail(400, 'invalid', 'the gateway name must be 1–64 characters');
    }
    const address = input.address.trim();
    if (!isGatewayAddress(address)) {
      fail(400, 'invalid', 'the address must be host[:port] (a DNS name or an IP address)');
    }
    if (input.egressAddresses.length === 0 || input.egressAddresses.length > 32) {
      fail(
        400,
        'invalid',
        'give 1–32 egress addresses: the addresses the gateway connects to servers from',
      );
    }
    const egress: string[] = [];
    for (const a of input.egressAddresses) {
      if (!isIpOrCidr(a)) fail(400, 'invalid', 'an egress address is not an IP address or CIDR');
      const text = a.trim();
      if (!egress.includes(text)) egress.push(text);
    }
    if (g.gateways.some((x) => x.id !== exceptId && x.name === name)) {
      fail(409, 'conflict', 'a gateway with this name exists');
    }
    return { name, address, egress };
  }

  function serverSettings(id: string): ServerGatewaySettings {
    return g.servers[id] ?? { access: 'direct', recordSessions: false, allowSftp: false };
  }

  function serverInfo(id: string): ServerGatewayInfo {
    const server = findServer(id);
    return {
      serverId: server.id,
      settings: serverSettings(id),
      principals: server.osUsers.map((u) => ({
        user: u.user,
        principals: [gatewayPrincipal(server.id, u.user)],
      })),
      usernames: server.osUsers.map((u) => `${u.user}%${server.name}`),
      agent: server.agent.enrolled,
    };
  }

  /** The server's `GwSessionFilter` without the page: every filter of the query. */
  function sessionFilter(query: SessionQuery, recordedOnly: boolean) {
    let before: [number, string] | null = null;
    if (query.cursor) {
      const m = /^(-?\d+)_(.+)$/.exec(query.cursor);
      if (!m) fail(400, 'invalid', 'the cursor is not one this server issued');
      before = [Number(m[1]), m[2]!];
    }
    const recorded = recordedOnly ? true : query.recorded;
    return (s: MockSession) =>
      (!query.memberId || s.memberId === query.memberId) &&
      (!query.serverId || s.serverId === query.serverId) &&
      (!query.gatewayId || s.gatewayId === query.gatewayId) &&
      (!query.status || s.status === query.status) &&
      (recorded === undefined || recorded === null || s.recorded === recorded) &&
      (query.from == null || s.startedAt >= query.from) &&
      (query.to == null || s.startedAt < query.to) &&
      (!before || s.startedAt < before[0] || (s.startedAt === before[0] && s.id < before[1]));
  }
  const newestFirst = (a: MockSession, b: MockSession) =>
    b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1);

  function list(query: SessionQuery = {}, recordedOnly: boolean): Page<GatewaySession> {
    ctx.reader();
    tick();
    const limit = Math.min(Math.max(query.limit ?? SESSION_PAGE_DEFAULT, 1), SESSION_PAGE_MAX);
    const rows = g.sessions.filter(sessionFilter(query, recordedOnly)).sort(newestFirst);
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map(sessionOut),
      next: rows.length > limit && last ? `${last.startedAt}_${last.id}` : null,
    };
  }

  /**
   * `?page=` of the same routes (http/gateway.rs `list`): newest first, `sort=started`
   * with `dir`, no search; `live` counted over the whole list.
   */
  function page(
    query: PageQuery<GatewaySessionQuery>,
    recordedOnly: boolean,
  ): Paged<GatewaySession> {
    ctx.reader();
    tick();
    if (query.sort && query.sort !== 'started') {
      fail(400, 'invalid', `this list cannot be sorted by ${query.sort}`);
    }
    const ascending = query.dir ? query.dir === 'asc' : Boolean(query.sort);
    const all = g.sessions.filter((s) => !recordedOnly || s.recorded).sort(newestFirst);
    if (ascending) all.reverse();
    const cut = paginate(
      all,
      { page: query.page, limit: query.limit },
      {
        filter: sessionFilter(query, recordedOnly),
        counts: { live: all.filter((s) => s.status === 'live').length },
      },
    );
    return { ...cut, items: cut.items.map(sessionOut) };
  }

  const call = async <T>(fn: () => T): Promise<T> => {
    await wait();
    return clone(fn());
  };

  function castStream(s: MockSession): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(s.cast ?? '');
    const stop = s.castBrokenAt ?? bytes.length;
    const step = 16 * 1024;
    let at = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= stop) {
          if (s.castBrokenAt !== null) controller.error(new Error('recording chain broken'));
          else controller.close();
          return;
        }
        const end = Math.min(stop, at + step);
        controller.enqueue(bytes.slice(at, end));
        at = end;
      },
    });
  }

  const api: GatewayApi = {
    listGateways: () => call(() => (ctx.reader(), tick(), g.gateways.map(out))),
    pageGateways: (query) =>
      call(() => {
        ctx.reader();
        tick();
        const at = now();
        const rows = g.gateways.map(out);
        return paginate(rows, query, {
          filter: (x) => !query.id || x.id === query.id,
          search: (x) => [x.name, x.address, x.version, ...x.egressAddresses],
          sorts: {
            name: (x) => x.name,
            state: (x) => HEALTH_RANK[gatewayHealth(x, at)],
            seen: (x) => x.lastSeenAt,
            live: (x) => x.liveSessions,
          },
          tags: (x, add) => {
            const health = gatewayHealth(x, at);
            add('enrolled', x.enrolled);
            add(health === 'online' || health === 'stale' ? health : 'setup');
          },
          counts: { live: rows.reduce((sum, x) => sum + x.liveSessions, 0) },
        });
      }),

    createGateway: (input) =>
      call(() => {
        const by = ctx.admin();
        const checked = checkGateway(input, null);
        if (g.gateways.length >= MAX_GATEWAYS) fail(409, 'conflict', 'too many gateways');
        const row: MockGatewayRow = {
          id: `gw-${(data.nextId += 1)}`,
          name: checked.name,
          address: checked.address,
          egressAddresses: checked.egress,
          enrolled: false,
          hostCertificate: false,
          createdAt: now(),
          lastSeenAt: null,
          version: null,
          hostCertExpiresAt: null,
        };
        g.gateways.push(row);
        ctx.log(by, 'gateway.create', {
          ...byOf(by),
          gatewayId: row.id,
          name: row.name,
          address: row.address,
          egressAddresses: row.egressAddresses,
        });
        return out(row);
      }),

    updateGateway: (id, input) =>
      call(() => {
        const by = ctx.admin();
        const row = findGateway(id);
        const checked = checkGateway(input, id);
        const hostOf = (a: string) => a.replace(/:\d+$/, '');
        const renamedHost = hostOf(checked.address) !== hostOf(row.address);
        row.name = checked.name;
        row.address = checked.address;
        row.egressAddresses = checked.egress;
        if (renamedHost && row.hostCertificate) {
          row.hostCertExpiresAt = now() + HOST_CERT_TTL_SECS;
          ctx.log(null, 'gateway.host_certificate.issue', {
            gatewayId: row.id,
            serial: (g.nextSerial += 1),
            host: hostOf(row.address),
            validBefore: row.hostCertExpiresAt,
          });
        }
        ctx.log(by, 'gateway.update', {
          ...byOf(by),
          gatewayId: row.id,
          name: row.name,
          address: row.address,
          egressAddresses: row.egressAddresses,
        });
        return out(row);
      }),

    deleteGateway: (id) =>
      call(() => {
        const by = ctx.admin();
        const row = findGateway(id);
        g.gateways = g.gateways.filter((x) => x.id !== id);
        // Its token stops working: the gateway ends its sessions.
        for (const s of g.sessions) {
          if (s.gatewayId === id && s.status === 'live') {
            s.status = 'terminated';
            s.endReason = 'gateway_removed';
            s.endedAt = now();
          }
        }
        ctx.log(by, 'gateway.delete', { ...byOf(by), gatewayId: row.id, name: row.name });
      }),

    enrollGateway: (id) =>
      call((): EnrollmentToken => {
        const by = ctx.admin();
        const row = findGateway(id);
        const token = `jtw_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
        const expiresAt = now() + ENROLL_TTL_SECS;
        ctx.log(by, 'gateway.enroll_token.create', {
          ...byOf(by),
          gatewayId: row.id,
          name: row.name,
          expiresAt,
          reEnrolment: row.enrolled,
        });
        return {
          token,
          expiresAt,
          // The server's template (http/gateway.rs INSTALL_COMMAND): the token on stdin.
          installCommand: [
            "sudo jafari-team-gateway enroll --server https://team.acme.example --token-file /dev/stdin <<'JAFARI_TEAM_GATEWAY_TOKEN' && sudo systemctl enable --now jafari-team-gateway",
            token,
            'JAFARI_TEAM_GATEWAY_TOKEN',
          ].join('\n'),
        };
      }),

    getGatewaySettings: () => call(() => (ctx.reader(), g.settings)),

    saveGatewaySettings: (s: GatewaySettings) =>
      call(() => {
        const by = ctx.owner();
        const L = GATEWAY_LIMITS;
        const range = (v: number, r: { min: number; max: number }) => v >= r.min && v <= r.max;
        if (!range(s.retentionDays, L.retentionDays)) {
          fail(400, 'invalid', 'retentionDays must be 1–3650');
        }
        if (!range(s.maxRecordingBytes, L.maxRecordingBytes)) {
          fail(400, 'invalid', 'maxRecordingBytes must be 1 MiB – 4 GiB');
        }
        if (!range(s.maxSessionSecs, L.maxSessionSecs)) {
          fail(400, 'invalid', 'maxSessionSecs must be 300–86400');
        }
        if (s.idleTimeoutSecs !== 0 && !range(s.idleTimeoutSecs, L.idleTimeoutSecs)) {
          fail(400, 'invalid', 'idleTimeoutSecs must be 0 or 60–86400');
        }
        if (!range(s.unreachableGraceSecs, L.unreachableGraceSecs)) {
          fail(400, 'invalid', 'unreachableGraceSecs must be 10–600');
        }
        const before = g.settings;
        g.settings = { ...DEFAULT_GATEWAY_SETTINGS, ...s };
        ctx.log(by, 'gateway.settings.update', { ...byOf(by), before, after: g.settings });
        return g.settings;
      }),

    getServerGateway: (id) => call(() => (ctx.reader(), serverInfo(id))),

    saveServerGateway: (id, input) =>
      call(() => {
        const by = ctx.admin();
        const server = findServer(id);
        if (!ACCESS.includes(input.access)) fail(400, 'invalid', 'unknown access mode');
        const before = serverSettings(id);
        g.servers[id] = {
          access: input.access,
          recordSessions: input.recordSessions,
          allowSftp: input.allowSftp,
        };
        ctx.log(
          by,
          'server.gateway.update',
          { ...byOf(by), before, after: g.servers[id] },
          { serverId: server.id, serverName: server.name, environment: server.environment },
        );
        return serverInfo(id);
      }),

    signHostCertificate: (id, req) =>
      call(() => {
        const by = ctx.admin();
        const key = req.hostPublicKey.trim();
        if (!ED25519_LINE_RE.test(key)) {
          fail(400, 'invalid', 'host key: not an OpenSSH ed25519 public key');
        }
        const server = findServer(id);
        if (server.agent.enrolled) {
          fail(
            409,
            'conflict',
            'this server has an agent: it registers its host key and renews its certificate itself',
          );
        }
        const serial = (g.nextSerial += 1);
        const validBefore = now() + HOST_CERT_TTL_SECS;
        server.agent.hostCertificate = true;
        ctx.log(
          by,
          'server.host_certificate.sign',
          {
            ...byOf(by),
            hostKey: `SHA256:${sha256Hex(key).slice(0, 43)}`,
            serial,
            agentless: true,
          },
          { serverId: server.id, serverName: server.name, environment: server.environment },
        );
        return {
          certificate: `ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t${sha256Hex(`${key}${serial}`)}${sha256Hex(server.host)} ${server.host}`,
          serial,
          validBefore,
        };
      }),

    // `client3::server_prepare`: what the agent would write, public material only.
    serverPreparation: (id) =>
      call(() => {
        ctx.admin();
        const server = findServer(id);
        if (server.agent.enrolled) {
          fail(
            409,
            'conflict',
            'this server has an agent: the agent writes the team settings itself',
          );
        }
        const info = serverInfo(id);
        const access = info.settings.access;
        const users = new Set([
          ...info.principals.map((u) => u.user),
          ...server.osUsers.map((u) => u.user),
        ]);
        const principals = [...users].flatMap((user) => {
          const gw = info.principals.find((u) => u.user === user)?.principals ?? [];
          const own = server.osUsers.find((u) => u.user === user)?.principals ?? [];
          const list = access === 'gateway' ? gw : access === 'both' ? [...gw, ...own] : own;
          return list.length ? [{ user, principals: list }] : [];
        });
        return {
          serverId: server.id,
          serverName: server.name,
          host: server.host,
          port: server.port,
          access,
          userCas: data.cas.filter((c) => c.kind === 'user' && c.active).map((c) => c.publicKey),
          principals,
          krl: btoa(`KRL v${data.krlVersion}`),
          krlVersion: data.krlVersion,
        };
      }),

    listGatewaySessions: (query) => call(() => list(query, false)),
    pageGatewaySessions: (query) => call(() => page(query, false)),

    getGatewaySession: (id) => call(() => (ctx.reader(), tick(), sessionOut(findSession(id)))),

    terminateGatewaySession: (id, reason) =>
      call(() => {
        const by: Member = ctx.admin();
        tick();
        const s = findSession(id);
        if (s.status !== 'live') fail(409, 'conflict', 'the session has ended already');
        // eslint-disable-next-line no-control-regex
        const clean = [...reason.replace(/[\u0000-\u001f\u007f]/g, '')].slice(0, 500).join('');
        s.terminateRequested = true;
        s.terminateRequestedAt = now();
        ctx.log(
          by,
          'gateway.session.terminate_requested',
          { ...byOf(by), sessionId: s.id, reason: clean },
          {
            ...subject(s),
            memberId: s.memberId,
            memberLogin: s.memberLogin,
          },
        );
        return sessionOut(s);
      }),

    listRecordings: (query) => call(() => list(query, true)),
    pageRecordings: (query) => call(() => page(query, true)),

    getRecording: (id) => call(() => (ctx.reader(), tick(), sessionOut(findSession(id, true)))),

    openRecordingCast: async (id): Promise<CastDownload> => {
      await wait();
      const by = ctx.reader();
      const s = g.sessions.find((x) => x.id === id && x.recorded && !x.recordingPurged);
      if (!s || s.cast === null) fail(404, 'not_found', 'recording not found');
      // On record before the first byte, as the server does.
      ctx.log(
        by,
        'recording.download',
        {
          ...byOf(by),
          sessionId: s.id,
          ip: '127.0.0.1',
          live: s.status === 'live',
          recordingBytes: s.recordingBytes,
          recordingSha256: s.recordingSha256,
        },
        { ...subject(s), memberId: s.memberId, memberLogin: s.memberLogin },
      );
      return { stream: castStream(s), size: null };
    },

    recordingCastUrl: () => null,
  };
  return api;
}
