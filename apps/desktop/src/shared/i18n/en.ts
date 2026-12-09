// ── teams ──
import { teamEn } from './team.en';
// ── end teams ──
// ── ui4-ds ──
import { ui4DsEn } from './ui4.ds.en';
// ── end ui4-ds ──
// ── ui4-overview ──
import { ui4OverviewEn } from './ui4.overview.en';
// ── end ui4-overview ──
// ── ui4-files ──
import { ui4FilesEn } from './ui4.files.en';
// ── end ui4-files ──
// ── ui4-docker ──
import { ui4DockerEn } from './ui4.docker.en';
// ── end ui4-docker ──
// ── ui4-logs ──
import { ui4LogsEn } from './ui4.logs.en';
// ── end ui4-logs ──
// ── ui4-net ──
import { ui4NetEn } from './ui4.net.en';
// ── end ui4-net ──
// ── ui4-admin ──
import { ui4AdminEn } from './ui4.admin.en';
// ── end ui4-admin ──
// ── ui4-states ──
import { ui4StatesEn } from './ui4.states.en';
// ── end ui4-states ──
// ── ui3-ds ──
import { ui3DsEn } from './ui3.ds.en';
// ── end ui3-ds ──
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
// ── s7d: performance, workspace modes ──
import { perfEn } from './perf';
// ── end s7d ──
// ── s7b: smart visualization ──
import { smartvizEn } from './smartviz';
// ── end s7b ──
// ── s7a: links ──
import { linksEn } from './links';
// ── end s7a ──

// ── s7c: automation ──
import { automationEn } from './automation.en';
// ── end s7c ──
// ── st4b: certificates, firewall, tunnels ──
import { certsEn } from './en.certs';
import { firewallEn } from './en.firewall';
import { sudoEn } from './en.sudo';
import { tunnelsEn } from './en.tunnels';
// ── end st4b ──
// ── ui3-layout ──
import { ui3LayoutEn } from './ui3.layout.en';
// ── end ui3-layout ──
// ── ui3-monitoring ──
import { ui3MonitoringEn } from './ui3.monitoring.en';
// ── end ui3-monitoring ──
// ── ui3-terminal ──
import { ui3TerminalEn } from './ui3.terminal.en';
// ── end ui3-terminal ──
// ── ui3-docker ──
import { ui3DockerEn } from './ui3.docker.en';
// ── end ui3-docker ──
// ── ui3-system ──
import { ui3SystemEn } from './ui3.system.en';
// ── end ui3-system ──
// ── ui3-net ──
import { ui3NetEn } from './ui3.net.en';
// ── end ui3-net ──
// ── ui3-security ──
import { ui3SecurityEn } from './ui3.security.en';
// ── end ui3-security ──
// ── ui3-modules ──
import { ui3ModulesEn } from './ui3.modules.en';
// ── end ui3-modules ──

/** English strings: the same keys as `ru.ts` (the compiler checks it). */
// ── ui3-settings ──
import { ui3SettingsEn } from './ui3.settings.en';
// ── end ui3-settings ──

