import type { ruRdEntry } from './ru-rd-entry';

/** English strings of the «entry» redesign agent: the same keys as `ru-rd-entry.ts`. */
export const enRdEntry: Record<keyof typeof ruRdEntry, string> = {
  'overview.tile.connected': 'Connected now',
  'overview.tile.members': 'Active members',
  'overview.tile.servers': 'Servers',
  'overview.tile.gatewaySessions': 'Gateway sessions',
  'overview.attention.title': 'Needs attention',
  'overview.attention.toDecideHint': 'Access requests you can decide',
  'overview.critical.short': 'Unread: look at these first',
  'overview.critical.none': 'No unread critical notifications',
  'overview.critical.noneHint': 'Everything else is in the notifications section.',
  'overview.lag.count': 'Servers: {n}',
  'overview.presence.count': 'Sessions: {n}',
  'overview.attention.subtitle': 'Queues and failures that need an action',
  'overview.lag.short': 'The revocation list is not applied or the agent is silent',
  'overview.lag.krlShort': 'KRL',
  'overview.lag.krlOf': 'KRL of the agent {agent}, of the space {space}',
  'overview.presence.short': 'SSH sessions as Terminal apps report them',
  'overview.events.who': 'Member and server',

  'presence.kpi.members': 'Members online',
  'presence.kpi.membersHint': 'With an open SSH session',
  'presence.kpi.sessions': 'Open sessions',
  'presence.kpi.sessionsHint': 'As Terminal apps report',
  'presence.kpi.servers': 'Servers',
  'presence.kpi.serversHint': 'With open sessions',
  'presence.kpi.devices': 'Devices',
  'presence.kpi.devicesHint': 'With active sessions',
  'presence.col.memberDevice': 'Member and device',
  'presence.col.serverUser': 'Server and OS user',
  'presence.search': 'Member, device or server',
  'presence.shown': 'Shown {shown} of {total}',
  'presence.heartbeatAgo': 'signal {time}',

  'notifications.filter.read': 'Read state',
  'notifications.filter.all': 'All',
  'notifications.count': 'Unread: {unread} of {total}',

  'login.brand.product': 'Jafari Terminal Teams',
  'login.brand.subtitle':
    'The administration console of the space: members and devices, server access, the audit log.',
  'login.brand.point.certs': 'Server access with SSH certificates',
  'login.brand.point.approvals': 'Access requests and change approvals',
  'login.brand.point.audit': 'The audit log and session recordings',
  'login.lead': 'Sign in with your account in this space.',
  'login.step.newPassword': 'Replace the initial password',
  'login.step.totpEnroll': 'Set up the authenticator',
  'login.step.totp': 'Confirm the sign-in',
  'login.mock.firstSignInShort': 'first sign-in',
  'login.mock.passwords':
    'Password: demo (erlan starts with welcome-erlan). The authenticator code for everyone: 123456',
};
