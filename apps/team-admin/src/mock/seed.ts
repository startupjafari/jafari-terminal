import type {
  AuditRecord,
  CaInfo,
  Device,
  Member,
  Policy,
  PresenceEntry,
  Revocation,
  ServerGroup,
  SpaceSettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { loadSeed, SEED_FILE, type SeedAuditRecord, type TeamAdminSeed } from './seed-file';
import { createGatewaySeed, type MockGatewayState } from './seed-gateway';
import { createPhase2Seed, linkNotificationAudit, type MockPhase2 } from './seed-phase2';
import { clone } from './util';

/**
 * State of mock mode, built from `teamAdmin` of seed.json (the repository's
 * one file of demo data): a fictional company («Acme», ~18 people, ~20
 * servers) a few months into using the space, with every state the screens
 * have to show: pending and disabled devices, deactivated and never signed-in
 * members, agents that lag behind the KRL or went silent, servers without an
 * agent, a disabled policy, audit records from all three sources. Times in
 * the file are relative to `now`.
 */
export interface MockData {
  /** The space as `/api/meta` and the install commands name it. */
  space: TeamAdminSeed['space'];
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

/** Password of every seeded member who has signed in before (seed.json `signIn`). */
export const MOCK_PASSWORD = SEED_FILE.signIn.password;
export const MOCK_TOTP = SEED_FILE.signIn.totp;
/** Base32 secret shown by the mock's TOTP enrolment step. */
export const MOCK_TOTP_SECRET = SEED_FILE.accounts.totpSecret;
/** Initial password of the seeded member who has never signed in (`erlan`). */
export const MOCK_INITIAL_PASSWORD = SEED_FILE.accounts.initial['m-erlan'] ?? '';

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

/** The seed's compact audit record → the record as the server writes it (no seq/hash yet). */
function expandAudit(
  r: SeedAuditRecord,
  members: readonly Member[],
  servers: readonly TeamServer[],
): Omit<AuditRecord, 'seq' | 'hash'> {
  const member = r.member ? members.find((m) => m.id === r.member) : undefined;
  const server = r.server ? servers.find((s) => s.id === r.server) : undefined;
  if ((r.member && !member) || (r.server && !server)) {
    throw new Error(
      `seed.json: audit record ${r.kind} at ${r.at} names an unknown member or server`,
    );
  }
  return {
    at: r.at,
    source: r.source,
    kind: r.kind,
    memberId: member?.id ?? null,
    memberLogin: member?.login ?? null,
    deviceId: r.device ?? null,
    serverId: server?.id ?? null,
    serverName: server?.name ?? null,
    environment: server?.environment ?? null,
    details: r.details,
  };
}

/**
 * Built states by `now` and four-eyes: generating the recordings and the
 * audit chain of a few months takes a while, and tests start many fakes with
 * the same clock. Every caller gets its own deep copy.
 */
const built = new Map<string, MockData>();

/** The mock's state at `now`, from `teamAdmin` of seed.json. */
export function createSeed(now: number, options: { fourEyes?: boolean } = {}): MockData {
  const fourEyes = options.fourEyes ?? true;
  const key = `${now}|${fourEyes}`;
  let data = built.get(key);
  if (!data) {
    data = buildSeed(now, fourEyes);
    if (built.size >= 4) built.clear();
    built.set(key, data);
  }
  return clone(data);
}

function buildSeed(now: number, fourEyes: boolean): MockData {
  const seed = loadSeed(now);
  const { members, devices, servers } = seed;

  const credentials: MockData['credentials'] = {};
  for (const m of members) {
    const initial = seed.accounts.initial[m.id];
    // Invited, never signed in: initial password, no second factor yet.
    credentials[m.id] = {
      password: initial ?? seed.signIn.password,
      mustChangePassword: initial !== undefined,
      totpConfirmed: initial === undefined,
      failures: 0,
    };
  }

  const phase2 = createPhase2Seed(seed, fourEyes);
  const gw = createGatewaySeed(seed, members, devices, servers);
  const data: MockData = {
    space: seed.space,
    krlVersion: seed.krlVersion,
    members,
    credentials,
    devices,
    groups: seed.groups,
    servers,
    policies: seed.policies,
    revocations: seed.revocations,
    presence: seed.presence,
    audit: [],
    cas: seed.cas,
    settings: seed.settings,
    nextId: seed.nextId,
    nextSerial: seed.nextSerial,
    phase2,
    gateway: gw.state,
  };

  // The audit chain is built oldest first; records of the same second keep
  // the file's order, the gateway's generated ones after them.
  const all = [...seed.audit.map((r) => expandAudit(r, members, servers)), ...gw.audit].sort(
    (x, y) => x.at - y.at,
  );
  for (const e of all) appendAudit(data, e);
  linkNotificationAudit(seed.phase2.notifications, data.phase2.notifications, data.audit);
  return data;
}
