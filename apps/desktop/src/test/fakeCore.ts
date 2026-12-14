import { emit } from '@tauri-apps/api/event';
import { mockIPC } from '@tauri-apps/api/mocks';
import type {
  ConnectionGroup,
  GroupInput,
  MetricsSample,
  ServerCapabilities,
  ServerInventory,
  Settings,
} from '@jafari-terminal/shared-types';

// ── st3b: services, processes, storage ──
import { fakeProcesses, fakeServices, fakeStorage } from './fakeSystem';
// ── end st3b ──
// ── teams: team mode (docs/teams/CLIENT_IPC.md) ──
import { CORE_EVENT } from '../ipc/events';
import { createFakeTeam, NOT_TEAM, type FakeTeamOptions } from './fakeTeam';
// ── end teams ──

export interface FakeCoreOptions {
  /** The team client's state and catalog; the personal mode when left out. */
  team?: FakeTeamOptions;
  /** Settings to start from instead of the defaults below. */
  settings?: Settings;
  /**
   * Answers commands the fake does not know. Unit tests leave it out (an
   * unknown command throws); the e2e page (`e2e/support/boot.ts`) answers the
   * rest of the app's start-up with it.
   */
  fallback?: (cmd: string, args: Record<string, unknown>) => unknown;
}

/** The default settings of the fake core (a fresh install's, dark theme). */
export function defaultSettings(): Settings {
  return {
    theme: 'dark',
    uiDensity: 'compact',
    uiScale: 100,
    windowChrome: 'integrated',
    useSystemAccent: false,
    restoreOnStartup: true,
    confirmCloseWithSessions: true,
    runInBackground: false,
    systemNotifications: true,
    terminal: {
      fontSize: 13,
      fontFamily: '',
      scrollback: 5000,
      cursorBlink: true,
      copyOnSelect: false,
      confirmMultilinePaste: true,
      defaultShell: '',
      renderer: 'auto',
    },
    sessionLogging: { autoLog: false, stripAnsi: true, maxFileMib: 10, keepFiles: 5 },
    keybindings: {},
    // ── s7d ──
    monitoring: { intervals: {}, thresholds: {} },
    // ── s7b ──
    smartViz: { enabled: true, muted: [] },
    updates: { checkAutomatically: true, skippedVersion: '' },
    // ── end s7b ──
  };
}

/**
 * In-memory stand-in for the Rust core, enforcing the same rules the UI
 * relies on (unique names, typed error payloads). Contract tests in Rust
 * check the real implementation; this keeps UI tests honest about shapes.
 */
export function installFakeCore(seed: Partial<ConnectionGroup>[] = [], options?: FakeCoreOptions) {
  const core = createFakeCore(seed, options);
  mockIPC(core.handle, { shouldMockEvents: true });
  return core;
}

/**
 * The fake core without installing it: `handle(cmd, args)` answers one IPC
 * call (the e2e page wraps it before `mockIPC`).
 */
