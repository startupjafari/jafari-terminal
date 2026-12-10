import type {
  AuditRecord,
  Gateway,
  GatewaySession,
  GatewaySettings,
  OsUser,
  ServerAccess,
} from '@jafari-terminal/shared-types/team';

/** `ServerAccess` values in the order the editor offers them. */
export const SERVER_ACCESS_MODES: readonly ServerAccess[] = ['direct', 'gateway', 'both'];

/** Server limits of `GatewaySettings` (http/gateway.rs `settings_put`). */
export const GATEWAY_LIMITS = {
  retentionDays: { min: 1, max: 3650 },
  maxRecordingBytes: { min: 1 << 20, max: 4 * 1024 * 1024 * 1024 },
  maxSessionSecs: { min: 300, max: 86_400 },
  /** 0 = never, else this range. */
  idleTimeoutSecs: { min: 60, max: 86_400 },
  unreachableGraceSecs: { min: 10, max: 600 },
} as const;

export const MIB = 1024 * 1024;

/** `GatewaySettings::default()`. */
export const DEFAULT_GATEWAY_SETTINGS: GatewaySettings = {
  recordInput: false,
  retentionDays: 90,
  maxRecordingBytes: 256 * MIB,
  maxSessionSecs: 12 * 3600,
  idleTimeoutSecs: 3600,
  unreachableGraceSecs: 60,
};

/** Which fields of `GatewaySettings` are out of the server's range. */
export function gatewaySettingsErrors(s: GatewaySettings): (keyof GatewaySettings)[] {
  const bad: (keyof GatewaySettings)[] = [];
  const within = (v: number, r: { min: number; max: number }) =>
    Number.isInteger(v) && v >= r.min && v <= r.max;
  if (!within(s.retentionDays, GATEWAY_LIMITS.retentionDays)) bad.push('retentionDays');
  if (!within(s.maxRecordingBytes, GATEWAY_LIMITS.maxRecordingBytes)) {
    bad.push('maxRecordingBytes');
  }
  if (!within(s.maxSessionSecs, GATEWAY_LIMITS.maxSessionSecs)) bad.push('maxSessionSecs');
  if (s.idleTimeoutSecs !== 0 && !within(s.idleTimeoutSecs, GATEWAY_LIMITS.idleTimeoutSecs)) {
    bad.push('idleTimeoutSecs');
  }
  if (!within(s.unreachableGraceSecs, GATEWAY_LIMITS.unreachableGraceSecs)) {
    bad.push('unreachableGraceSecs');
  }
  return bad;
}

// ───────────────────────── addresses ─────────────────────────

function isIpv4(text: string): boolean {
  const parts = text.split('.');
  return (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === '0' || !p.startsWith('0')))
  );
}

function isIpv6(text: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(text) || !text.includes(':')) return false;
  try {
    // The URL parser validates (and normalises) an IPv6 literal.
    return new URL(`http://[${text}]/`).hostname.length > 2;
  } catch {
    return false;
  }
}

/** An IP address or CIDR, as `Cidr::parse` of the server accepts it (`10.0.5.10`, `10.30.0.0/28`, `2001:db8::/48`). */
export function isIpOrCidr(value: string): boolean {
  const text = value.trim();
  const [ip = '', bits, extra] = text.split('/');
  if (extra !== undefined) return false;
  const v4 = isIpv4(ip);
  const v6 = !v4 && isIpv6(ip);
  if (!v4 && !v6) return false;
  if (bits === undefined) return true;
  if (!/^\d{1,3}$/.test(bits)) return false;
  return Number(bits) <= (v4 ? 32 : 128);
}

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

/** `host[:port]` of a gateway: a DNS name or an IP address (IPv6 in brackets with a port). */
export function isGatewayAddress(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  const bracket = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
  if (bracket) return isIpv6(bracket[1]!) && portOk(bracket[2]);
  if (isIpv6(text)) return true;
  const [host = '', port, extra] = text.split(':');
  if (extra !== undefined) return false;
  return (isIpv4(host) || HOST_RE.test(host)) && portOk(port);
}

function portOk(port: string | undefined): boolean {
  if (port === undefined) return true;
  const n = Number(port);
  return /^\d{1,5}$/.test(port) && n >= 1 && n <= 65535;
}

// ───────────────────────── gateways ─────────────────────────

