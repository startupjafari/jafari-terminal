import type { AuditRecord } from '@jafari-terminal/shared-types/team';

/**
 * An ACCEPTED sshd login that was not made with a team certificate (a plain
 * key in `authorized_keys`, a password): access that bypassed the team's
 * policies. Recorded by the Team Server from the agent's report.
 */
export const AUDIT_KIND_BYPASS = 'sshd.accepted.bypass';

export function isBypassLogin(record: Pick<AuditRecord, 'kind'>): boolean {
  return record.kind === AUDIT_KIND_BYPASS;
}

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
  'settings.update',
  'session.open',
  'session.close',
  'action',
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
    kind.startsWith('policy.') ||
    kind.startsWith('breakglass') ||
    kind.startsWith('settings.') ||
    kind === 'member.deactivate' ||
    kind === 'member.update' ||
    kind === 'member.create' ||
    kind === 'member.credentials.reset' ||
    kind === 'device.register' ||
    kind === 'device.approve'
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