export function createFakeCore(
  seed: Partial<ConnectionGroup>[] = [],
  options: FakeCoreOptions = {},
) {
  let groups: ConnectionGroup[] = seed.map((g, i) => ({
    id: g.id ?? `g${i}`,
    name: g.name ?? `Group ${i}`,
    color: g.color ?? '#38bdf8',
    icon: g.icon ?? 'server',
    description: g.description ?? '',
    sortOrder: i,
    createdAt: 0,
    updatedAt: 0,
  }));
  let settings: Settings = options.settings ?? defaultSettings();
  let seq = 100;
  const calls: { cmd: string; args: unknown }[] = [];
  const profiles: unknown[] = [];
  let autosave: unknown = null;
  let tunnels: unknown[] = [];
  let snippets: Record<string, unknown>[] = [];
  // The editor's files (files_read_text / files_write_text) and the metrics poll.
  const textFiles: Record<string, string> = {};
  let textVersion = 1;
  let metricsTick = 0;
  let history: unknown[] = [];
  let sid = 1;
  const team = createFakeTeam({
    // The team client's own events («Подготовить сервер» reports its steps).
    emit: (event) => void emit(CORE_EVENT, event),
    ...options.team,
  });

  const conflict = (name: string, id?: string) =>
    groups.some((g) => g.id !== id && g.name.toLowerCase() === name.trim().toLowerCase());

  const handle = (cmd: string, args?: unknown): unknown => {
    const a = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args });
    switch (cmd) {
      case 'groups_list':
        return [...groups].sort((x, y) => x.sortOrder - y.sortOrder);
      case 'group_create': {
        const input = a.input as GroupInput;
        if (conflict(input.name))
          throw {
            code: 'conflict',
            message: `a group named "${input.name.trim()}" already exists`,
          };
        const g: ConnectionGroup = {
          ...input,
          name: input.name.trim(),
          id: `g${seq++}`,
          sortOrder: groups.length,
          createdAt: 1,
          updatedAt: 1,
        };
        groups.push(g);
        return g;
      }
      case 'group_update': {
        const input = a.input as GroupInput;
        const g = groups.find((x) => x.id === a.id);
        if (!g) throw { code: 'not_found', message: 'group not found' };
        if (conflict(input.name, g.id))
          throw { code: 'conflict', message: `a group named "${input.name}" already exists` };
        Object.assign(g, input);
        return g;
      }
      case 'group_delete':
        if (!groups.some((g) => g.id === a.id)) throw { code: 'not_found', message: 'x' };
        groups = groups.filter((g) => g.id !== a.id);
        return null;
      case 'groups_reorder':
        (a.ids as string[]).forEach((id, i) => {
          const g = groups.find((x) => x.id === id);
          if (g) g.sortOrder = i;
        });
        return [...groups].sort((x, y) => x.sortOrder - y.sortOrder);
      case 'settings_get':
        return settings;
      case 'settings_save':
        settings = a.settings as Settings;
        return settings;
      case 'ipc_ping':
        return a.seq;
      case 'profiles_list':
        // A new array each time, as IPC deserialises one: a store that keeps the
        // old reference would not see the change.
        return [...profiles];
      case 'profile_create': {
        const input = a.input as Record<string, unknown>;
        if (typeof input.host !== 'string' || input.host.startsWith('-'))
          throw {
            code: 'validation.invalid',
            message: 'invalid host',
            details: { field: 'host' },
          };
        const p = {
          ...input,
          id: `p${seq++}`,
          passwordSaved: false,
          favorite: false,
          environment: 'none',
          createdAt: 1,
          updatedAt: 1,
          lastConnectedAt: null,
          ...('environment' in input ? { environment: input.environment } : {}),
        };
        profiles.push(p);
        return p;
      }
      case 'known_host_trust':
        if (a.token !== 'tok-1') throw { code: 'ssh.hostkey_token_expired', message: 'expired' };
        return { id: 'k1' };
      case 'session_reconnect':
        return null;
      case 'session_open_local':
      case 'session_open_ssh': {
        const id = `sess-${sid++}`;
        // As the core: an SSH session is named after its profile (when the fake has it).
        const p = profiles.find((x) => (x as { id: string }).id === a.profileId) as
          { name: string; host: string; port: number; username: string } | undefined;
        return {
          id,
          kind:
            cmd === 'session_open_local'
              ? { type: 'local', shellId: 'sh', shellName: 'sh' }
              : {
                  type: 'ssh',
                  profileId: a.profileId,
                  profileName: p?.name ?? 'x',
                  host: p?.host ?? 'h',
                  port: p?.port ?? 22,
                  username: p?.username ?? 'u',
                  viaJump: false,
                },
          title: p?.name ?? 'sh',
          state: cmd === 'session_open_local' ? 'connected' : 'connecting',
          exit: null,
          error: null,
          createdAt: 1,
          revision: 0,
          logging: null,
        };
      }
      case 'sessions_list':
        return [];
      case 'session_close':
        return { method: 'hangup', elapsedMs: 1, exit: null, confirmed: true };
      case 'session_resize':
      case 'session_write':
      case 'stream_ack':
        return null;
      case 'workspace_autosave_get':
        return autosave
          ? {
              id: 'auto',
              kind: 'autosave',
              name: 'auto',
              layout: autosave,
              autoConnect: false,
              createdAt: 1,
              updatedAt: 1,
              lastOpenedAt: null,
            }
          : null;
      case 'workspace_autosave_put':
        autosave = a.layout;
        return null;
      case 'workspaces_list':
        return [];
      case 'local_home':
        return '/home/me';
      case 'local_list':
        return a.path === '/home/me'
          ? [
              {
                name: 'docs',
                path: '/home/me/docs',
                kind: 'dir',
                size: 0,
                modified: 1,
                permissions: 0o755,
                linkTarget: null,
              },
              {
                name: 'a.txt',
                path: '/home/me/a.txt',
                kind: 'file',
                size: 5,
                modified: 1,
                permissions: 0o644,
                linkTarget: null,
              },
            ]
          : [];
      case 'sftp_open':
        return { id: 'b1', sessionId: a.sessionId, home: '/srv' };
      case 'sftp_list':
        // The server's home: one config file to open in the editor.
        return a.path === '/srv'
          ? [
              {
                name: 'nginx.conf',
                path: '/srv/nginx.conf',
                kind: 'file',
                size: 26,
                modified: 1,
                permissions: 0o644,
                linkTarget: null,
              },
            ]
          : [];
      case 'files_read_text':
        return {
          path: a.path,
          content: textFiles[a.path as string] ?? 'server {\n  listen 80;\n}\n',
          size: 26,
          modified: 1,
          version: `v${textVersion}`,
          backup: null,
        };
      case 'files_write_text': {
        if (a.expectedVersion !== null && a.expectedVersion !== `v${textVersion}`)
          throw { code: 'sftp.changed', message: 'the file changed' };
        textVersion += 1;
        textFiles[a.path as string] = a.content as string;
        return {
          path: a.path,
          content: a.content,
          size: (a.content as string).length,
          modified: 2,
          version: `v${textVersion}`,
          backup: '/data/backups/editor/0000000000001-remote-srv_nginx.conf',
        };
      }
      case 'transfer_upload':
        return (a.localPaths as string[]).map((p, i) => ({
          id: `t${i}`,
          browserId: 'b1',
          direction: 'upload',
          localPath: p,
          remotePath: `/srv/${p.split('/').pop()}`,
          size: 5,
          transferred: 0,
          state: 'queued',
          policy: a.policy,
          error: null,
          errorCode: null,
          bytesPerSec: 0,
          attempts: 0,
        }));
      case 'transfers_list':
        return [];
      case 'snippets_list':
        return snippets;
      case 'snippet_create': {
        const input = a.input as Record<string, unknown>;
        if (!String(input.name ?? '').trim())
          throw {
            code: 'validation.invalid',
            message: 'name: required',
            details: { field: 'name' },
          };
        const sn = {
          id: `sn${seq++}`,
          description: '',
          category: '',
          tags: [],
          favorite: false,
          createdAt: 1,
          updatedAt: 1,
          ...input,
        };
        snippets = [...snippets, sn];
        return sn;
      }
      case 'snippet_update': {
        snippets = snippets.map((x) => (x.id === a.id ? { ...x, ...(a.input as object) } : x));
        return snippets.find((x) => x.id === a.id);
      }
      case 'snippet_delete':
        snippets = snippets.filter((x) => x.id !== a.id);
        return null;
      case 'command_assess': {
        const dangerous = /rm -rf|reboot/.test(String(a.command));
        return { dangerous, reasons: dangerous ? ['рекурсивное удаление (rm -r)'] : [] };
      }
      case 'session_broadcast':
        return (a.ids as string[]).map((id) => ({ id, error: null }));
      case 'session_set_logging':
        return a.enable ? 'log.log' : null;
      case 'session_logs':
        return [];
      case 'history_list':
        return history;
      case 'history_clear':
        history = [];
        return null;
      case 'tunnels_list':
        return tunnels;
      case 'tunnel_statuses':
        return [];
      case 'tunnel_start':
        return {
          id: a.id,
          state: 'starting',
          listening: null,
          runningSince: null,
          reconnects: 0,
          error: null,
          revision: 1,
          stats: { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 },
        };
      case 'transfer_resolve':
      case 'transfer_cancel':
        return true;
      case 'secrets_status':
        return {
          keychainAvailable: false,
          keychainError: 'test',
          vaultExists: false,
          vaultUnlocked: false,
          active: null,
        };
      case 'shells_list':
        return [{ id: 'bash', name: 'Bash', program: '/bin/bash', args: [] }];
      case 'system_accent':
        return null;
      // Server Workspace (features/server): a typical Ubuntu server.
      case 'server_capabilities':
        return fakeCapabilities();
      case 'server_metrics':
        return fakeMetrics((metricsTick += 1));
      case 'server_inventory':
        return fakeInventory();
      case 'operations_list':
        return [];
      case 'operation_cancel':
        return null;
      case 'audit_list':
        return [];
      // ── st3b: services, processes, storage ──
      case 'services_list':
        return fakeServices();
      case 'processes_list':
        return fakeProcesses();
      case 'storage_overview':
        return fakeStorage();
      // ── end st3b ──
      // The title bar (chrome.rs): Windows/Linux switch live, as the core does there.
      case 'update_check':
        return { currentVersion: '1.0.0', available: null };
      case 'app_window_chrome':
        return { chrome: settings.windowChrome, live: true };
      case 'window_controls':
        return { start: [], end: ['close'] };
      case 'plugin:window|is_maximized':
      case 'plugin:window|is_fullscreen':
        return false;
      default: {
        // Team mode: its own state machine (`fakeTeam.ts`).
        const answer = team.handle(cmd, a);
        if (answer !== NOT_TEAM) return answer;
        if (options.fallback) return options.fallback(cmd, a);
        throw `unknown command ${cmd}`;
      }
    }
  };

  return {
    handle,
    calls,
    /** Drives the team flows: approve or deny a sign-in, change the state, the catalog. */
    team,
    textFiles: () => textFiles,
    groups: () => groups,
    settings: () => settings,
    setSnippets: (x: Record<string, unknown>[]) => {
      snippets = x;
    },
    setHistory: (h: unknown[]) => {
      history = h;
    },
    setTunnels: (t: unknown[]) => {
      tunnels = t;
    },
    setAutosave: (l: unknown) => {
      autosave = l;
    },
  };
}