/** A gateway polls every 5 s; two minutes of silence is worth a look. */
export const GATEWAY_STALE_SECS = 120;

export type GatewayHealth = 'notEnrolled' | 'noHostCertificate' | 'stale' | 'online';

export function gatewayHealth(g: Gateway, now: number): GatewayHealth {
  if (!g.enrolled) return 'notEnrolled';
  if (g.lastSeenAt === null || now - g.lastSeenAt > GATEWAY_STALE_SECS) return 'stale';
  if (!g.hostCertificate) return 'noHostCertificate';
  return 'online';
}

/** Enrolled gateways that have not been heard from recently (Overview tile). */
export function staleGateways(gateways: readonly Gateway[], now: number): Gateway[] {
  return gateways.filter((g) => g.enrolled && gatewayHealth(g, now) === 'stale');
}

// ───────────────────────── sessions ─────────────────────────

/** Seconds a session lasted, or has lasted so far. */
export function sessionDuration(s: Pick<GatewaySession, 'startedAt' | 'endedAt'>, now: number) {
  return Math.max(0, (s.endedAt ?? now) - s.startedAt);
}

/** End reasons the console has its own words for (`gateway.endReason.<reason>`). */
export const KNOWN_END_REASONS: readonly string[] = [
  'closed',
  'target_closed',
  'deadline',
  'idle',
  'stalled',
  'recording_unavailable',
  'recording_limit',
  'recording_rejected',
  'server_unreachable',
  'gateway_removed',
  'shutdown',
  'target_unavailable',
  'bad_session_certificate',
  'admin',
  'member_disabled',
  'device_disabled',
  'revoked',
  'access_removed',
  'unknown_session',
  'lost',
];

/** «1.5 MiB», «640 KiB», «12 B». */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

// ───────────────────────── agentless servers ─────────────────────────

/** Paths of ADMIN_GUIDE §9.2 / §25.4. */
export const SSHD_PATHS = {
  hostCertificate: '/etc/ssh/ssh_host_ed25519_key-cert.pub',
  userCa: '/etc/ssh/jafari-team/user_ca.pub',
  principalsDir: '/etc/ssh/jafari-team/principals',
  /** Written by the agent and by «Prepare server» (ADMIN_GUIDE §29, TD-041). */
  krl: '/etc/ssh/jafari-team/revoked.krl',
  configDropIn: '/etc/ssh/sshd_config.d/50-jafari-team.conf',
} as const;

/** Single quotes for a POSIX shell word, only when the value needs them. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._@%+:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * `jafari team prepare … --plan` (ADMIN_GUIDE §29): shows what «Prepare
 * server» would do and changes nothing. The profile is the administrator's
 * own SSH profile of that server, which the console cannot know.
 */
export function preparePlanCommand(serverName: string): string {
  return `jafari team prepare <profile> --server ${shellWord(serverName)} --plan`;
}

/** The `sshd_config` lines of ADMIN_GUIDE §25.4 step 4. */
export function sshdConfigLines(): string {
  return [
    `HostCertificate ${SSHD_PATHS.hostCertificate}`,
    `TrustedUserCAKeys ${SSHD_PATHS.userCa}`,
    `AuthorizedPrincipalsFile ${SSHD_PATHS.principalsDir}/%u`,
  ].join('\n');
}

/**
 * Principals files of a server without an agent (ADMIN_GUIDE §25.4 step 2):
 * `gateway` — only the gateway principal; `both` — it and the catalog's
 * principals; `direct` — the catalog's only.
 */
export function principalsFileCommands(
  access: ServerAccess,
  gatewayPrincipals: readonly OsUser[],
  catalog: readonly OsUser[],
): string {
  const users = new Set([...gatewayPrincipals.map((u) => u.user), ...catalog.map((u) => u.user)]);
  const lines: string[] = [];
  for (const user of users) {
    const gw = gatewayPrincipals.find((u) => u.user === user)?.principals ?? [];
    const own = catalog.find((u) => u.user === user)?.principals ?? [];
    const principals = access === 'gateway' ? gw : access === 'both' ? [...gw, ...own] : own;
    if (!principals.length) continue;
    lines.push(
      `printf '%s\\n' ${principals.map((p) => `'${p}'`).join(' ')} > ${SSHD_PATHS.principalsDir}/${user}`,
    );
  }
  return lines.join('\n');
}

