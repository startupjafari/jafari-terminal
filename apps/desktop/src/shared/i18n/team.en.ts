// Team mode (Jafari Terminal Teams, phase 1). Spread into en.ts as one block.
import type { teamRu } from './team.ru';

export const teamEn: Record<keyof typeof teamRu, string> = {
  // ── names ──
  'team.title': 'Team',
  'team.mode.personal': 'No account',
  'team.mode.team': 'In a team',
  'team.role.owner': 'Owner',
  'team.role.admin': 'Administrator',
  'team.role.auditor': 'Auditor',
  'team.role.member': 'Member',
  'team.device.pending': 'Waiting for an administrator to approve it',
  'team.device.active': 'Approved',
  'team.device.disabled': 'Disabled by an administrator',

  // ── first start ──
  'team.firstRun.title': 'How will you work?',
  'team.firstRun.description': 'You can change this at any time: Settings → Account.',
  'team.firstRun.personal.title': 'No account',
  'team.firstRun.personal.hint':
    'Servers, keys and settings stay on this computer only. Nothing is sent anywhere.',
  'team.firstRun.team.title': 'Sign in to a team',
  'team.firstRun.team.hint':
    "Your company's servers from its Team Server, reached with short-lived certificates. Personal servers stay on this computer.",

  // ── sign-in ──
  'team.signIn.action': 'Sign in to a team',
  'team.signIn.palette': 'Sign in to a team…',
  'team.signIn.title': 'Sign in to a team',
  'team.signIn.again': 'Sign in again',
  'team.signIn.address': 'Team Server address',
  'team.signIn.addressHint':
    "Your company's server address, e.g. team.example.com. Your administrator gives it to you.",
  'team.signIn.continue': 'Continue',
  'team.signIn.url.empty': 'Enter the Team Server address.',
  'team.signIn.url.invalid':
    'This does not look like a server address. Example: https://team.example.com',
  'team.signIn.url.insecure':
    'An https:// address is required. Plain http:// is allowed for this computer only (localhost).',
  'team.signIn.space': 'Space',
  'team.signIn.code': 'Confirmation code',
  'team.signIn.codeHint':
    'We opened your browser. Check that it shows the same code, then confirm the sign-in there.',
  'team.signIn.browserFailed':
    'The browser could not be opened. Copy the link and open it in a browser yourself.',
  'team.signIn.waiting': 'Waiting for the confirmation in the browser…',
  'team.signIn.openBrowser': 'Open the browser again',
  'team.signIn.copyLink': 'Copy the link',
  'team.signIn.linkCopied': 'Link copied',
  'team.signIn.retry': 'Try again',
  'team.signIn.close': 'Close',
  'team.signIn.failed': 'Sign-in failed',
  'team.signIn.done': 'You are signed in to “{space}”',
  'team.signIn.pending.title': 'This device is waiting for an administrator to approve it',
  'team.signIn.pending.hint':
    'You are signed in. You will be able to connect to team servers once an administrator of “{space}” approves this device. It is re-checked every 30 seconds.',
  'team.signIn.pending.check': 'Check now',
  'team.signIn.pending.still': 'The device is not approved yet',
  'team.signIn.disabled.title': 'This device was disabled by an administrator',
  'team.signIn.disabled.hint':
    'Team servers cannot be reached from this device. Contact an administrator of the space.',
  'team.signIn.unavailable.title': 'Team mode is not available on this computer',
  'team.signIn.unavailable.hint':
    'The device key is kept only in the system keychain. There is none here, or Jafari Terminal runs in Portable Mode. Personal mode works as usual.',
  'team.signIn.unavailable.reason': 'Reason: {reason}',

  // ── Settings → Account ──
  'team.account.pane': 'Account',
  'team.account.paneDescription':
    "How you work: without an account or in your company's team, the device and the certificate",
  'team.account.mode': 'Mode',
  'team.account.mode.personalHint':
    'Everything stays on this computer. No requests to a Team Server.',
  'team.account.mode.teamHint':
    "Team servers use the space's certificates. Personal servers and settings stay on this computer.",
  'team.account.mode.teamOnlyHint':
    "Team servers use the space's certificates. This space does not allow personal servers.",
  'team.account.account': 'Team account',
  'team.account.signedOutHint': "Sign in to your company's Team Server to get its servers.",
  'team.account.sectionMode': 'Mode',
  'team.account.sectionModeHint': 'One Jafari Terminal — without an account or in a team',
  'team.account.sectionSpace': 'Space',
  'team.account.sectionSpaceHint': 'Who you are in the team and on which device',
  'team.account.sectionAccess': 'Access and sync',
  'team.account.sectionAccessHint': 'The certificate is short-lived and renews by itself',
  'team.account.sectionSignOut': 'Sign out',
  'team.account.space': 'Space',
  'team.account.member': 'Member',
  'team.account.role': 'Role',
  'team.account.device': 'Device',
  'team.account.certificate': 'Certificate',
  'team.account.certificate.valid': 'Valid until {time}. Renews automatically.',
  'team.account.certificate.expired':
    'Expired {time}. A new one is requested once the Team Server is reachable.',
  'team.account.certificate.none': 'Not issued yet.',
  'team.account.renew': 'Renew now',
  'team.account.renewed': 'Certificate renewed',
  'team.account.sync': 'Sync',
  'team.account.sync.at': 'Last: {time}.',
  'team.account.sync.never': 'Not done yet.',
  'team.account.sync.offline': 'The Team Server is unreachable right now.',
  'team.account.sync.pendingEvents': "Events waiting to reach the space's audit log: {count}.",
  'team.account.syncNow': 'Sync now',
  'team.account.synced': 'Synced',
  'team.account.lastError': 'Last error',
  'team.account.needsSignIn.title': 'The session has ended',
  'team.account.needsSignIn.hint':
    'Sign in again to see team servers and connect to them. The device will not need a new approval.',
  'team.account.signOut': 'Sign out of the team',
  'team.account.signOutHint':
    'Access to team servers from this computer ends. Personal servers and settings stay.',
  'team.account.signOut.title': 'Sign out of “{space}”?',
  'team.account.signOut.erased': 'Removed from this computer:',
  'team.account.signOut.erased.access': 'access to the space (the session and the certificate)',
  'team.account.signOut.erased.key': 'the device key',
  'team.account.signOut.erased.cache': 'the saved list of team servers',
  'team.account.signOut.sessions': 'Open team sessions will be closed: {count}.',
  'team.account.signOut.kept': 'Kept:',
  'team.account.signOut.kept.personal': 'personal servers, groups and tunnels',
  'team.account.signOut.kept.settings': 'application settings',
  'team.account.signedOut': 'You signed out of the team',

  // ── «Team» ──
  'team.servers.title': 'Team servers',
  'team.servers.readOnly':
    'An administrator of the space maintains this list — it is read-only here.',
  'team.servers.search': 'Search team servers',
  'team.servers.searchPlaceholder': 'Name, address or group',
  'team.servers.refresh': 'Refresh',
  'team.servers.refreshed': 'The list of team servers is up to date',
  'team.servers.loading': 'Loading team servers…',
  'team.servers.empty.title': 'No servers available',
  'team.servers.empty.hint':
    'An administrator of the space has not given you access to any server yet.',
  'team.servers.error.title': 'Could not get the team servers',
  'team.servers.offline': 'The Team Server is unreachable — showing the list saved {time}.',
  'team.servers.offlineNoTime': 'The Team Server is unreachable — showing the saved list.',
  'team.servers.noGroup': 'No group',
  'team.servers.count': 'Servers: {count}',
  'team.servers.connect': 'Connect',
  'team.servers.connectAs': 'Connect as…',
  'team.servers.copyHost': 'Copy address',
  'team.servers.hostCopied': 'Address copied',
  'team.servers.actions': 'Actions',
  'team.servers.details': 'Details',
  'team.servers.noUsers': 'No OS user is allowed for you on this server.',
  'team.servers.users': 'OS users',
  'team.servers.row': '{name}, {host}',
  'team.pickUser.title': 'Connect to “{server}”',
  'team.pickUser.label': 'OS user',
  'team.pickUser.hint': 'The choice is remembered for this server on this computer.',
  'team.pickUser.connect': 'Connect',
  'team.details.title': 'Team server “{server}”',
  'team.details.address': 'Address',
  'team.details.environment': 'Environment',
  'team.details.group': 'Group',
  'team.details.notes': 'Notes',
  'team.details.tunnels':
    'Saved tunnels are not available for team servers yet: they belong to personal servers.',
  'team.details.source': 'A server from the catalog of “{space}”. It cannot be changed here.',

  // ── indicator ──
  'team.indicator.label': 'Team “{space}”: {status}',
  'team.health.ok': 'connected',
  'team.health.syncing': 'checking',
  'team.health.expiring': 'certificate expires soon',
  'team.health.certExpired': 'certificate expired',
  'team.health.needsSignIn': 'sign-in needed',
  'team.health.offline': 'offline',
  'team.health.pending': 'device awaits approval',
  'team.health.disabled': 'device disabled',

  // ── personal servers forbidden ──
  'team.personal.forbidden':
    'The space “{space}” does not allow personal servers. They are not deleted and come back after you sign out of the team.',
  'team.personal.forbiddenShort': 'Personal servers are not allowed by the team space',

  // ── sessions ──
  'team.session.title': '{server} · {user}',
  'team.session.unknownServer': 'Team server',
  'team.host.untrusted':
    "The server is not confirmed by the team's certificate authority. The connection is blocked.",
  'team.host.untrustedHint':
    'This server cannot be trusted by hand. Tell an administrator of the space.',
  'team.host.reason': 'Reason: {reason}',
  'team.host.reason.noCertificate': 'the server presented a key without a certificate',
  'team.host.reason.notHostCertificate': 'the certificate presented is not a host certificate',
  'team.host.reason.unknownAuthority':
    "the certificate is not signed by this space's certificate authority",
  'team.host.reason.expired': "the server's certificate has expired or is not valid yet",
  'team.host.reason.wrongHost': 'the certificate was issued to another server',
  'team.host.reason.badSignature': "the certificate's signature is wrong",
  'team.host.reason.unknown': 'the server did not pass the check',

  // ── errors (by code) ──
  'team.error.keychain_unavailable':
    'Team mode is not available: this computer has no system keychain (or Portable Mode is on).',
  'team.error.invalid_url': 'The Team Server address is not recognised.',
  'team.error.insecure_url':
    'An https:// address is required. Plain http:// is allowed for this computer only.',
  'team.error.api_version':
    'The Team Server speaks another protocol version. Update Jafari Terminal or ask the administrator to update the server.',
  'team.error.unreachable': 'The Team Server is unreachable. Check the address and the network.',
  'team.error.tls': 'No secure connection to the Team Server (TLS error).',
  'team.error.server_error': 'The Team Server answered with an error. Try again later.',
  'team.error.rate_limited': 'Too many requests to the Team Server. Try again a little later.',
  'team.error.protocol': 'The Team Server answered unexpectedly. The versions may not match.',
  'team.error.already_signed_in':
    'You are already in a team. To sign in to another space, sign out of this one first.',
  'team.error.login_not_started': 'The sign-in has not been started. Start again.',
  'team.error.login_denied': 'The sign-in was declined in the browser.',
  'team.error.login_expired': 'The sign-in was not confirmed in time. Start again.',
  'team.error.login_cancelled': 'The sign-in was cancelled.',
  'team.error.browser_unavailable': 'The browser could not be opened.',
  'team.error.not_signed_in': 'You are not in a team. Sign in: Settings → Account.',
  'team.error.signed_out': 'The team session has ended. Sign in again.',
  'team.error.device_pending': 'The device is waiting for an administrator to approve it.',
  'team.error.device_disabled': 'The device was disabled by an administrator of the space.',
  'team.error.device_key_missing':
    'The device key is gone from the system keychain. Sign out of the team and sign in again.',
  'team.error.no_access': 'You have no access to any team server.',
  'team.error.proof_rejected':
    "The Team Server did not accept the device's signature. Try again; if it does not help, sign out of the team and sign in again.",
  'team.error.forbidden': 'The Team Server does not allow this.',
  'team.error.certificate_expired':
    'The certificate has expired and the Team Server is unreachable — a new one cannot be issued now. Connecting will work again once the Team Server is reachable.',
  'team.error.certificate_unavailable':
    'There is no certificate yet and the Team Server is unreachable — connecting is not possible now.',
  'team.error.server_not_found':
    'The server is not in the team catalog: access was removed or the list is out of date. Refresh the list.',
  'team.error.os_user_not_allowed': 'This OS user is not allowed for you on the server.',
  'team.error.no_host_ca':
    'The space has not published a host certificate authority — servers cannot be verified. Tell an administrator.',
  'team.error.not_found': 'The Team Server did not find what was asked for.',
  'team.error.invalid': 'The Team Server rejected the request as invalid.',
  'team.error.conflict': 'The Team Server reported a conflict. Refresh and try again.',
  'team.error.credential_invalid':
    'The certificate or the device key is unusable. Renew the certificate (Settings → Account); if it does not help, sign out of the team and sign in again.',
  'team.error.auth_failed':
    'The server did not accept the team certificate: access for this OS user is not set up or was revoked. Tell an administrator.',
};
