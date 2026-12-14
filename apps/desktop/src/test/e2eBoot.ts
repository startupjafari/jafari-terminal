/**
 * The page side of the Playwright suite (`apps/desktop/e2e`). The suite puts
 * this module into index.html before `main.tsx`, so the real UI boots in a
 * plain browser against the unit tests' fake core (`fakeCore.ts`) instead of
 * the Rust core. Never imported by the app (not in any bundle).
 *
 * - `?window=settings` (or `diagnostics`) boots that window's root, as the
 *   window label does in Tauri.
 * - Settings survive a reload (localStorage), like the core's database.
 * - `window.__e2e` gives the suite the IPC calls made so far, the commands the
 *   fake answered only with a default, and `emitCore(event)` for core events.
 */
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type {
  CoreEvent,
  Settings,
  SshConfigImport,
  SshProfileInput,
} from '@jafari-terminal/shared-types';

import { FIRST_RUN_KEY } from '../features/team/firstRun';
import { CORE_EVENT } from '../ipc/events';
import { createFakeCore, defaultSettings } from './fakeCore';

const SETTINGS_KEY = 'jafari-terminal.e2e.settings';

function storedSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...defaultSettings(), ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    // Unreadable: the defaults.
  }
  return defaultSettings();
}

/** What «Импорт из ~/.ssh/config» finds: two concrete `Host` entries. */
const SSH_CONFIG_HOSTS: Partial<SshProfileInput>[] = [
  { name: 'web1', host: 'web1.example.com', username: 'deploy' },
  { name: 'db1', host: '192.0.2.5', port: 2222, username: 'postgres', authMethod: 'key' },
];

/** The core's import: new hosts become profiles, ones already saved (same name) are skipped. */
function importSshConfig(): SshConfigImport {
  const saved = (core.handle('profiles_list') as SshProfileInput[]).map((p) => p.name);
  const fresh = SSH_CONFIG_HOSTS.filter((h) => !saved.includes(h.name ?? ''));
  for (const h of fresh)
    core.handle('profile_create', {
      input: {
        groupId: null,
        port: 22,
        authMethod: 'agent',
        keyPath: '',
        jumpProfileId: null,
        keepaliveSecs: 30,
        keepaliveMax: 3,
        connectTimeoutSecs: 15,
        autoReconnect: true,
        termType: 'xterm-256color',
        notes: '',
        ...h,
      },
    });
  return {
    path: '/home/me/.ssh/config',
    added: fresh.length,
    skipped: SSH_CONFIG_HOSTS.length - fresh.length,
  };
}

/** Commands the fake core does not model: what the core answers on a fresh install. */
function fallback(cmd: string): unknown {
  switch (cmd) {
    case 'profiles_import_ssh_config':
      return importSshConfig();
    case 'app_info':
      return {
        name: 'Jafari Terminal',
        version: '0.1.0',
        os: 'linux',
        arch: 'x86_64',
        debugBuild: true,
        dataDir: '/tmp/e2e',
        logDir: '/tmp/e2e/logs',
        database: '/tmp/e2e/jafari.db',
        schemaVersion: 1,
        sqliteVersion: '3',
        softwareGl: true,
        portable: false,
      };
    case 'app_main_windows':
      return [{ label: 'main', title: 'Jafari Terminal' }];
    case 'plugin:window|is_visible':
    case 'plugin:window|is_focused':
      return true;
  }
  unknownCommands.add(cmd);
  if (cmd.startsWith('plugin:window|is_')) return false;
  if (cmd.endsWith('_list') || cmd.endsWith('|list')) return [];
  // Setters, logging, startup payloads: nothing to answer.
  return null;
}

/** What the core announces after a successful change, as `src-tauri` does. */
const CHANGED: [RegExp, CoreEvent['type']][] = [
  [/^profile_(create|update|delete|set_favorite)$|^profiles_import_ssh_config$/, 'profilesChanged'],
  [/^group_(create|update|delete)$|^groups_reorder$/, 'groupsChanged'],
  [/^tunnel_(create|update|delete)$/, 'tunnelsChanged'],
  [/^snippet_(create|update|delete)$/, 'snippetsChanged'],
  [/^workspace_(save|delete)$/, 'workspacesChanged'],
  [/^settings_save$/, 'settingsChanged'],
];

const unknownCommands = new Set<string>();
const label = new URLSearchParams(location.search).get('window') ?? 'main';

// The first start's question («Как будете работать?», features/team/firstRun.ts)
// would cover every page of the suite: answered already, unless a test asks for
// it with `?firstRun=1`.
if (!new URLSearchParams(location.search).has('firstRun')) {
  try {
    localStorage.setItem(FIRST_RUN_KEY, 'existing');
  } catch {
    // Storage unavailable: `firstRunChoice` answers `existing` by itself then.
  }
}
// A sign-in started on the page confirms itself, as a person would in the browser.
const core = createFakeCore([], {
  settings: storedSettings(),
  fallback,
  team: { autoApproveMs: 1500 },
});

mockWindows(label);
mockIPC(
  (cmd, args) => {
    // Through JSON, as over real IPC: no object is shared between the core and the UI.
    const raw = core.handle(cmd, args);
    const copy = (v: unknown) =>
      v === undefined ? null : (JSON.parse(JSON.stringify(v)) as unknown);
    // A long call (`team_login_wait`) answers later.
    const result = raw instanceof Promise ? raw.then(copy) : copy(raw);
    if (cmd === 'settings_save') {
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(core.settings()));
      } catch {
        // Storage unavailable: the change lasts until the page reloads.
      }
    }
    // Every window hears it (one page here), after the call has returned.
    const changed = CHANGED.find(([re]) => re.test(cmd))?.[1];
    if (changed) setTimeout(() => void emitCore({ type: changed } as CoreEvent), 0);
    return result;
  },
  { shouldMockEvents: true },
);

function emitCore(event: CoreEvent): Promise<void> {
  return emit(CORE_EVENT, event);
}

Object.assign(window, {
  __e2e: {
    label,
    // Plain data for the suite (a Channel argument becomes its JSON form).
    calls: () => JSON.parse(JSON.stringify(core.calls)) as { cmd: string; args: unknown }[],
    unknownCommands: () => [...unknownCommands].sort(),
    settings: () => core.settings(),
    /** The fake team client: `approve()`, `set()`, `setServers()`… (`fakeTeam.ts`). */
    team: core.team,
    emitCore,
  },
});