/** What `server_capabilities` answers in tests: a systemd server with Docker. */
export function fakeCapabilities(over: Partial<ServerCapabilities> = {}): ServerCapabilities {
  return {
    posix: true,
    os: 'Linux',
    kernel: '6.8.0-45-generic',
    arch: 'x86_64',
    hostname: 'web-01',
    distroId: 'ubuntu',
    distroName: 'Ubuntu 24.04.1 LTS',
    distroVersion: '24.04',
    shell: '/bin/bash',
    user: 'deploy',
    uid: 1000,
    groups: ['deploy', 'docker'],
    cpus: 4,
    init: 'systemd',
    packageManager: 'apt',
    tools: ['bash', 'sudo', 'systemctl', 'docker', 'git', 'openssl'],
    // ── st5: admin tools (ADR-0027) ──
    adminTools: ['useradd', 'usermod', 'gpasswd', 'chpasswd'],
    // ── end st5 ──
    sudo: 'password',
    docker: { installed: true, daemon: true, serverVersion: '27.3.1', problem: null },
    kubectlContext: null,
    gitVersion: '2.43.0',
    opensslVersion: 'OpenSSL 3.0.13',
    sftp: true,
    detectedAt: 1_700_000_000_000,
    durationMs: 120,
    ...over,
  };
}