export const ED25519_LINE_RE = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]{20,}( .*)?$/;

// ───────────────────────── audit ─────────────────────────

/** Audit kinds of phase 3 (API.md §7.6) with labels of their own. */
export const GATEWAY_AUDIT_KINDS: readonly string[] = [
  'gateway.create',
  'gateway.update',
  'gateway.delete',
  'gateway.enroll',
  'gateway.enroll.failed',
  'gateway.enroll_token.create',
  'gateway.host_certificate.issue',
  'gateway.settings.update',
  'server.gateway.update',
  'server.host_certificate.sign',
  'gateway.session.started',
  'gateway.session.refused',
  'gateway.session.denied_request',
  'gateway.session.terminate_requested',
  'gateway.session.ended',
  'gateway.session.terminated',
  // API.md §9.5: logins the gateway refused itself, before asking the server.
  'gateway.login.refused',
  'gateway.login.refused.suppressed',
  'recording.download',
  'recording.purged',
];

/** Prefix filters of the families (the audit filter takes `x.*`). */
export const GATEWAY_AUDIT_FAMILIES: readonly string[] = [
  'gateway.*',
  'gateway.session.*',
  'gateway.login.*',
  'recording.*',
];

/** Phase 3 records the Overview counts as security events. */
export function isGatewaySecurityEvent(kind: string): boolean {
  return (
    kind === 'gateway.session.refused' ||
    kind === 'gateway.session.denied_request' ||
    kind === 'gateway.login.refused' ||
    kind === 'gateway.login.refused.suppressed' ||
    kind === 'gateway.session.terminate_requested' ||
    kind === 'gateway.session.terminated' ||
    kind === 'gateway.settings.update' ||
    kind === 'gateway.create' ||
    kind === 'gateway.delete' ||
    kind === 'gateway.enroll' ||
    kind === 'server.gateway.update' ||
    kind === 'server.host_certificate.sign' ||
    kind === 'recording.download'
  );
}

/** Where an audit record of phase 3 points to in the console. */
export interface GatewayAuditLink {
  kind: 'session' | 'recording' | 'gateway';
  id: string;
  path: string;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function gatewayAuditLinks(record: Pick<AuditRecord, 'kind' | 'details'>) {
  const links: GatewayAuditLink[] = [];
  const sessionId = str(record.details?.sessionId);
  const gatewayId = str(record.details?.gatewayId);
  if (sessionId) {
    links.push({ kind: 'session', id: sessionId, path: sessionPath(sessionId) });
    const recorded =
      record.kind.startsWith('recording.') ||
      typeof record.details?.recordingSha256 === 'string' ||
      typeof record.details?.recordingBytes === 'number';
    if (recorded) {
      links.push({ kind: 'recording', id: sessionId, path: recordingPath(sessionId) });
    }
  }
  if (gatewayId)
    links.push({ kind: 'gateway', id: gatewayId, path: `/gateways?id=${enc(gatewayId)}` });
  return links;
}

const enc = encodeURIComponent;
export const sessionPath = (id: string) => `/sessions?id=${enc(id)}`;
export const recordingPath = (id: string) => `/recordings?id=${enc(id)}`;

/**
 * What the audit log says about the integrity of a session's recording, from
 * its `gateway.session.ended` / `.terminated` record (API.md §7.3).
 */
export type RecordingIntegrity =
  | { state: 'agrees' }
  | { state: 'differs'; gatewayChunks?: number; gatewayBytes?: number }
  | { state: 'broken'; seq: number }
  | { state: 'unknown' };

export function recordingIntegrity(end: Pick<AuditRecord, 'details'> | undefined) {
  const d = end?.details;
  if (!d) return { state: 'unknown' } as RecordingIntegrity;
  if (typeof d.recordingBroken === 'number') {
    return { state: 'broken', seq: d.recordingBroken } as RecordingIntegrity;
  }
  if (d.gatewayAgrees === true) return { state: 'agrees' } as RecordingIntegrity;
  if (d.gatewayAgrees === false) {
    return {
      state: 'differs',
      gatewayChunks: typeof d.gatewayChunks === 'number' ? d.gatewayChunks : undefined,
      gatewayBytes: typeof d.gatewayBytes === 'number' ? d.gatewayBytes : undefined,
    } as RecordingIntegrity;
  }
  return { state: 'unknown' } as RecordingIntegrity;
}
