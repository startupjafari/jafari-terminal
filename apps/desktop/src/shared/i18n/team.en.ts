// Team mode (Jafari Terminal Teams, phases 1–3). Spread into en.ts as one block.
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
  'team.signIn.code': 'Code for the browser',
  'team.signIn.codeHint':
    'We opened your browser. Sign in there and type this code — that confirms the sign-in was started in this app. The page itself does not show the code.',
  'team.signIn.copyCode': 'Copy code',
  'team.signIn.codeCopied': 'Code copied',
  'team.signIn.clipboardFailed': 'No access to the clipboard',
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
    'Team servers cannot be reached from it, and the saved certificate is not used. Contact an administrator of the space.',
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

  // ── phase 2: header of «Team» ──
  'team.tabs': 'Team sections',
  'team.tab.servers': 'Servers',
  'team.tab.access': 'Access on request',
  'team.tab.approvals': 'Awaiting decision',
  'team.grants.badge': 'Grants: {count} · until {time}',
  'team.grants.hint':
    'Access grants in force: {count}. The first one ends {time}; the certificate then renews itself without it.',

  // ── phase 2: «Manage team» ──
  'team.admin.open': 'Manage team',
  'team.admin.hint':
    'The space’s web admin opens in your browser, already signed in. The app has no admin screens.',
  'team.admin.opened': 'The admin console is open in your browser',
  'team.admin.signIn.handoff_disabled':
    'The space owner turned off signing in to the admin console from the app — the browser shows its sign-in page. Sign in there.',
  'team.admin.signIn.forbidden':
    'Your role has no admin console — the browser shows its sign-in page.',
  'team.admin.signIn.signed_out':
    'Your team session has ended — the browser shows the admin console’s sign-in page.',
  'team.admin.signIn.handoff_unsupported':
    'This Team Server cannot open the admin console signed in from the app — sign in in the browser.',
  'team.admin.signIn.other': 'The browser shows the admin console’s sign-in page. Sign in there.',
  'team.admin.browserFailed':
    'The browser could not be opened. Open the Team Server address in a browser yourself: {url}',
  'team.account.admin': 'Manage team',
  'team.account.adminHint':
    'Members, devices, policies and the audit log live in the web admin. It opens in your browser already signed in: the pass works once, for 30 seconds.',

  // ── phase 2: access on request ──
  'team.access.request.title': 'Request access',
  'team.access.request.description': 'For a while, once approved',
  'team.access.target': 'What you need',
  'team.access.targetPlaceholder': 'An environment or a server group',
  'team.access.target.env': 'Environment «{name}»',
  'team.access.target.group': 'Group «{name}»',
  'team.access.targetHint': 'The space’s policies that let you ask for access.',
  'team.access.duration': 'For how long',
  'team.access.durationHint': 'At most {max}, as the policy sets.',
  'team.access.reason': 'Why',
  'team.access.reasonPlaceholder': 'The ticket or incident and what needs doing',
  'team.access.reasonCount': '{count} of {max}',
  'team.access.submit': 'Send request',
  'team.access.sent': 'Request sent — waiting for a decision',
  'team.access.honest':
    'Once approved there is nothing to do: the certificate renews itself within about 30 seconds and the servers appear in the list. An approver may end the access early — certificates with it are then no longer issued, and within about 30 seconds the app swaps its own for one without it.',
  'team.access.error.target': 'Pick an environment or a group.',
  'team.access.error.durationMin': 'At least 5 minutes.',
  'team.access.error.durationMax': 'At most {max}.',
  'team.access.error.reasonEmpty': 'Say why you need the access.',
  'team.access.error.reasonLong': 'At most {max} characters.',
  'team.access.error.noPolicy':
    'No policy lets you ask for this any more. The list is refreshed — pick again.',
  'team.access.error.rejected':
    'The Team Server refused the request: the duration must be from 5 minutes to the policy’s limit.',
  'team.access.offer.empty.title': 'Nothing to ask for',
  'team.access.offer.empty.hint':
    'No policy lets you ask for access. If you need it, contact an administrator of the space.',
  'team.access.offer.error': 'Could not get what you can ask for',
  'team.access.unsupported.title': 'Access on request is not available',
  'team.access.unsupported.hint': 'Your company’s Team Server cannot do this yet.',
  'team.access.mine.title': 'My requests',
  'team.access.mine.empty.title': 'No requests',
  'team.access.mine.empty.hint': 'Your access requests and their decisions will show here.',
  'team.access.mine.error': 'Could not get your requests',
  'team.access.count': 'Requests: {count}',
  'team.access.cancel': 'Withdraw',
  'team.access.cancelled': 'Request withdrawn',
  'team.access.status.pending': 'Awaiting decision',
  'team.access.status.active': 'In force',
  'team.access.status.ended': 'Ended',
  'team.access.status.denied': 'Denied',
  'team.access.status.cancelled': 'Withdrawn',
  'team.access.status.expired': 'Expired undecided',
  'team.access.status.revoked': 'Ended early',
  'team.access.left': '{time} left',
  'team.access.leftLessMinute': 'under a minute',
  'team.access.until': 'until {time}',
  'team.access.endedAt': 'ended {time}',
  'team.access.pendingUntil': 'expires undecided {time}',
  'team.access.reasonLine': 'Reason: {reason}',
  'team.access.commentLine': 'Comment by {who}: {comment}',
  'team.access.revokedLine': 'Access was ended early ({who}).',
  'team.access.row': '{target}, {duration}: {status}',
  'team.dur.min': '{n} min',
  'team.dur.h': '{n} h',
  'team.dur.hmin': '{h} h {m} min',
  'team.dur.d': '{n} d',
  'team.dur.dh': '{d} d {h} h',

  // ── phase 2: approvals ──
  'team.inbox.title': 'Awaiting my decision',
  'team.inbox.description': 'Access requests you can decide',
  'team.inbox.empty.title': 'Nothing to decide',
  'team.inbox.empty.hint':
    'When someone asks for access under a policy that names you as an approver, the request shows here.',
  'team.inbox.error': 'Could not get the requests awaiting you',
  'team.inbox.count': 'Awaiting: {count}',
  'team.inbox.approve': 'Approve',
  'team.inbox.deny': 'Deny',
  'team.inbox.row': '{who}: {target} for {duration}',
  'team.inbox.asked': 'Asked {time}',
  'team.inbox.yours': 'This is your request — another approver decides it.',
  'team.inbox.dialog.approve': 'Approve the request of {who}?',
  'team.inbox.dialog.deny': 'Deny the request of {who}?',
  'team.inbox.dialog.who': 'Who',
  'team.inbox.dialog.policy': 'Policy',
  'team.inbox.dialog.approveNote':
    'Access starts at once and ends in {duration}. It can be ended early in the “Grants in force” list or in the web admin («Manage team»).',
  'team.inbox.comment': 'Comment',
  'team.inbox.commentHint.approve': 'Optional. The requester will see it.',
  'team.inbox.commentHint.deny': 'Tell the requester why — they will see the comment.',
  'team.inbox.commentLong': 'At most {max} characters.',
  'team.inbox.approved': 'Request approved: {who} gets the access within about 30 seconds',
  'team.inbox.denied': 'Request denied',
  'team.inbox.forbidden':
    'The Team Server did not let you decide this request: nobody decides their own request, and others’ are decided only by administrators and the approvers of its policy.',
  'team.inbox.conflict':
    'The request was already decided by another approver or withdrawn. The list is refreshed.',

  // ── phase 2: device binding ──
  'team.account.mismatch.hint':
    'The session was bound to another key of this device — for example, the key went missing from the system password store and was made again. Sign in again on this device.',
  'team.account.disabled.title': 'This device was disabled by an administrator',
  'team.account.disabled.hint':
    'Team servers cannot be reached from it, and the saved certificate is not used. If an administrator enables the device again, access returns after a sync.',
  'team.account.certificate.disabled': 'Not issued: the device was disabled by an administrator.',
  'team.indicator.awaiting': 'awaiting your decision: {count}',
  'team.indicator.grants': 'access grants: {count}, the first until {time}',
  'team.error.device_mismatch':
    'The session is bound to another key of this device. Sign in again on this device.',
  'team.error.access_unsupported': 'The Team Server does not support access on request.',
  'team.error.handoff_disabled':
    'The space owner turned off signing in to the admin console from the app.',
  'team.error.handoff_unsupported':
    'The Team Server does not support signing in to the admin console from the app.',

  // ── phase 3: servers behind the gateway ──
  'team.gateway.access.gateway': 'Through the gateway',
  'team.gateway.access.both': 'Direct or through the gateway',
  'team.gateway.recorded': 'Sessions are recorded',
  'team.gateway.recorded.only':
    'Sessions on this server go through the team gateway and are recorded.',
  'team.gateway.recorded.both':
    'Sessions through the gateway are recorded. A plain connection goes directly, unrecorded.',
  'team.gateway.connect': 'Through the gateway',
  'team.gateway.connectRecorded': 'Through the gateway (recorded)',
  'team.gateway.connectHint':
    'Connect through the team gateway. “Connect” reaches this server directly.',
  'team.gateway.onlyHint': 'This server is reached only through the team gateway.',
  'team.gateway.details': 'Connection',
  'team.gateway.details.direct': 'Direct.',
  'team.gateway.details.gateway': 'Only through the team gateway.',
  'team.gateway.details.both':
    'Direct or through the team gateway: “Connect” goes directly, “Through the gateway” uses the gateway.',
  'team.gateway.session.via': 'through the gateway “{gateway}”',
  'team.gateway.session.viaUnnamed': 'through the team gateway',
  'team.gateway.session.recorded': 'This session is recorded',
  'team.gateway.session.recordedShort': 'the session is recorded',
  'team.gateway.session.recordedWhat': 'the gateway keeps everything the terminal prints',
  'team.gateway.session.recordedHint':
    'The team gateway records the output of this session — everything that appears in the terminal, including secrets shown on screen. The space keeps the recording; its owner, administrators and auditors can view it. Whether keystrokes are recorded too is the space owner’s choice — the app is not told.',
  'team.gateway.session.noFiles': 'file transfer is off',
  'team.gateway.noFiles.title': 'No files through the gateway',
  'team.error.gateway_only':
    'This server can be reached only through the team gateway — not directly.',
  'team.error.gateway_unavailable':
    'The gateway cannot be used right now: the server has no gateway, the route has not arrived yet or no gateway is online. Refresh the server list; if that does not help, tell an administrator.',
  'team.error.sftp_not_allowed':
    'The space administrator does not allow file transfer through the gateway for this server. The terminal works as usual.',
  'team.error.gateway_ticket_unavailable':
    'A connection through the gateway needs a one-time ticket from the Team Server, and none could be had: the Team Server is unreachable or refused. Check the connection and connect again; if that does not help, tell an administrator.',
  'team.error.gateway_ticket_refused':
    'The gateway took the certificate, but the Team Server did not accept the connection ticket (expired, already used or issued for another connection). Connect again: the app takes a new ticket; if it happens again, tell an administrator.',
  'team.error.end_grant_unsupported':
    'Your company’s Team Server cannot end grants from the app yet. It can be done in the web admin («Manage team»).',

  // ── phase 3: grants in force (approvers) ──
  'team.granted.title': 'Grants in force',
  'team.granted.description': 'Other members’ grants you may end early',
  'team.granted.empty.title': 'No grants in force',
  'team.granted.empty.hint':
    'Once a request is approved, its grant appears here and stays while it is in force.',
  'team.granted.error': 'Could not get the grants in force',
  'team.granted.count': 'In force: {count}',
  'team.granted.row': '{who}: {target}, until {time}',
  'team.granted.end': 'End early',
  'team.granted.by': 'Approved by {who}',
  'team.granted.ended': 'The grant of {who} was ended early',
  'team.granted.forbidden':
    'The Team Server did not let you end this grant: your own cannot be ended this way, and someone else’s is ended only by administrators and the approvers of its policy.',
  'team.granted.conflict': 'The grant is no longer in force. The list has been refreshed.',
  'team.granted.unsupported.title': 'A grant cannot be ended from here',
  'team.granted.unsupported.hint':
    'Your company’s Team Server cannot do this yet. Access can be ended early in the web admin («Manage team»).',
  'team.granted.dialog.title': 'End the grant of {who} early?',
  'team.granted.dialog.until': 'In force until',
  'team.granted.dialog.note':
    'No new certificates with this access are issued from now on, and the member’s app replaces its certificate within about 30 seconds. A certificate already issued is not revoked: to cut access off at once, revoke the certificate or the device in the web admin.',
  'team.granted.commentHint': 'Optional. The member will see it.',

  // ── phase 3: “Prepare a server” ──
  'team.prepare.action': 'Prepare a server',
  'team.prepare.menu': 'Prepare the server for the team…',
  'team.prepare.hint':
    'A server without the agent starts accepting the team’s certificates. For the owner and administrators.',
  'team.prepare.title': 'Prepare a server',
  'team.prepare.stage': 'Step {n} of {total}: {name}',
  'team.prepare.stage.pick': 'server and session',
  'team.prepare.stage.plan': 'plan',
  'team.prepare.stage.confirm': 'root access and confirmation',
  'team.prepare.stage.run': 'run',
  'team.prepare.intro':
    'A server without the agent, which you already reach over SSH with your personal profile, starts accepting the team’s certificates. The app writes the trust settings to it, reloads sshd and checks the result with a test login using the team certificate. If the check fails, the previous files come back by themselves.',
  'team.prepare.needs': 'What it takes',
  'team.prepare.needs.openssh': 'OpenSSH 8.2 or newer on the server.',
  'team.prepare.needs.root': 'Root access: a root login or sudo.',
  'team.prepare.needs.noAgent':
    'No team agent on the server: a server with the agent is set up by the agent.',
  'team.prepare.needs.session':
    'An open tab on this server from a personal profile. A team server’s session cannot be used.',
  'team.prepare.server': 'Team server',
  'team.prepare.serverPlaceholder': 'Pick a server from the catalog',
  'team.prepare.serverHint':
    'The server’s entry in the space catalog: the host certificate is issued for its address.',
  'team.prepare.noServers':
    'Your catalog has no servers. Add the server in the web admin first and give yourself access to it.',
  'team.prepare.session': 'Personal session',
  'team.prepare.sessionPlaceholder': 'Pick an open SSH session',
  'team.prepare.sessionHint': 'The preparation commands run over it. It must be the same server.',
  'team.prepare.noSessions':
    'No connected SSH sessions of personal profiles. Connect to the server with your personal profile and open this window again.',
  'team.prepare.showPlan': 'Show the plan',
  'team.prepare.next': 'Next',
  'team.prepare.back': 'Back',
  'team.prepare.replan': 'Refresh the plan',
  'team.prepare.unknown': 'could not be read',
  'team.prepare.plan.server': 'Server',
  'team.prepare.plan.address': 'Catalog address',
  'team.prepare.plan.access': 'Connection',
  'team.prepare.plan.openssh': 'OpenSSH',
  'team.prepare.plan.hostKey': 'Host key (ed25519)',
  'team.prepare.plan.verify': 'Test login',
  'team.prepare.plan.verifyAs': 'with the team certificate as {user}',
  'team.prepare.plan.verifyNone': 'impossible: no OS user to check with',
  'team.prepare.plan.rollback': 'Rollback',
  'team.prepare.plan.rollbackIn':
    'by itself, after {secs} s, if the test login failed or the link was lost',
  'team.prepare.blockers': 'The server cannot be prepared',
  'team.prepare.warnings': 'Worth knowing',
  'team.prepare.issue.no_sshd': 'No sshd was found on the server.',
  'team.prepare.issue.openssh_unknown': 'The OpenSSH version could not be read.',
  'team.prepare.issue.openssh_too_old':
    'OpenSSH on the server is older than 8.2 — version 8.2 or newer is needed.',
  'team.prepare.issue.no_include':
    'sshd_config has no “Include /etc/ssh/sshd_config.d/*.conf” line. The app does not edit sshd_config — add the line yourself and refresh the plan.',
  'team.prepare.issue.no_dropin_dir': 'The server has no /etc/ssh/sshd_config.d directory.',
  'team.prepare.issue.no_host_key': 'The server has no ed25519 host key.',
  'team.prepare.issue.agent_present':
    'The team agent runs on the server — it sets the server up itself, no preparation is needed.',
  'team.prepare.issue.missing_tool': 'A program the preparation needs is missing on the server.',
  'team.prepare.issue.no_principals':
    'No policy of the space gives access to this server — there is nobody to let in. Set up a policy first.',
  'team.prepare.issue.no_access':
    'You yourself have no access to this server in the catalog — the test login is impossible. Give yourself access with a policy.',
  'team.prepare.issue.already_prepared':
    'The team’s files are already on the server: the preparation renews all of them. The previous ones are kept until the test login succeeds.',
  'team.prepare.issue.address_differs':
    'The session is connected to another address than the catalog holds. The host certificate and the test login use the catalog address: make sure it is the same server.',
  'team.prepare.issue.gateway_only':
    'The server is reached only through the gateway: the test login goes through it.',
  'team.prepare.files': 'Files to be written',
  'team.prepare.filesNone': 'No files.',
  'team.prepare.fileMode': 'mode {mode}',
  'team.prepare.commands': 'Steps, in order',
  'team.prepare.sudo.title': 'Root access',
  'team.prepare.sudo.hint':
    'The steps run as root. If you are not logged in as root, pick sudo. The sudo password goes only to the command’s input on the server; it is not stored and not logged.',
  'team.prepare.sudo.missing': 'Type the sudo password and press Enter.',
  'team.prepare.confirm.what':
    'Files ({count}) will be written to “{server}” and sshd reloaded. Your current SSH session is not dropped; passwords and authorized_keys are not touched.',
  'team.prepare.confirm.safety':
    'The current files are saved first. If the test login with the team certificate fails or the link is lost, the server brings them back by itself after {secs} s.',
  'team.prepare.confirm.check':
    'I have read the plan and want to change the SSH settings on “{server}”',
  'team.prepare.sessionLost':
    'The personal session is no longer connected. Reconnect and start over.',
  'team.prepare.apply': 'Apply',
  'team.prepare.steps': 'Progress',
  'team.prepare.step.check': 'Checking the server',
  'team.prepare.step.certificate': 'Host certificate from the Team Server',
  'team.prepare.step.apply': 'Writing the files and reloading sshd',
  'team.prepare.step.verify': 'Test login with the team certificate',
  'team.prepare.step.confirm': 'Confirming the change',
  'team.prepare.step.rollback': 'Bringing the previous files back',
  'team.prepare.stepState.pending': 'waiting',
  'team.prepare.stepState.running': 'in progress…',
  'team.prepare.stepState.done': 'done',
  'team.prepare.stepState.failed': 'failed',
  'team.prepare.stepState.byServer': 'the server will do it',
  'team.prepare.run.wait': 'Applying…',
  'team.prepare.run.note':
    'The preparation cannot be stopped from here. If something goes wrong, the previous files come back: at once or, if the link is lost, by themselves after {secs} s.',
  'team.prepare.leave.text':
    'The preparation is still running and cannot be stopped. If you hide the window it goes on, and the result arrives as a notification. If the test login fails or the link to the server is lost, the server brings the previous files back by itself within {secs} s.',
  'team.prepare.leave.hide': 'Hide the window',
  'team.prepare.leave.stay': 'Stay',
  'team.prepare.done.title': '“{server}” accepts the team’s certificates',
  'team.prepare.done.verified':
    'Verified by a test login with the team certificate as {user}; the server proved itself with the space’s host certificate.',
  'team.prepare.done.verifiedGateway':
    'Verified by a test login with the team certificate as {user} through the gateway “{gateway}”.',
  'team.prepare.done.hostCert':
    'Host certificate no. {serial} is valid until {time} — prepare the server again before then. Revocation list version: {krl}.',
  'team.prepare.fail.apply':
    'The server did not take the new settings: sshd rejected the configuration, the files were not written, or the settings are overridden in sshd_config.',
  'team.prepare.fail.verify': 'The test login with the team certificate failed.',
  'team.prepare.fail.confirm': 'The change could not be confirmed on the server.',
  'team.prepare.fail.output': 'The server said:',
  'team.prepare.state.rolledBack':
    'The change was undone: the previous files are back, the server works as before.',
  'team.prepare.state.rollbackPending':
    'The link to the server was lost. The server brings the previous files back by itself within {secs} s; do not start the preparation again before that.',
  'team.prepare.state.unchanged': 'Nothing was changed on the server.',
  'team.prepare.state.unknown':
    'The preparation was not confirmed. If the files were written, the server brings the previous ones back by itself within {secs} s. Refresh the plan before trying again.',
  'team.prepare.toast.done': '“{server}” is prepared: it accepts the team’s certificates',
  'team.prepare.toast.failed': 'Preparing “{server}” failed.',
  'team.prepare.finish': 'Done',
  'team.prepare.close': 'Close',
  'team.prepare.toSudo': 'Back to root access',
  'team.prepare.toPlan': 'Back to the plan',
  'team.error.prepare_not_confirmed': 'The preparation is not confirmed — tick the confirmation.',
  'team.error.prepare_needs_personal_session':
    'The preparation was started from a team server’s session. A personal profile’s session is needed: a session that depends on these files must not replace them.',
  'team.error.prepare_agent_present':
    'This server has the team agent — it prepares the server itself, no manual preparation is needed.',
  'team.error.prepare_unsupported':
    'The server is not in the space, or your company’s Team Server cannot prepare servers yet.',
  'team.error.prepare_probe_failed':
    'The server did not answer the checks: it does not seem to run a POSIX shell.',
  'team.error.prepare_blocked': 'The server cannot be prepared: the plan has blockers.',
  'team.error.prepare_bad_material':
    'The Team Server sent data the app will not write to a server (an OS user name, a label, a key or the revocation list failed the checks). Tell the Team Server’s administrator.',
  'team.error.prepare_needs_root': 'Root access is needed: pick sudo.',
  'team.error.prepare_busy':
    'Another preparation is still waiting for its test login on the server. Try again in a few minutes.',
  'team.error.prepare_no_snapshot': 'The server’s current files could not be saved.',
  'team.error.prepare_failed': 'The server did not take the files.',
  'team.error.prepare_rolled_back': 'The preparation failed and the change was undone.',
  'team.error.prepare_verify_failed':
    'The test login did not finish within 30 seconds, or the command after it failed.',
};