/**
 * One `server_metrics` answer: counters that grow with `tick` (one tick =
 * 5 s of a 4-core server at 25 %), so two answers give rates.
 */
export function fakeMetrics(tick: number): MetricsSample {
  const jiffies = (idle: number, busy: number) => ({
    idle: idle * tick,
    total: (idle + busy) * tick,
  });
  return {
    at: 1_700_000_000_000 + tick * 5000,
    cpu: jiffies(1500, 500),
    cores: [jiffies(375, 125), jiffies(375, 125), jiffies(375, 125), jiffies(375, 125)],
    load: [0.84, 0.6, 0.5],
    procsRunning: 2,
    procsTotal: 187,
    uptimeSecs: 86_400 * 3,
    mem: {
      total: 8 * 1024 ** 3,
      available: 5 * 1024 ** 3,
      swapTotal: 2 * 1024 ** 3,
      swapFree: 2 * 1024 ** 3,
    },
    disks: [
      { name: 'sda', readBytes: tick * 512_000, writtenBytes: tick * 1_024_000, busyMs: tick },
    ],
    net: [
      { name: 'eth0', rx: tick * 5_120_000, tx: tick * 1_024_000, virtual: false },
      { name: 'docker0', rx: tick * 999_000_000, tx: 0, virtual: true },
    ],
    top: [
      {
        pid: 1234,
        user: 'www-data',
        cpu: 12.5,
        mem: 3.1,
        rssKb: 65_536,
        elapsed: '01:02:03',
        command: 'nginx: worker process',
      },
    ],
  };
}

export function fakeInventory(): ServerInventory {
  return {
    at: 1_700_000_000_000,
    mounts: [
      {
        source: '/dev/sda1',
        mount: '/',
        size: 50 * 1024 ** 3,
        used: 20 * 1024 ** 3,
        avail: 30 * 1024 ** 3,
        pct: 40,
      },
      {
        source: '/dev/sdb1',
        mount: '/var/lib/docker',
        size: 100 * 1024 ** 3,
        used: 93 * 1024 ** 3,
        avail: 7 * 1024 ** 3,
        pct: 93,
      },
    ],
    users: [{ name: 'deploy', tty: 'pts/0', since: '2026-12-07 10:00 (198.51.100.14)' }],
    services: { total: 48, running: 31, failed: 1, failedUnits: ['backup.service'] },
    containers: { total: 5, running: 4 },
  };
}
