// ── st4a: net/http ──
import { netEn } from './net';
// ── end st4a ──
import type { MessageKey } from './ru';
// ── st3a: Docker + Log Viewer ──
import { st3aEn } from './st3a';
// ── end st3a ──
// ── st3b: services, processes, storage, archives ──
import { systemEn } from './system.en';
// ── end st3b ──
// ── st5: sysadmin strings (ADR-0027) ──
import { sysadminEn } from './sysadmin';
// ── end st5 ──
// ── st6a: kubernetes ──
import { k8sEn } from './k8s';
// ── end st6a ──

/** English strings: the same keys as `ru.ts` (the compiler checks it). */
export const en: Record<MessageKey, string> = {
  // ── st4a: net/http ──
  ...netEn,
  // ── end st4a ──
// ── st4b: certificates, firewall, tunnels ──
import { certsEn } from './en.certs';
import { firewallEn } from './en.firewall';
import { sudoEn } from './en.sudo';
import { tunnelsEn } from './en.tunnels';
// ── end st4b ──

/** English strings: the same keys as `ru.ts` (the compiler checks it). */
export const en: Record<MessageKey, string> = {
  // ── st4b ──
  ...sudoEn,
  ...certsEn,
  ...firewallEn,
  ...tunnelsEn,
  // ── end st4b ──
  'section.terminal': 'Terminal',
  'section.overview': 'Overview',
  'section.more': 'More',
  'section.customize': 'Customize sections…',
  'section.unavailable': 'Unavailable',
  'section.list': 'Server sections',

  'mode.label': 'Mode',
  'mode.classic': 'Classic terminal',
  'mode.visual': 'Visual workspace',
  'mode.classicHint': 'The terminal only, no section bar',
  'mode.visualHint': 'The terminal and the server’s graphical tools',

  'customize.title': 'Server sections',
  'customize.description':
    'Order and visibility of the server bar’s sections. Hidden sections stay in the “More” menu.',
  'customize.up': 'Up',
  'customize.down': 'Down',
  'customize.visible': 'Show on the bar',
  'customize.reset': 'Reset',
  'customize.done': 'Done',
  'customize.terminalFixed': 'The terminal is always on the bar',

  'env.none': 'No environment',
  'env.production': 'Production',
  'env.staging': 'Staging',
  'env.development': 'Development',
  'env.test': 'Test',
  'env.short.production': 'PROD',
  'env.short.staging': 'STAGE',
  'env.short.development': 'DEV',
  'env.short.test': 'TEST',
  'env.field': 'Environment',
  'env.fieldHint': 'Shown on the tab. Actions on Production always ask for confirmation.',

  'caps.detecting': 'Detecting what the server can do…',
  'caps.failed': 'Could not detect the server’s capabilities',
  'caps.retry': 'Retry',
  'caps.refresh': 'Refresh',
  'caps.detectedAt': 'Checked {time} · {ms} ms',
  'caps.notConnected': 'The server is not connected',
  'caps.notConnectedHint': 'Server tools run over this tab’s SSH connection.',

  'reason.notPosix':
    'The server’s shell is not POSIX (e.g. Windows OpenSSH): server tools are unavailable',
  'reason.detecting': 'Still detecting the server’s capabilities',
  'reason.failed': 'The server’s capabilities are unknown',

  'overview.system': 'System',
  'overview.access': 'Access',
  'overview.services': 'Management',
  'overview.tools': 'Tools on the server',
  'overview.hostname': 'Host name',
  'overview.os': 'OS',
  'overview.kernel': 'Kernel',
  'overview.arch': 'Architecture',
  'overview.cpus': 'CPUs',
  'overview.user': 'User',
  'overview.groups': 'Groups',
  'overview.sudo': 'sudo',
  'overview.shell': 'Shell',
  'overview.init': 'Init system',
  'overview.packages': 'Package manager',
  'overview.sftp': 'SFTP',
  'overview.docker': 'Docker',
  'overview.kubectl': 'Kubernetes (kubectl)',
  'overview.git': 'Git',
  'overview.openssl': 'OpenSSL',
  'overview.yes': 'available',
  'overview.no': 'no',
  'overview.unknown': 'unknown',
  'overview.operations': 'Operations on the server',
  'overview.noOperations': 'Nothing has run yet',

  'sudo.root': 'already root',
  'sudo.passwordless': 'passwordless',
  'sudo.password': 'with a password',
  'sudo.unavailable': 'not installed',

  'docker.daemon': 'daemon {version}',
  'docker.permission': 'no access to the socket (user not in the docker group)',
  'docker.daemon_down': 'daemon not running',
  'docker.unknown': 'daemon did not answer',
  'docker.absent': 'not installed',

  'init.systemd': 'systemd',
  'init.openrc': 'OpenRC',
  'init.sysvinit': 'SysV init',
  'init.runit': 'runit',
  'init.s6': 's6',
  'init.launchd': 'launchd',
  'init.unknown': 'unknown (a container or a custom one)',

  'ops.title': 'Operations',
  'ops.cancel': 'Stop',
  'ops.cancelled': 'Stopped',
  'ops.queued': 'Queued',
  'ops.running': 'Running',
  'ops.succeeded': 'Done',
  'ops.failed': 'Failed',
  'ops.activeCount': 'Operations: {count}',
  'ops.activeTitle': 'Background operations on servers — open',
  'ops.tabBusy': 'Background operations running',

  'confirm.title': 'Confirm the action',
  'confirm.titleProduction': 'Action on Production',
  'confirm.targets': 'Servers',
  'confirm.command': 'Will run',
  'confirm.sudo': 'as root (sudo)',
  'confirm.productionWarning':
    'This is a production server. Make sure the action is agreed and will not interrupt users.',
  'confirm.destructive': 'This cannot be undone.',
  'confirm.run': 'Run',
  'confirm.cancel': 'Cancel',
  'confirm.typeName': 'Type the server name “{name}” to continue',

  'sidebar.collapse': 'Collapse the sidebar',
  'sidebar.expand': 'Show the sidebar',

  'section.files': 'Files',
  'section.editor': 'Editor',
  'mode.hybrid': 'Hybrid workspace',
  'mode.hybridHint': 'The terminal with a server section beside it',
  'hybrid.side': 'Section beside the terminal',
  'hybrid.resize': 'Side column width',
  'files.opening': 'Opening SFTP…',
  'files.openFailed': 'Could not open SFTP',
  'files.lost': 'The SFTP connection was lost.',
  'files.reopen': 'Reopen',
  'files.compare': 'Compare and sync folders',
  'files.downloadTo': 'Downloads to',
  'files.chooseDownload': 'Choose the download folder',
  'editor.files': 'Open files',
  'editor.unsaved': 'Unsaved changes',
  'editor.close': 'Close',
  'editor.empty': 'No open files',
  'editor.emptyHint':
    'Open a file from Files (F4 or double click) or by its full path on the server.',
  'editor.toFiles': 'Go to files',
  'editor.openPath': 'File path on the server',
  'editor.open': 'Open',
  'live.title': 'Load',
  'live.failed': 'Could not refresh',
  'live.interval': 'Refresh every',
  'live.cpu': 'CPU',
  'live.ram': 'Memory',
  'live.swap': 'Swap',
  'live.noSwap': 'none',
  'live.memory': 'Memory and swap',
  'live.load': 'Load 1 min',
  'live.ofCpus': 'of {n} CPUs',
  'live.diskIo': 'Disks: read and write',
  'live.network': 'Network',
  'live.read': '↓ read',
  'live.write': '↑ write',
  'live.rx': '↓ in',
  'live.tx': '↑ out',
  'live.processes': 'Processes',
  'live.running': '{n} running',
  'live.uptime': 'Up',
  'live.showChart': 'Show the chart',
  'live.cores': 'Cores: {n}',
  'live.core': 'Core',
  'live.disks': 'File systems',
  'live.loading': 'Loading…',
  'live.noMounts': 'No file systems found',
  'live.topProcesses': 'Busiest processes',
  'live.noProcesses': 'No process list (no ps)',
  'live.user': 'User',
  'live.elapsed': 'Time',
  'live.command': 'Command',
  'live.inventory': 'Users, services, containers',
  'live.users': 'Logged in',
  'live.noUsers': 'No active logins (or no who)',
  'live.services': 'systemd services',
  'live.noSystemd': 'systemd is not in use',
  'live.servicesCount': '{running} running of {total}',
  'live.failedServices': 'Failed: {n}',
  'live.containers': 'Docker containers',
  'live.noDocker': 'Docker is not available',
  'live.containersCount': '{running} running of {total}',
  'live.diskTile': 'Disks',
  'files.bookmarks': 'Bookmarks',
  'files.noBookmarks': 'No bookmarks yet',
  'files.bookmark': 'Bookmark this folder',
  'files.unbookmark': 'Remove this bookmark',
  // ── st3a: Docker + Log Viewer ──
  ...st3aEn,
  // ── end st3a ──
  // ── st3b: services, processes, storage, archives ──
  ...systemEn,
  // ── end st3b ──
  // ── st5: sysadmin strings ──
  ...sysadminEn,
  // ── end st5 ──
  // ── st6a: kubernetes ──
  ...k8sEn,
  // ── end st6a ──
};
