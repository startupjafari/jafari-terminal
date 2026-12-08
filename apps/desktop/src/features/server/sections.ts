import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { create } from 'zustand';
import {
  // ── st4b ──
  BrickWallShield,
  FileBadge,
  // ── end st4b ──
  Boxes,
  Database,
  FileCode2,
  GitBranch,
  FolderTree,
  Globe,
  LayoutDashboard,
  Network,
  SquareTerminal,
  // ── st5: sysadmin icons ──
  CalendarClock,
  Package,
  Users,
  // ── end st5 ──
  type LucideIcon,
} from 'lucide-react';
// ── st3a: Docker + Log Viewer ──
import { Container, ScrollText } from 'lucide-react';
// ── end st3a ──
// ── s7c: automation ──
import { Workflow } from 'lucide-react';
// ── end s7c ──
import type { ServerCapabilities } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../shared/i18n';
import type { CapsEntry } from './capabilities';
// ── st3b: services, processes, storage ──
import { Activity, HardDrive, ServerCog } from 'lucide-react';
import { processesUnavailable } from './system/processes';
import { servicesUnavailable } from './system/services';
import { storageUnavailable } from './system/storage';
// ── end st3b ──

/**
 * Section registry of the Server Workspace (ТЗ §3 «Панель инструментов
 * подключённого сервера»). A section is listed here only once it works
 * end to end — no placeholders (ТЗ §2). Later stages add Files, Docker,
 * Services … with an `available` rule over the server's capabilities, so a
 * server without Docker shows the section greyed with the reason.
 */
export interface SectionViewProps {
  /** The SSH session the tab shows (connected). */
  sessionId: string;
  /** The terminal tab the section is in (switching sections, its layout). */
  tabId: string;
  /** Shown in the narrow side column of the hybrid layout (ТЗ §28). */
  compact?: boolean;
}

export interface SectionDef {
  id: string;
  label: MessageKey;
  icon: LucideIcon;
  /** Null for the terminal: the tab's own panes. Lazy: its own chunk (ТЗ §29). */
  View: LazyExoticComponent<ComponentType<SectionViewProps>> | null;
  /** Why the section cannot work on this server, or null when it can. */
  unavailable?: (caps: ServerCapabilities) => MessageKey | null;
  /** Needs capabilities known first (anything that runs commands). */
  needsCapabilities: boolean;
}

