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
};
