import type { AuditRecord } from '@jafari-terminal/shared-types/team';

/** Audit kinds the contract names, offered as suggestions in the kind filter. */
export const KNOWN_AUDIT_KINDS: readonly string[] = [
  'member.login',
  'device.register',
  'certificate.issue',
  'certificate.revoke',
  'policy.update',
  'sshd.accepted',
  'sshd.rejected',
  'sshd.closed',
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
    kind === 'certificate.revoke' ||
    kind === 'sshd.rejected' ||
    kind.endsWith('.failed') ||
    kind.startsWith('policy.') ||
    kind.startsWith('breakglass') ||
    kind.startsWith('settings.') ||
    kind === 'member.deactivate' ||
    kind === 'member.role' ||
    kind === 'member.create' ||
    kind === 'device.disable' ||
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
