import type { AuditRecord } from '@jafari-terminal/shared-types/team';

import { GATEWAY_AUDIT_FAMILIES, GATEWAY_AUDIT_KINDS, isGatewaySecurityEvent } from './gateway';

/**
 * An ACCEPTED sshd login that was not made with a team certificate (a plain
 * key in `authorized_keys`, a password): access that bypassed the team's
 * policies. Recorded by the Team Server from the agent's report.
 */
export const AUDIT_KIND_BYPASS = 'sshd.accepted.bypass';

export function isBypassLogin(record: Pick<AuditRecord, 'kind'>): boolean {
  return record.kind === AUDIT_KIND_BYPASS;
}

/** Emergency access (TD-014): issuing, using or revoking a break-glass certificate. */
export function isBreakGlass(record: Pick<AuditRecord, 'kind'>): boolean {
  return record.kind.startsWith('breakglass.');
}

/**
 * An agent event the agent could not tie to a real sshd process (a line in a
 * log file anybody with write access could have produced): kept, named, but
 * it proves nothing about who logged in (`details.unverified`).
 */
export function isUnverified(record: Pick<AuditRecord, 'details'>): boolean {
  return record.details?.unverified === true;
}

/**
 * The console's own words for the kinds whose meaning is not obvious from the
 * dotted name (i18n `audit.kindLabel.<kind>`); the raw kind stays visible.
 */
export const LABELLED_AUDIT_KINDS: readonly string[] = [
  'sshd.terminated',
  'sshd.revoked_active',
  'agent.enforcement',
  'agent.lagging',
  'agent.recovered',
  'agent.sequence_jump',
  'agent.sequence_reset',
  'breakglass.issued',
  'breakglass.used',
  'breakglass.revoked',
  'change.proposed',
  'change.approved',
  'change.rejected',
  'change.cancelled',
  'change.expired',
  'access.request.create',
  'access.request.approved',
  'access.request.denied',
  'access.request.cancelled',
  'access.request.expired',
  'access.request.revoked',
  'scim.token.create',
  'scim.token.rotate',
  'scim.token.delete',
  'scim.user.create',
  'scim.user.update',
  'scim.user.activate',
  'scim.user.deactivate',
  'scim.user.delete',
  'scim.group.create',
  'scim.group.update',
  'scim.group.delete',
  'ca.rotate.start',
  'ca.retire',
  'settings.security.update',
  'member.login.after_reset',
  'member.login.lockout',
  'secret.rotate',
  ...GATEWAY_AUDIT_KINDS,
];

/**
 * Audit kinds the Team Server writes, offered as suggestions in the kind
 * filter. The filter is exact, or a prefix when it ends with `*` (`sshd.*`).
 */
export const KNOWN_AUDIT_KINDS: readonly string[] = [
  AUDIT_KIND_BYPASS,
  'sshd.accepted',
  'sshd.rejected',
  'sshd.closed',
  'sshd.*',
  'member.login',
  'member.login.failed',
  'member.login.denied',
  'member.logout',
  'member.create',
  'member.update',
  'member.deactivate',
  'member.activate',
  'member.revoke',
  'member.credentials.reset',
  'member.password.change',
  'member.totp.enroll',
  'session.create',
  'device.register',
  'device.approve',
  'device.revoke',
  'certificate.issue',
  'certificate.refused',
  'certificate.revoke',
  'host_certificate.issue',
  'policy.create',
  'policy.update',
  'policy.delete',
  'group.create',
  'group.update',
  'group.delete',
  'server.create',
  'server.update',
  'server.delete',
  'agent.enroll',
  'agent.enroll.failed',
  'agent.enroll_token.create',
  'agent.error',
  'agent.*',
  'settings.update',
  'session.open',
  'session.close',
  'action',
  ...LABELLED_AUDIT_KINDS,
  'breakglass.*',
  'change.*',
  'access.*',
  'scim.*',
  'ca.*',
  ...GATEWAY_AUDIT_FAMILIES,
];

export const AUDIT_SOURCES = ['server', 'agent', 'client'] as const;

/**
 * Whether a record belongs in «Recent security events» of the Overview. The
 * contract has no severity or multi-kind filter, so this is a client-side
 * pick over the latest page: denials, revocations and changes to who may do what.
 */
export function isSecurityEvent(record: Pick<AuditRecord, 'kind'>): boolean {
  const kind = record.kind;
  return (
    kind === AUDIT_KIND_BYPASS ||
    kind === 'sshd.rejected' ||
    kind.endsWith('.revoke') ||
    kind.endsWith('.failed') ||
    kind.endsWith('.denied') ||
    kind === 'certificate.refused' ||
    kind === 'agent.error' ||
    kind === 'agent.enforcement' ||
    kind === 'agent.lagging' ||
    kind === 'sshd.revoked_active' ||
    kind === 'sshd.terminated' ||
    kind.startsWith('change.') ||
    kind === 'access.request.approved' ||
    kind === 'access.request.revoked' ||
    kind.startsWith('scim.token') ||
    kind.startsWith('ca.') ||
    kind === 'member.login.after_reset' ||
    kind === 'member.login.lockout' ||
    kind.startsWith('policy.') ||
    kind.startsWith('breakglass') ||
    kind.startsWith('settings.') ||
    kind === 'member.deactivate' ||
    kind === 'member.update' ||
    kind === 'member.create' ||
    kind === 'member.credentials.reset' ||
    kind === 'device.register' ||
    kind === 'device.approve' ||
    isGatewaySecurityEvent(kind)
  );
}

/** A short «key: value» line of a record's details for the table. */
export function detailsPreview(details: Record<string, unknown> | null | undefined, max = 4) {
  if (!details) return '';
  return Object.entries(details)
    .filter(([, v]) => v !== null && v !== '' && v !== undefined)
    .slice(0, max)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
}
