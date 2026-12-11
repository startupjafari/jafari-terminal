import type { Notification } from '@jafari-terminal/shared-types/team';

import { hasMessage, t } from '../i18n';

export type Severity = 'info' | 'warning' | 'critical';

export function severityOf(n: Pick<Notification, 'severity'>): Severity {
  return n.severity === 'critical' || n.severity === 'warning' ? n.severity : 'info';
}

/** The console's own name of a notification kind; the server's English title stays the detail. */
export function notificationTitle(n: Pick<Notification, 'kind'>): string {
  const key = `notification.kind.${n.kind}`;
  return hasMessage(key) ? t(key) : n.kind;
}

/** Kinds the list can be filtered by (`NotificationQuery.kind`: exact or prefix with `*`). */
export const NOTIFICATION_KINDS: readonly string[] = [
  'revocation.lag',
  'sshd.revoked_active',
  'agent.enforcement',
  'sshd.bypass',
  'breakglass.*',
  'access.production_granted',
  'approval.pending',
  'login.lockout',
  'member.*',
  'agent.error',
  'ca.*',
  'settings.four_eyes',
];

/** What a notification is about: a short type shown on it (the kind's first part). */
export type NotificationType =
  'servers' | 'breakGlass' | 'access' | 'changes' | 'members' | 'ca' | 'settings' | 'other';

export function notificationType(kind: string): NotificationType {
  const head = kind.split('.')[0];
  switch (head) {
    case 'revocation':
    case 'sshd':
    case 'agent':
      return 'servers';
    case 'breakglass':
      return 'breakGlass';
    case 'access':
      return 'access';
    case 'approval':
      return 'changes';
    case 'login':
    case 'member':
      return 'members';
    case 'ca':
      return 'ca';
    case 'settings':
      return 'settings';
    default:
      return 'other';
  }
}

export function unreadCount(list: readonly Notification[]): number {
  return list.filter((n) => !n.read).length;
}

export function unreadCritical(list: readonly Notification[]): Notification[] {
  return list.filter((n) => !n.read && severityOf(n) === 'critical');
}

export interface NotificationLink {
  /** Which i18n label the link gets. */
  target:
    | 'audit'
    | 'auditRecord'
    | 'server'
    | 'request'
    | 'change'
    | 'authorities'
    | 'breakGlass'
    | 'security';
  to: string;
}

function query(path: string, params: Record<string, string | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

/** The Audit screen opened on one record (`Notification.auditSeq`, `AuditRecord.seq`). */
export function auditRecordPath(seq: number): string {
  return `/audit?seq=${seq}`;
}

/**
 * Audit kinds behind a notification kind: the fallback for a notification
 * without `auditSeq` (a state the server noticed itself, or an older server).
 * The link then opens the audit log filtered to the kind and the server or
 * member it is about.
 */
const AUDIT_KIND: Record<string, string> = {
  'revocation.lag': 'agent.lagging',
  'sshd.bypass': 'sshd.accepted.bypass',
  'sshd.revoked_active': 'sshd.revoked_active',
  'agent.enforcement': 'agent.enforcement',
  'agent.error': 'agent.*',
  'login.lockout': 'member.login.lockout',
  'member.credentials.reset': 'member.credentials.reset',
  'member.login.after_reset': 'member.login.after_reset',
  'breakglass.issued': 'breakglass.issued',
  'breakglass.used': 'breakglass.used',
  'breakglass.revoked': 'breakglass.revoked',
  'ca.rotation.started': 'ca.rotate.start',
  'ca.retired': 'ca.retire',
  'settings.four_eyes': 'settings.security.update',
  'access.production_granted': 'access.request.approved',
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** Where a notification leads: the thing to act on first, then the audit trail. */
export function notificationLinks(n: Notification): NotificationLink[] {
  const links: NotificationLink[] = [];
  const details = n.details ?? {};
  const requestId = text(details.requestId);
  const changeId = text(details.changeId);

  if (changeId) links.push({ target: 'change', to: query('/changes', { id: changeId }) });
  if (requestId) links.push({ target: 'request', to: query('/access', { id: requestId }) });
  if (n.kind === 'approval.pending' && !changeId && !requestId) {
    links.push({ target: 'request', to: '/access' });
  }
  if (n.kind.startsWith('ca.')) links.push({ target: 'authorities', to: '/authorities' });
  if (n.kind.startsWith('breakglass.')) links.push({ target: 'breakGlass', to: '/break-glass' });
  if (n.kind === 'settings.four_eyes') links.push({ target: 'security', to: '/security' });
  if (n.serverId) links.push({ target: 'server', to: query('/servers', { id: n.serverId }) });

  // The exact record when the server says which one it is.
  if (typeof n.auditSeq === 'number' && Number.isSafeInteger(n.auditSeq) && n.auditSeq > 0) {
    links.push({ target: 'auditRecord', to: auditRecordPath(n.auditSeq) });
    return links;
  }

  const policyGrant = n.kind === 'access.production_granted' && !requestId;
  const kind = policyGrant ? 'policy.*' : AUDIT_KIND[n.kind];
  if (kind) {
    links.push({
      target: 'audit',
      to: query('/audit', {
        kind,
        serverId: n.serverId,
        // The member of a notification is its subject or its actor; for the
        // kinds below the audit record's member is the same person.
        memberId: n.kind.startsWith('member.') || n.kind === 'login.lockout' ? n.memberId : null,
      }),
    });
  }
  return links;
}