export const SECTIONS: readonly SectionDef[] = [
  {
    id: 'terminal',
    label: 'section.terminal',
    icon: SquareTerminal,
    View: null,
    needsCapabilities: false,
  },
  {
    id: 'overview',
    label: 'section.overview',
    icon: LayoutDashboard,
    View: lazy(() => import('./OverviewSection')),
    // Overview explains what was (or was not) detected: always open.
    needsCapabilities: false,
  },
  {
    id: 'files',
    label: 'section.files',
    icon: FolderTree,
    View: lazy(() => import('./FilesSection')),
    // SFTP is its own subsystem: a non-POSIX server (Windows OpenSSH) has it
    // too, and a server without it says so in the section itself.
    needsCapabilities: false,
  },
  {
    id: 'editor',
    label: 'section.editor',
    icon: FileCode2,
    View: lazy(() => import('./EditorSection')),
    needsCapabilities: false,
  },
  // ── st3a: Docker + Log Viewer ──
  {
    id: 'docker',
    label: 'section.docker',
    icon: Container,
    View: lazy(() => import('./docker/DockerSection')),
    // Daemon problems (down, no access) are explained inside, with sudo.
    unavailable: (caps) => (caps.docker.installed ? null : 'reason.noDocker'),
    needsCapabilities: true,
  },
  {
    id: 'logs',
    label: 'section.logs',
    icon: ScrollText,
    View: lazy(() => import('./logs/LogsSection')),
    needsCapabilities: true,
  },
  // ── end st3a ──
  // ── st3b: services, processes, storage ──
  {
    id: 'services',
    label: 'section.services',
    icon: ServerCog,
    View: lazy(() => import('./system/ServicesSection')),
    unavailable: servicesUnavailable,
    needsCapabilities: true,
  },
  {
    id: 'processes',
    label: 'section.processes',
    icon: Activity,
    View: lazy(() => import('./system/ProcessesSection')),
    unavailable: processesUnavailable,
    needsCapabilities: true,
  },
  {
    id: 'storage',
    label: 'section.storage',
    icon: HardDrive,
    View: lazy(() => import('./system/StorageSection')),
    unavailable: storageUnavailable,
    needsCapabilities: true,
  },
  // ── end st3b ──
  // ── st4a: net/http ──
  {
    id: 'network',
    label: 'section.network',
    icon: Network,
    View: lazy(() => import('./net/NetworkSection')),
    // Reads /sys, /proc, ip, ss: a POSIX server; a missing tool is said in place.
    needsCapabilities: true,
  },
  {
    id: 'http',
    label: 'section.http',
    icon: Globe,
    View: lazy(() => import('./net/HttpSection')),
    // Sends from this computer whatever the server is; «from the server»
    // explains itself when curl is missing.
    needsCapabilities: false,
  },
  // ── end st4a ──
  // ── st4b: certificates, firewall ──
  {
    id: 'certs',
    label: 'section.certs',
    icon: FileBadge,
    View: lazy(() => import('./certs/CertsSection')),
    // Certificates are parsed here: OpenSSL on the server is optional (the
    // section says which checks need it).
    needsCapabilities: true,
  },
  {
    id: 'firewall',
    label: 'section.firewall',
    icon: BrickWallShield,
    View: lazy(() => import('./firewall/FirewallSection')),
    // The tools live in sbin (not on a user's PATH): the section detects them.
    needsCapabilities: true,
  },
  // ── end st4b ──
  // ── st5: Users & permissions, Scheduler, Packages (ТЗ §16–18, ADR-0027) ──
  {
    id: 'users',
    label: 'section.users',
    icon: Users,
    View: lazy(() => import('./sysadmin/UsersSection')),
    needsCapabilities: true,
  },
  {
    id: 'scheduler',
    label: 'section.scheduler',
    icon: CalendarClock,
    View: lazy(() => import('./sysadmin/SchedulerSection')),
    unavailable: (caps) =>
      caps.tools.includes('crontab') || caps.init === 'systemd' ? null : 'reason.noScheduler',
    needsCapabilities: true,
  },
  {
    id: 'packages',
    label: 'section.packages',
    icon: Package,
    View: lazy(() => import('./sysadmin/PackagesSection')),
    unavailable: (caps) => (caps.packageManager === null ? 'reason.noPackageManager' : null),
    needsCapabilities: true,
  },
  // ── end st5 ──
  // ── st6a: kubernetes ──
  {
    id: 'k8s',
    label: 'section.k8s',
    icon: Boxes,
    View: lazy(() => import('./k8s/K8sSection')),
    // The server's own kubectl (ТЗ §19): greyed without it.
    unavailable: (caps) => (caps.tools.includes('kubectl') ? null : 'reason.noKubectl'),
    needsCapabilities: true,
  },
  // ── end st6a ──
  // ── st6b: git/db ──
  {
    id: 'git',
    label: 'section.git',
    icon: GitBranch,
    View: lazy(() => import('./git/GitSection')),
    unavailable: (caps) => (caps.gitVersion || caps.tools.includes('git') ? null : 'reason.noGit'),
    needsCapabilities: true,
  },
  {
    id: 'db',
    label: 'section.db',
    icon: Database,
    View: lazy(() => import('./db/DbSection')),
    unavailable: (caps) =>
      DB_CLIENTS.some((c) => caps.tools.includes(c)) ? null : 'reason.noDbClient',
    needsCapabilities: true,
  },
  // ── end st6b ──
  // ── s7c: automation ──
  {
    id: 'automation',
    label: 'section.automation',
    icon: Workflow,
    View: lazy(() => import('../automation/AutomationSection')),
    // Each step checks the server itself and says why it cannot run there.
    needsCapabilities: false,
  },
  // ── end s7c ──
];

// ── st6b: git/db ──
/** Database clients the Database Manager can drive (one is enough). */
const DB_CLIENTS = ['psql', 'mysql', 'mariadb', 'sqlite3', 'redis-cli', 'mongosh'];
// ── end st6b ──

export const DEFAULT_SECTION = 'terminal';

export function sectionById(id: string | undefined): SectionDef {
  return SECTIONS.find((s) => s.id === id) ?? SECTIONS[0]!;
}

/** Whether a section can open now; the reason when it cannot. */
export function sectionState(
  def: SectionDef,
  entry: CapsEntry | undefined,
): { ok: true } | { ok: false; reason: MessageKey } {
  if (!def.needsCapabilities) return { ok: true };
  if (entry?.status === 'error') return { ok: false, reason: 'reason.failed' };
  // A refresh keeps the previous answer: open sections do not blink away.
  const caps = entry && 'caps' in entry ? entry.caps : undefined;
  if (!caps) return { ok: false, reason: 'reason.detecting' };
  if (!caps.posix) return { ok: false, reason: 'reason.notPosix' };
  const reason = def.unavailable?.(caps) ?? null;
  return reason ? { ok: false, reason } : { ok: true };
}

// ---- user's order and visibility (ТЗ §3 «настройка порядка и видимости») ----

const PREFS_KEY = 'jafari-terminal.server.sections';

