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
};
