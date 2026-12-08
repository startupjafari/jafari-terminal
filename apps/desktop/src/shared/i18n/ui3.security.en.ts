// UI refactor v3, Security agent. Spread into en.ts as one block.

import type { ui3SecurityRu } from './ui3.security.ru';

export const ui3SecurityEn: Record<keyof typeof ui3SecurityRu, string> = {
  // ── Users & groups (§31) ──
  'ui3.security.users.needRoot':
    'Changing accounts and groups needs root: log in as root or turn on sudo in the section bar.',
  'ui3.security.users.col.kind': 'Type',
  'ui3.security.users.kind.system': 'system',
  'ui3.security.users.kind.regular': 'regular',
  'ui3.security.users.kind.systemMany': 'System',
  'ui3.security.users.kind.regularMany': 'Regular',
  'ui3.security.users.kind.all': 'All',
  'ui3.security.users.kindFilter': 'Which accounts to show',
  'ui3.security.users.kindHint':
    'System accounts have a UID below {min} (UID_MIN in /etc/login.defs)',
  'ui3.security.users.pickTitle': 'Select a user',
  'ui3.security.users.pickHint': 'Their details, groups and SSH keys appear here.',
  'ui3.security.users.adminTitle': 'Administrative groups',
  'ui3.security.users.inGroup': 'Member of group {group}',
  'ui3.security.users.uidZero': 'UID 0 is the superuser account',
  'ui3.security.users.adminNote':
    'This is a membership fact, not a verdict on rights: what is actually allowed is set by /etc/sudoers and /etc/sudoers.d.',
  'ui3.security.users.deleteNote':
    'The account {name} will be deleted on the server. The user’s files outside the home directory stay.',
  'ui3.security.users.removeHomeWarn':
    'The home directory and mail spool will be deleted permanently.',
  'ui3.security.groups.admin': 'Administrative group',
  'ui3.security.groups.kind.regular': 'Regular',
  'ui3.security.groups.kind.system': 'System',
  'ui3.security.groups.pickTitle': 'Select a group',
  'ui3.security.groups.pickHint': 'Its members appear here.',
  'ui3.security.groups.adminNote':
    'Members of {group} are usually allowed sudo, but actual rights are set by /etc/sudoers.',
  'ui3.security.sessions.active': 'logged in',
  'ui3.security.sessions.ended': 'ended',
  'ui3.security.perms.recursiveWarn':
    'Recursive: the change affects {path} and everything inside it. It cannot be undone.',
  'ui3.security.perms.setidWarn':
    'setuid/setgid: the program will run with the rights of the file’s owner or group.',
  'ui3.security.perms.worldWritableWarn':
    'Write for Others: any user of the server will be able to change the file.',
  // ── Scheduler (§32) ──
  'ui3.security.sched.col.when': 'When',
  'ui3.security.sched.col.raw': 'Expression',
  'ui3.security.sched.col.result': 'Result',
  'ui3.security.sched.result.success': 'success',
  'ui3.security.sched.result.never': 'Has not run yet',
  'ui3.security.sched.last.cron': 'cron does not record run times or results',
  'ui3.security.sched.next.disabled': 'The job is disabled — it will not run',
  'ui3.security.sched.next.atBoot': 'Runs when the server boots (@reboot)',
  'ui3.security.sched.next.atBootShort': 'at boot',
  'ui3.security.sched.next.noCron': 'No cron daemon found — the run time cannot be known',
  'ui3.security.sched.next.inactive': 'The timer is not active — systemd schedules no run',
  'ui3.security.sched.next.unknown': 'The next run cannot be determined reliably',
  'ui3.security.timer.minutely': 'every minute',
  'ui3.security.timer.hourly': 'every hour',
  'ui3.security.timer.daily': 'every day at 00:00',
  'ui3.security.timer.weekly': 'every Monday at 00:00',
  'ui3.security.timer.monthly': 'on the 1st of every month at 00:00',
  'ui3.security.timer.quarterly': 'once a quarter',
  'ui3.security.timer.semiannually': 'twice a year',
  'ui3.security.timer.yearly': 'on January 1 at 00:00',
  'ui3.security.timer.onBoot': '{d} after boot',
  'ui3.security.timer.onStartup': '{d} after systemd starts',
  'ui3.security.timer.onActive': '{d} after the timer is started',
  'ui3.security.timer.onUnitActive': 'every {d} after the last run',
  'ui3.security.timer.onUnitInactive': '{d} after the last run finished',
  // ── Firewall (§30) ──
  'ui3.security.fw.on': 'on',
  'ui3.security.fw.rulesBar': 'Rules',
  'ui3.security.fw.filter': 'Filter rules',
  'ui3.security.fw.effectFilter': 'Which rules to show',
  'ui3.security.fw.effect.all': 'All',
  'ui3.security.fw.effect.allow': 'Allowing',
  'ui3.security.fw.effect.block': 'Blocking',
  'ui3.security.fw.col.description': 'What it does',
  'ui3.security.fw.details': 'Rule',
  'ui3.security.fw.pickTitle': 'Select a rule',
  'ui3.security.fw.pickHint': 'Its description, fields and raw text appear here.',
  'ui3.security.fw.family': 'Family',
  'ui3.security.fw.familyBoth': 'IPv4 and IPv6',
  'ui3.security.fw.actionDetail': 'Action details',
  'ui3.security.fw.notEditable':
    'The editor cannot express this rule — it can only be deleted here or changed in the terminal.',
  'ui3.security.fw.verb.allow': 'Allow',
  'ui3.security.fw.verb.deny': 'Drop',
  'ui3.security.fw.verb.reject': 'Reject',
  'ui3.security.fw.verb.limit': 'Rate-limit:',
  'ui3.security.fw.verb.log': 'Log:',
  'ui3.security.fw.verb.jump': 'Pass to {detail}:',
  'ui3.security.fw.verb.nat': 'Translate (NAT):',
  'ui3.security.fw.verb.other': 'Action {detail}:',
  'ui3.security.fw.noun.in': 'incoming',
  'ui3.security.fw.noun.out': 'outgoing',
  'ui3.security.fw.noun.forward': 'forwarded',
  'ui3.security.fw.noun.other': 'packets',
  'ui3.security.fw.toPort': 'to port {ports}',
  'ui3.security.fw.toPorts': 'to ports {ports}',
  'ui3.security.fw.from': 'from {source}',
  'ui3.security.fw.fromAnywhere': 'from anywhere',
  'ui3.security.fw.toAddr': 'to {destination}',
  'ui3.security.fw.via': 'via {iface}',
  'ui3.security.fw.establishedOnly': '(established connections only)',
  'ui3.security.fw.ssh.allows': 'The rule lets your current SSH connection in.',
  'ui3.security.fw.ssh.limits': 'The rule rate-limits connections to your SSH port.',
  'ui3.security.fw.ssh.blocks': 'The rule closes your SSH port for your address.',
  'ui3.security.fw.ssh.maybe': 'The address match cannot be checked exactly here.',
  'ui3.security.fw.sshRisk': 'Risk to SSH access',
  'ui3.security.fw.preview': 'Rule',
  'ui3.security.fw.checkFailed': 'Could not check the change',
  'ui3.security.fw.rollbackNote':
    'After applying you have {n} s to confirm the change; without confirmation the server restores the previous rules itself.',
  'ui3.security.fw.warn.title': 'You may lose SSH access to the server',
  'ui3.security.fw.warn.blocks':
    'This rule closes port {port} for {client} — the address you are connected from. The server checks the change and refuses it if a new connection would fail.',
  'ui3.security.fw.warn.deletesAllow':
    'You are deleting the rule that lets your SSH connection in (from {client} to port {port}). Without it, access may close.',
  'ui3.security.fw.warn.enableNoSsh':
    'Incoming traffic is denied by default and there is no rule for SSH port {port}: enabling ufw may cut the connection from {client}.',
  // ── Certificates (§29) ──
  'ui3.security.certs.period': 'Validity period',
  'ui3.security.certs.elapsed': '{pct} % of the period elapsed · {left}',
  'ui3.security.certs.daysAgo': '{n} d ago',
  'ui3.security.certs.copySha256': 'Copy SHA-256 fingerprint',
  'ui3.security.certs.copied': 'Copied',
  'ui3.security.certs.copyFailed': 'Could not copy',
  'ui3.security.certs.verification': 'Verification',
  'ui3.security.certs.notVerified': 'not checked — run «Verify chain»',
  'ui3.security.certs.chainOk': 'chain of trust verified',
  'ui3.security.certs.chainFailed':
    'the chain failed verification — the cause is another certificate',
  'ui3.security.certs.decodeErrors': 'Blocks not decoded: {n}',
  'ui3.security.certs.decodeErrorsHint':
    'Part of the file is not a certificate or is damaged. The other certificates are shown.',
  'ui3.security.certs.opFailed': 'The operation failed',
  'ui3.security.certs.storeFailed': 'The store did not open',
  'ui3.security.certs.envFailed': 'Could not detect the environment',
  'ui3.security.certs.systemStore':
    'This is a system trust store: a change affects every program on the server.',
  'ui3.security.certs.v.noIssuer':
    'The issuer certificate is missing: the server does not know who issued this certificate.',
  'ui3.security.certs.v.notYetValid':
    'The certificate is not valid yet (or the server clock is ahead).',
  'ui3.security.certs.v.expired': 'The certificate has expired.',
  'ui3.security.certs.v.selfSigned':
    'The certificate is self-signed: nobody vouched for it, so it cannot be trusted automatically.',
  'ui3.security.certs.v.selfSignedChain':
    'The chain ends in a root certificate that is not trusted on the server.',
  'ui3.security.certs.v.noLocalIssuer':
    'An intermediate or root certificate is missing: the chain cannot be traced to a trusted authority. Often the server does not send its intermediate certificate.',
  'ui3.security.certs.v.leafOnly':
    'Only the end certificate was given, without a chain — there is nothing to check its signature against.',
  'ui3.security.certs.v.revoked': 'The certificate was revoked by its issuer.',
  'ui3.security.certs.v.invalidCa':
    'A certificate in the chain is not allowed to issue certificates.',
  'ui3.security.certs.v.purpose': 'The certificate is not meant for this use.',
  'ui3.security.certs.v.hostname':
    'The name in the certificate does not match the address connected to.',
  'ui3.security.certs.v.other': 'The trust check failed. See the details below.',
  'ui3.security.tls.failed': 'The TLS check did not run',
  'ui3.security.tls.failedHint':
    'The server could not run the check. The error text is in the details.',
  'ui3.security.tls.untrustedTitle': 'The certificate failed the server’s trust check',
  'ui3.security.tls.trustedByServer': 'trust confirmed by the server’s store',
  'ui3.security.tls.why.dns':
    'The server could not resolve {target} to an IP address: check the name and the server’s DNS settings.',
  'ui3.security.tls.why.refused':
    'The host answered, but nothing accepts connections on this port: the service is not running or the port is different.',
  'ui3.security.tls.why.unreachable':
    'The host could not be reached: no route, a firewall blocks it, or the wait timed out.',
  'ui3.security.tls.why.handshake':
    'The connection opened, but TLS did not agree: the port is not TLS, there are no common protocols and ciphers, or another SNI is needed.',
  'ui3.security.tls.why.noTool':
    'The server has no OpenSSL — there is nothing to run the TLS check with.',
  'ui3.security.tls.why.hostname':
    'The certificate is issued for other names, not {host}. Clients will refuse to connect unless verification is turned off — which should not be done.',
};