export interface SectionPrefs {
  order: string[];
  hidden: string[];
  /**
   * Pinned sections (ТЗ §8): kept on the bar however narrow it gets, right
   * after the terminal and the open section. Never hidden at the same time.
   */
  pinned: string[];
}

/** Stored prefs merged with the registry: unknown ids dropped, new ones appended. */
export function normalizePrefs(raw: unknown): SectionPrefs {
  const known = SECTIONS.map((s) => s.id);
  const p = (raw ?? {}) as Partial<SectionPrefs>;
  const order = Array.isArray(p.order)
    ? p.order.filter((id): id is string => typeof id === 'string' && known.includes(id))
    : [];
  for (const id of known) if (!order.includes(id)) order.push(id);
  // The terminal is always first and never hidden: it is the tab itself.
  const withoutTerminal = order.filter((id) => id !== 'terminal');
  const hidden = Array.isArray(p.hidden)
    ? p.hidden.filter((id): id is string => known.includes(id as string) && id !== 'terminal')
    : [];
  // The terminal needs no pin (always first); a hidden section is not pinned.
  const pinned = Array.isArray(p.pinned)
    ? p.pinned.filter(
        (id): id is string =>
          known.includes(id as string) && id !== 'terminal' && !hidden.includes(id as string),
      )
    : [];
  return {
    order: ['terminal', ...withoutTerminal],
    hidden: [...new Set(hidden)],
    pinned: [...new Set(pinned)],
  };
}

function readPrefs(): SectionPrefs {
  try {
    return normalizePrefs(JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null'));
  } catch {
    return normalizePrefs(null);
  }
}

interface PrefsStore extends SectionPrefs {
  move: (id: string, delta: -1 | 1) => void;
  setHidden: (id: string, hidden: boolean) => void;
  setPinned: (id: string, pinned: boolean) => void;
  reset: () => void;
}

export const useSectionPrefs = create<PrefsStore>((set, get) => {
  const save = (p: SectionPrefs) => {
    const next = normalizePrefs(p);
    set(next);
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      // Storage full or disabled: the order still applies until restart.
    }
  };
  return {
    ...readPrefs(),
    move: (id, delta) => {
      const order = [...get().order];
      const i = order.indexOf(id);
      const j = i + delta;
      // Nothing moves above the terminal.
      if (i < 1 || j < 1 || j >= order.length) return;
      [order[i], order[j]] = [order[j]!, order[i]!];
      save({ order, hidden: get().hidden, pinned: get().pinned });
    },
    setHidden: (id, hidden) => {
      const set = new Set(get().hidden);
      if (hidden) set.add(id);
      else set.delete(id);
      // Hiding unpins (normalizePrefs drops the pin).
      save({ order: get().order, hidden: [...set], pinned: get().pinned });
    },
    setPinned: (id, pinned) => {
      const set = new Set(get().pinned);
      if (pinned) set.add(id);
      else set.delete(id);
      // Pinning a hidden section brings it back to the bar.
      const hidden = pinned ? get().hidden.filter((h) => h !== id) : get().hidden;
      save({ order: get().order, hidden, pinned: [...set] });
    },
    reset: () => save(normalizePrefs(null)),
  };
});

/**
 * Which of the bar's sections fit into `room` px (ТЗ §8): measured widths
 * (`widths`, by id), `gap` px between them. They are taken by priority — the
 * terminal (when the bar starts with it), the open section, the pinned ones,
 * then the rest in the bar's order — until the next one does not fit; the
 * caller shows the taken ones in the bar's order and lists the others in
 * «Ещё». At least one is always taken. Labels are never cut: a section is
 * either whole on the bar or in the menu.
 */
export function fitSections(
  bar: readonly string[],
  widths: Readonly<Record<string, number>>,
  room: number,
  gap: number,
  keep: { active: string | null; pinned: readonly string[] },
): Set<string> {
  const order = [
    ...new Set([
      ...(bar[0] === 'terminal' ? ['terminal'] : []),
      ...(keep.active && bar.includes(keep.active) ? [keep.active] : []),
      ...bar.filter((id) => keep.pinned.includes(id)),
      ...bar,
    ]),
  ];
  const shown = new Set<string>();
  let used = 0;
  for (const id of order) {
    const next = used + (shown.size > 0 ? gap : 0) + (widths[id] ?? 0);
    if (next > room && shown.size > 0) break;
    shown.add(id);
    used = next;
  }
  return shown;
}

/** Sections in the user's order, split into the bar and the «Ещё» menu. */
export function arrange(prefs: Pick<SectionPrefs, 'order' | 'hidden'>): {
  bar: SectionDef[];
  more: SectionDef[];
} {
  const ordered = prefs.order.map((id) => sectionById(id));
  return {
    bar: ordered.filter((s) => !prefs.hidden.includes(s.id)),
    more: ordered.filter((s) => prefs.hidden.includes(s.id)),
  };
}
