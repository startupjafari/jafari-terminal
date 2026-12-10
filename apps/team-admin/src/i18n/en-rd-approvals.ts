import type { ruRdApprovals } from './ru-rd-approvals';

/** English strings of the «approvals» redesign agent: the same keys as `ru-rd-approvals.ts`. */
export const enRdApprovals: Record<keyof typeof ruRdApprovals, string> = {
  'settings.space.description': 'The name of the space and how long a member’s session lasts.',
  'settings.devices.title': 'Devices and servers',
  'settings.devices.description': 'What members do without an administrator.',
  'settings.oidc.off': 'SSO sign-in is off',
  'settings.oidc.offHint': 'Enable OIDC to set the provider and the client parameters.',
  'settings.siem.off': 'Audit export is off',
  'settings.siem.offHint': 'Enable the export to set a syslog or webhook receiver.',
  'security.webhook.off': 'The webhook is off',
  'changes.count': 'Changes: {n}',
  'breakGlass.serialNo': 'serial {serial}',
  'breakGlass.kpi.valid': 'Valid',
  'breakGlass.kpi.validHint': 'servers accept them',
  'breakGlass.kpi.used': 'Used',
  'breakGlass.kpi.usedHint': 'every use is audited',
  'breakGlass.kpi.expired': 'Expired',
  'breakGlass.kpi.expiredHint': 'the lifetime is over',
  'breakGlass.kpi.revoked': 'Revoked',
  'breakGlass.kpi.revokedHint': 'servers refuse them',
  'breakGlass.search': 'Label, justification or serial',
  'breakGlass.details.action': 'Details of certificate {label}',
  'breakGlass.details.description':
    'The server does not keep the certificate itself: only what is known about it.',
  'breakGlass.details.keyId': 'Key ID',
  'breakGlass.details.copyKeyId': 'Copy the key ID',
  'breakGlass.details.copyFingerprint': 'Copy the key fingerprint',
};
