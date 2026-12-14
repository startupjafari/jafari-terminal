import type {
  AuditRecord,
  CaInfo,
  Device,
  GatewaySessionStatus,
  GatewaySettings,
  Member,
  Notification,
  Policy,
  PresenceEntry,
  Revocation,
  ServerGatewaySettings,
  ServerGroup,
  SpaceSettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

// The one file with all demo data of the repository. Only its `teamAdmin`
// part is imported by name, so the bundler leaves the other sections (the
// live stand's) out of the mocked build. TypeScript infers the literal shape;
// the loader reads it through the types below.
import { teamAdmin as seedSection } from '../../../../seed.json';
import type { CastStep } from './casts';
import type { MockPhase2 } from './seed-phase2';
import type { MockGatewayRow } from './seed-gateway';

/**
 * `teamAdmin` of seed.json once `loadSeed` has turned its times into numbers.
 * In the file every time is a string relative to the start of the mock:
 * `now`, `now-9d`, `now-2h7m`, `now+30d`, `now-9d+1s` (units d, h, m, s).
 * Keys that start with `$` are comments and are dropped.
 */
export interface TeamAdminSeed {
  space: { id: string; slug: string; publicUrl: string };
  /** The owner's sign-in; every seeded member shares the password and the TOTP code. */
  signIn: { email: string; password: string; totp: string };
  accounts: { totpSecret: string; initial: Record<string, string> };
  krlVersion: number;
  nextId: number;
  nextSerial: number;
  members: Member[];
  devices: Device[];
  groups: ServerGroup[];
  servers: TeamServer[];
  policies: Policy[];
  revocations: Revocation[];
  presence: PresenceEntry[];
  cas: CaInfo[];
  settings: SpaceSettings;
  /** `resets` start empty; notifications carry `auditOf` until linked. */
  phase2: Omit<MockPhase2, 'notifications' | 'resets'> & { notifications: SeedNotification[] };
  gateway: {
    serialStart: number;
    gateways: MockGatewayRow[];
    settings: GatewaySettings;
    servers: Record<string, ServerGatewaySettings>;
    sessions: SessionSpec[];
    /** Recordings downloaded by an auditor (`recording.download`). */
    downloads: { sessionId: string; memberId: string; at: number; ip: string }[];
  };
  audit: SeedAuditRecord[];
  casts: Record<string, CastStep[]>;
}

/** A notification; `auditOf` names the audit record it reports (`Notice::audit`). */
export interface SeedNotification extends Notification {
  auditOf?: { kind: string; key: string; value: unknown };
}

/** An audit record without `seq`/`hash`, its subject given by ids. */
export interface SeedAuditRecord {
  at: number;
  source: AuditRecord['source'];
  kind: string;
  member?: string;
  device?: string;
  server?: string;
  details: Record<string, unknown>;
}

/** A gateway session; its recording, serials and audit records are generated. */
export interface SessionSpec {
  id: string;
  gatewayId: string;
  memberId: string;
  serverId: string;
  osUser: string;
  startedAt: number;
  /** A key of `casts`; null = not recorded. */
  script: string | null;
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

function section(): TeamAdminSeed {
  const teamAdmin = seedSection as unknown as TeamAdminSeed | undefined;
  if (!teamAdmin) throw new Error('seed.json has no «teamAdmin» section');
  return teamAdmin;
}
const RAW = section();

/** The parts of the seed that hold no times: usable without `loadSeed`. */
export const SEED_FILE: Pick<TeamAdminSeed, 'space' | 'signIn' | 'accounts' | 'casts'> = RAW;

const TIME_RE = /^now((?:[+-](?:\d+[dhms])+)*)$/;
const UNIT: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };

/** `now-2h7m` → seconds relative to now (-7620); null for anything else. */
export function parseRelativeTime(text: string): number | null {
  const match = TIME_RE.exec(text);
  if (!match) return null;
  let total = 0;
  for (const [, sign, body] of match[1]!.matchAll(/([+-])((?:\d+[dhms])+)/g)) {
    let value = 0;
    for (const [, n, unit] of body!.matchAll(/(\d+)([dhms])/g)) value += Number(n) * UNIT[unit!]!;
    total += sign === '-' ? -value : value;
  }
  return total;
}

/** A deep copy with every relative time turned into unix seconds and `$` keys dropped. */
function resolve(value: unknown, now: number): unknown {
  if (typeof value === 'string') {
    const offset = parseRelativeTime(value);
    return offset === null ? value : now + offset;
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, now));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (!key.startsWith('$')) out[key] = resolve(v, now);
    }
    return out;
  }
  return value;
}

/** A fresh, mutable copy of the seed with the times of `now`. */
export function loadSeed(now: number): TeamAdminSeed {
  // `casts` hold text, not data with times: shared as they are.
  const { casts, ...data } = RAW;
  return { ...(resolve(data, now) as Omit<TeamAdminSeed, 'casts'>), casts };
}