export const en: Record<MessageKey, string> = {
  // ── st4a: net/http ──
  ...netEn,
  // ── end st4a ──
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
  // ── s7d: performance, workspace modes ──
  ...perfEn,
  // ── end s7d ──
  // ── s7b: smart visualization ──
  ...smartvizEn,
  // ── end s7b ──
  // ── s7c: automation ──
  ...automationEn,
  // ── end s7c ──
  // ── st6b: git/db ──
  'section.git': 'Git',
  'section.db': 'Databases',
  'reason.noGit': 'git is not installed on the server',
  'reason.noDbClient':
    'No database clients on the server (psql, mysql, mariadb, sqlite3, redis-cli, mongosh)',
  'git.repository': 'Repository',
  'git.chooseRepo': 'Choose a repository',
  'git.added': 'added by hand',
  'git.missing': 'not found',
  'git.search': 'Search for repositories again',
  'git.forget': 'Remove from the list',
  'git.addPlaceholder': '/srv/app — repository path',
  'git.addPath': 'Repository path',
  'git.add': 'Add',
  'git.addAbsolute': 'Give an absolute path on the server (starting with /)',
  'git.searchTruncated':
    'The search stopped at its time or count limit: not every repository is listed. Add the one you need by path.',
  'git.searching': 'Looking for Git repositories…',
  'git.noRepos': 'No Git repositories found',
  'git.noReposHint':
    'The search covers the home folder, /srv, /var/www, /opt, /home and /var/lib/git (5 levels deep). Add a path by hand if the repository is elsewhere.',
  'git.openFailed': 'Could not open the repository',
  'git.loading': 'Loading…',
  'git.detached': 'Detached HEAD {oid}',
  'git.noUpstream': 'The branch has no upstream',
  'git.tabs': 'Repository views',
  'git.tab.changes': 'Changes',
  'git.tab.history': 'History',
  'git.tab.branches': 'Branches',
  'git.tab.stash': 'Stash',
  'git.tab.remotes': 'Remotes',
  'git.tab.ci': 'CI/CD',
  'git.stage': 'Stage',
  'git.unstage': 'Unstage',
  'git.discard': 'Discard changes',
  'git.clean': 'Delete new files',
  'git.selectAll': 'Select all',
  'git.changesTruncated': 'Too many changes: the first {n} are shown',
  'git.clean.none': 'No changes: the working tree is clean',
  'git.message': 'Commit message',
  'git.messagePlaceholder': 'Commit message (the first line is the title)',
  'git.amend': 'Amend the last commit',
  'git.stagedCount': 'Staged: {n}',
  'git.commit': 'Commit',
  'git.showStaged': 'Show the staged version',
  'git.col.status': 'Status',
  'git.col.path': 'File',
  'git.col.subject': 'Message',
  'git.col.author': 'Author',
  'git.col.date': 'Date',
  'git.col.commit': 'Commit',
  'git.col.branch': 'Branch',
  'git.col.upstream': 'Upstream',
  'git.col.remote': 'Name',
  'git.allBranches': 'All branches',
  'git.commitsShown': 'Commits: {n}',
  'git.noCommits': 'No commits yet',
  'git.loadMore': 'Load more',
  'git.current': 'Current',
  'git.remote': 'remote',
  'git.gone': 'gone on the remote',
  'git.checkout': 'Check out',
  'git.deleteBranch': 'Delete branch',
  'git.newBranch': 'New branch name',
  'git.switchToIt': 'Switch to it',
  'git.create': 'Create',
  'git.noBranches': 'No branches',
  'git.stashMessage': 'Stash message (optional)',
  'git.stashUntracked': 'Include new files',
  'git.stashPush': 'Stash changes',
  'git.noStash': 'The stash is empty',
  'git.stashApply': 'Apply',
  'git.stashPop': 'Pop',
  'git.stashDrop': 'Drop stash',
  'git.noRemotes': 'No remotes',
  'git.remotesHint':
    'Credentials in URLs are hidden. Pull is fast-forward only: no merge happens behind your back.',
  'git.ciFiles': 'CI/CD definitions in the repository',
  'git.noCiFiles': 'No CI/CD files found',
  'git.openInEditor': 'Open in the editor',
  'git.diff': 'Changes',
  'git.diffEmpty': 'No differences',
  'git.diffTruncated': 'The diff is too large: only part of it is shown',
  'git.binary': 'Binary file',
  'git.showAllLines': 'Show all lines ({n})',
  'git.pushed': 'Pushed',
  'git.fetched': 'Fetched',
  'git.pulled': 'Pulled',
  'git.committed': 'Committed',
  'git.staged': 'Staged',
  'git.unstaged': 'Unstaged',
  'git.discarded': 'Changes discarded',
  'git.cleaned': 'New files deleted',
  'git.checkedOut': 'Switched branch',
  'git.branchCreated': 'Branch created',
  'git.branchDeleted': 'Branch deleted',
  'git.stashed': 'Changes stashed',
  'git.stashApplied': 'Stash applied',
  'git.stashDropped': 'Stash dropped',
  'git.err.notInstalled': 'git is not installed on the server.',
  'git.err.dubiousOwnership':
    'Git refuses a repository owned by another user (safe.directory). Open it as its owner.',
  'git.err.notRepository': 'This is not a Git repository.',
  'git.err.noSuchPath': 'The folder does not exist.',
  'git.err.permissionDenied': 'Permission denied.',
  'git.err.failedExit': 'git failed (exit code {code})',
  'git.state.clean': 'Clean',
  'git.state.merge': 'Merge in progress',
  'git.state.rebase': 'Rebase in progress',
  'git.state.cherryPick': 'Cherry-pick in progress',
  'git.state.revert': 'Revert in progress',
  'git.state.bisect': 'Bisect in progress',
  'git.kind.modified': 'Modified',
  'git.kind.added': 'Added',
  'git.kind.deleted': 'Deleted',
  'git.kind.renamed': 'Renamed',
  'git.kind.copied': 'Copied',
  'git.kind.typeChanged': 'Type changed',
  'git.kind.untracked': 'New (untracked)',
  'git.kind.ignored': 'Ignored',
  'git.kind.conflicted': 'Conflict',
  'git.ci.gitlabCi': 'GitLab CI',
  'git.ci.githubActions': 'GitHub Actions',
  'git.ci.jenkins': 'Jenkins',
  'git.ci.drone': 'Drone',
  'git.ci.circleCi': 'CircleCI',
  'git.ci.bitbucket': 'Bitbucket Pipelines',
  'git.ci.azurePipelines': 'Azure Pipelines',
  'git.ci.travis': 'Travis CI',
  'git.ci.woodpecker': 'Woodpecker',
  'ci.setup': 'Connect CI/CD',
  'ci.setupHint':
    "Pipelines, jobs and logs come from the provider's official API. The request is made by curl on the server, so a CI on the internal network works too. The token is kept in the secret store and given to curl on stdin.",
  'ci.provider': 'Provider',
  'ci.baseUrl': 'API address',
  'ci.project': 'Project',
  'ci.token': 'Access token',
  'ci.baseUrlHint.github': 'https://api.github.com or a GitHub Enterprise address (…/api/v3)',
  'ci.baseUrlHint.gitlab': 'The GitLab address, e.g. https://gitlab.example.com',
  'ci.baseUrlHint.jenkins': 'The Jenkins address, e.g. https://ci.example.com',
  'ci.projectHint.github': 'owner/repository',
  'ci.projectHint.gitlab': 'Project path: group/subgroup/project',
  'ci.projectHint.jenkins': 'Job path: folder/job',
  'ci.tokenHint.github':
    'A fine-grained or classic token with Actions: read. Without one only public repositories work and logs are unavailable.',
  'ci.tokenHint.gitlab': 'A personal or project access token with read_api',
  'ci.tokenHint.jenkins': 'user:API token',
  'ci.tokenKeep': 'Leave empty to keep the stored token',
  'ci.save': 'Save',
  'ci.saved': 'CI/CD settings saved',
  'ci.edit': 'Edit CI/CD settings',
  'ci.remove': 'Disconnect CI/CD',
  'ci.noToken': 'no token',
  'ci.pipelines': 'Pipelines',
  'ci.noPipelines': 'No pipelines',
  'ci.jobs': 'Jobs',
  'ci.noJobs': 'No jobs or stages',
  'ci.log': 'Log',
  'ci.consoleLog': 'Build log',
  'ci.logTruncated': 'The end of the log is shown (the last 2 MB)',
  'ci.col.status': 'Status',
  'ci.col.name': 'Name',
  'ci.col.ref': 'Branch',
  'ci.col.started': 'Started',
  'ci.col.duration': 'Duration',
  'ci.err.noCurl': 'curl is not installed on the server: CI API requests go through it.',
  'ci.err.unauthorized': 'Access denied: check the token and its scopes.',
  'ci.err.notFound':
    'Not found: check the address and the project path (or the token has no access).',
  'ci.err.unreachable': 'The CI server cannot be reached from the server.',
  'ci.err.http': 'The CI server returned an error.',
  'ci.err.badAnswer': 'The CI server gave an unexpected answer.',
  'ci.status.success': 'Passed',
  'ci.status.failed': 'Failed',
  'ci.status.running': 'Running',
  'ci.status.pending': 'Pending',
  'ci.status.canceled': 'Canceled',
  'ci.status.skipped': 'Skipped',
  'ci.status.manual': 'Manual',
  'ci.status.unknown': 'Unknown',
  'db.connections': 'Connections',
  'db.newConnection': 'New connection',
  'db.editConnection': 'Edit connection',
  'db.connectionHint':
    'The database client runs on the server over SSH: the address and port are as the server sees them (usually 127.0.0.1).',
  'db.engine': 'Database',
  'db.name': 'Name',
  'db.host': 'Host',
  'db.hostHint': 'Address, name or socket path',
  'db.port': 'Port',
  'db.portBad': '1–65535',
  'db.user': 'User',
  'db.password': 'Password',
  'db.passwordHint':
    'Kept in the secret store (Keychain / Credential Manager / Secret Service or the app vault)',
  'db.passwordKeep': 'A password is stored. Leave empty to keep it',
  'db.forgetPassword': 'Forget the stored password',
  'db.readOnly': 'Read-only',
  'db.readOnlyHint':
    'Statements that change data are refused. On by default for new connections on Production.',
  'db.writableHint':
    'Statements that change data are allowed: each needs confirmation and goes to the action journal.',
  'db.save': 'Save',
  'db.saved': 'Connection saved',
  'db.delete': 'Delete',
  'db.deleteTitle': 'Delete the connection «{name}»?',
  'db.deleteMessage': 'Its stored password and query history are deleted too.',
  'db.clientMissing': 'The {tool} client was not found on the server',
  'db.database.postgres': 'Database',
  'db.database.mysql': 'Database',
  'db.database.mariadb': 'Database',
  'db.database.sqlite': 'Database file path on the server',
  'db.database.redis': 'Database number (0–15)',
  'db.database.mongo': 'Database (test by default)',
  'db.noConnections': 'No connections yet',
  'db.noConnectionsHint':
    'Add a database of this server: PostgreSQL, MySQL, MariaDB, Redis, MongoDB or SQLite.',
  'db.ro': 'read-only',
  'db.rw': 'writes allowed',
  'db.test': 'Test the connection',
  'db.tabs': 'Database views',
  'db.tab.structure': 'Structure',
  'db.tab.query': 'SQL',
  'db.tab.commands': 'Commands',
  'db.tab.keys': 'Keys',
  'db.tab.collections': 'Collections',
  'db.tab.activity': 'Activity',
  'db.tab.clients': 'Clients',
  'db.tab.diagnostics': 'Diagnostics',
  'db.filterTables': 'Filter tables',
  'db.objectsTruncated': 'More than 5000 objects: the first are shown',
  'db.noObjects': 'No tables',
  'db.data': 'Data',
  'db.columns': 'Columns',
  'db.indexes': 'Indexes',
  'db.noIndexes': 'No indexes',
  'db.col.name': 'Name',
  'db.col.schema': 'Schema',
  'db.col.kind': 'Kind',
  'db.col.rows': 'Rows',
  'db.col.size': 'Size',
  'db.col.type': 'Type',
  'db.col.default': 'Default',
  'db.col.collection': 'Collection',
  'db.col.database': 'Database',
  'db.col.documents': 'Documents',
  'db.yes': 'yes',
  'db.no': 'no',
  'db.kind.table': 'table',
  'db.kind.view': 'view',
  'db.kind.materializedView': 'materialized view',
  'db.kind.foreignTable': 'foreign table',
  'db.kind.collection': 'collection',
  'db.kind.keyspace': 'keyspace',
  'db.prevPage': 'Previous page',
  'db.nextPage': 'Next page',
  'db.rowsRange': 'Rows {from}–{to}',
  'db.run': 'Run',
  'db.maxRows': 'Row limit',
  'db.sqlPlaceholder':
    'SELECT … — several statements separated by «;». Statements that change data need confirmation.',
  'db.redisPlaceholder': 'One command per line: GET key, HGETALL user:1, SCAN 0 MATCH a*',
  'db.readOnlyNotice': 'Read-only connection: the server runs the statements read-only',
  'db.writeNotice': 'Reads run read-only; changes after confirmation',
  'db.history': 'History',
  'db.clearHistory': 'Clear the history',
  'db.noHistory': 'No history',
  'db.historyUse': 'Put into the editor',
  'db.writeShort': 'write',
  'db.wroteAudited': 'the change is in the action journal',
  'db.outputCut': 'output cut at the limit',
  'db.skipped': 'Not run: an earlier statement failed',
  'db.result': 'Result',
  'db.affected': 'Rows affected: {n}',
  'db.done': 'Done',
  'db.noRows': 'No rows',
  'db.rows': 'Rows: {n}',
  'db.rowsShownOf': '{shown} of {total} rows shown',
  'db.copyTsv': 'Copy (TSV)',
  'db.copied': 'Rows copied: {n}',
  'db.export': 'Export the result',
  'db.exportCsv': 'Export to CSV',
  'db.exportJson': 'Export to JSON',
  'db.exported': 'Rows exported: {n}',
  'db.autoRefresh': 'Refresh every 5 s',
  'db.diagHint': 'Shows what the database user is allowed to see.',
  'db.diagUnavailable': 'Unavailable:',
  'db.pattern': 'Key pattern',
  'db.scan': 'Scan',
  'db.emptyKeyspace': 'No keys',
  'db.moreKeys': 'first 1000 shown',
  'db.noKeys': 'No keys found',
  'db.key': 'Key',
  'db.noExpiry': 'no expiry',
  'db.length': 'length {n}',
  'db.mongoFilter': 'Filter (JSON)',
  'db.mongoHint': 'A filter in Extended JSON, e.g. {"age": {"$gt": 30}}. Read-only.',
  'db.find': 'Find',
  'db.err.noClient': 'The database client is not installed on the server.',
  'db.err.connectFailed': 'Could not connect to the database.',
  'db.err.authFailed': 'The database rejected the user name or password.',
  'db.err.readOnly':
    'The connection is read-only: statements that change data are refused. Clear «Read-only» in the connection settings if you need changes.',
  'db.err.clientCommand':
    'Client commands (\\!, system, .shell and so on) are not allowed: only SQL is sent.',
  'db.err.unterminated': 'A string, quote or comment is not closed.',
  'db.err.redisRefused': 'This Redis command is not supported here.',
  'db.err.unsupported': 'Not supported for this database.',
  'db.err.permission': 'The database user lacks the rights.',
  'db.err.vaultLocked':
    'The secret store is locked or unavailable: unlock it to use the stored password.',
  'db.diag.pg.database': 'Database: transactions, cache, temp files',
  'db.diag.pg.longRunning': 'Long-running queries (over 5 s)',
  'db.diag.pg.locks': 'Waiting locks',
  'db.diag.pg.tables': 'Tables: sequential scans and dead rows',
  'db.diag.pg.statements': 'Heaviest statements (pg_stat_statements)',
  'db.diag.my.status': 'Server status',
  'db.diag.my.longRunning': 'Long-running queries (5 s or more)',
  'db.diag.my.tables': 'Largest tables',
  'db.diag.sqlite.file': 'Database file',
  'db.diag.redis.info': 'INFO',
  'db.diag.redis.slowlog': 'Slow commands (SLOWLOG)',
  'db.diag.mongo.server': 'Server status (serverStatus)',
  'db.diag.mongo.database': 'Database statistics (dbStats)',
  // ── end st6b ──
  // ── s7a: links ──
  ...linksEn,
  // ── end s7a ──
  // ── ui3-settings ──
  ...ui3SettingsEn,
  // ── end ui3-settings ──
  // ── ui3-layout ──
  ...ui3LayoutEn,
  // ── end ui3-layout ──
  // ── ui3-monitoring ──
  ...ui3MonitoringEn,
  // ── end ui3-monitoring ──
  // ── ui3-terminal ──
  ...ui3TerminalEn,
  // ── end ui3-terminal ──
  // ── ui3-docker ──
  ...ui3DockerEn,
  // ── end ui3-docker ──
  // ── ui3-system ──
  ...ui3SystemEn,
  // ── end ui3-system ──
  // ── ui3-net ──
  ...ui3NetEn,
  // ── end ui3-net ──
  // ── ui3-security ──
  ...ui3SecurityEn,
  // ── end ui3-security ──
  // ── ui3-modules ──
  ...ui3ModulesEn,
  // ── end ui3-modules ──
  // ── ui4-ds ──
  ...ui4DsEn,
  // ── end ui4-ds ──
  // ── ui4-overview ──
  ...ui4OverviewEn,
  // ── end ui4-overview ──
  // ── ui4-files ──
  ...ui4FilesEn,
  // ── end ui4-files ──
  // ── ui4-docker ──
  ...ui4DockerEn,
  // ── end ui4-docker ──
  // ── ui4-logs ──
  ...ui4LogsEn,
  // ── end ui4-logs ──
  // ── ui4-net ──
  ...ui4NetEn,
  // ── end ui4-net ──
  // ── ui4-admin ──
  ...ui4AdminEn,
  // ── end ui4-admin ──
  // ── ui4-states ──
  ...ui4StatesEn,
  // ── end ui4-states ──
  // ── ui3-ds ──
  ...ui3DsEn,
  // ── end ui3-ds ──
  // ── teams ──
  ...teamEn,
  // ── end teams ──
};
