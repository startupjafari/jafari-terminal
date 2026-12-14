import type {
  AccessRequest,
  AuditRecord,
  BreakGlassCertificate,
  Notification,
  PendingChange,
  PolicyInput,
  Role,
  SecuritySettings,
  TeamServerInput,
} from '@jafari-terminal/shared-types/team';

import type { SeedNotification, TeamAdminSeed } from './seed-file';

/**
 * Phase 2 state of mock mode: access on request, four-eyes, CA rotation,
 * notifications, break-glass, SCIM. The data is `teamAdmin.phase2` of
 * seed.json: every list holds the states the screens must show (pending,
 * decided, expired, blocked …) over a few months of history.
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

/** The phase 2 state of a loaded seed; `fourEyes` overrides the file's default. */
export function createPhase2Seed(seed: TeamAdminSeed, fourEyes: boolean): MockPhase2 {
  const { notifications, security, ...rest } = seed.phase2;
  return {
    ...rest,
    security: { ...security, fourEyes },
    notifications: notifications.map(({ auditOf: _auditOf, ...n }) => ({ ...n, auditSeq: null })),
    resets: {},
  };
}

/**
 * Fills `Notification.auditSeq` once the seeded audit trail has its sequence
 * numbers: a notification that reports an event with an audit record
 * (`Notice::audit` on the server) names it in seed.json as `auditOf` (the
 * record's kind and the detail that identifies it). The rest are states the
 * server noticed itself and keep `auditSeq: null`.
 */
export function linkNotificationAudit(
  seeded: readonly SeedNotification[],
  notifications: Notification[],
  audit: readonly AuditRecord[],
): void {
  for (const n of notifications) {
    const link = seeded.find((s) => s.id === n.id)?.auditOf;
    if (!link) continue;
    const record = audit.find((r) => r.kind === link.kind && r.details[link.key] === link.value);
    n.auditSeq = record?.seq ?? null;
  }
}
