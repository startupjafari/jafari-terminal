import type {
  ConnectionGroup,
  HistoryEntry,
  SessionState,
  SshProfile,
  TunnelProfile,
  TunnelState,
} from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { groupTeamServers } from '../team/catalog';
import { teamAddress } from '../team/ids';
// ── s7c: automation nav row ──
import { t } from '../../shared/i18n';
// ── end s7c ──

/**
 * The sidebar as a flat list of visible rows (a WAI-ARIA tree with
 * `aria-level`): «Терминалы», «Все серверы», then sections — Избранное,
 * Группы (folders → servers; servers without a group after the folders),
 * Туннели (empty: a «Добавить туннель» row), Недавние. Every section folds.
 * Pure: the component renders and drives it.
 */

export type SectionId = 'favorites' | 'groups' | 'tunnels' | 'recent' | 'team';

// ── s7c: automation nav row ──
/** The app-level places at the top; `automation` is ADR-0032's page. */
export type NavTarget = 'terminals' | 'servers' | 'automation';
// ── end s7c ──

export type SidebarNode =
  | { kind: 'nav'; target: NavTarget }
  | { kind: 'section'; section: SectionId }
  | { kind: 'group'; group: ConnectionGroup }
  | { kind: 'server'; profile: SshProfile }
  | { kind: 'tunnel'; tunnel: TunnelProfile }
  | { kind: 'recent'; profile: SshProfile; entry: HistoryEntry }
  /** Team mode: a server group of the space's catalog and a server of it (read-only). */
  | { kind: 'teamGroup'; name: string }
  | { kind: 'teamServer'; server: AccessibleServer }
  /** A row that creates the first item of an empty section. */
  | { kind: 'add'; what: 'tunnel' };

/** A state dot: `ok` connected/running, `busy` on its way, `error`, `off` ended. */
export type StatusTone = 'ok' | 'busy' | 'error' | 'off';

export interface SidebarRow {
  /** Unique among the rows (a favourite server is listed twice, with two keys). */
  key: string;
  node: SidebarNode;
  label: string;
  /** `aria-level`, from 1. */
  level: number;
  /** Key of the row it belongs to (section or group), null at the top. */
  parent: string | null;
  expandable: boolean;
  expanded: boolean;
  /** `aria-posinset` / `aria-setsize` among the visible siblings. */
  pos: number;
  size: number;
  /** A trailing number (servers in a group); zero is not shown. */
  count?: number;
  status?: { tone: StatusTone; text: string };
}

export interface TreeInput {
  profiles: readonly SshProfile[];
  groups: readonly ConnectionGroup[];
  tunnels: readonly TunnelProfile[];
  /** Latest connection per server, newest first (`recentConnections`). */
  recent: readonly { entry: HistoryEntry; profile: SshProfile }[];
  sessionStates: Readonly<Record<string, SessionState>>;
  tunnelStates: Readonly<Record<string, TunnelState>>;
  /** Keys of collapsed sections and groups (everything else is open). */
  collapsed: ReadonlySet<string>;
  /** Filter text: servers and tunnels whose name or address contain it. */
  filter: string;
  /**
   * Team mode: the space's servers, listed as their own section «Команда»
   * (absent or null — the personal mode, no such section at all).
   */
  team?: {
    servers: readonly AccessibleServer[];
    /** The most telling session state per team server id. */
    sessionStates: Readonly<Record<string, SessionState>>;
  } | null;
  /** The team space forbids personal servers: their sections are not listed. */
  personalHidden?: boolean;
}

export const SECTION_LABEL: Record<SectionId, string> = {
  favorites: 'Избранное',
  groups: 'Группы',
  tunnels: 'Туннели',
  recent: 'Недавние',
  team: t('team.title'),
};

export const sectionKey = (s: SectionId) => `sec:${s}`;
export const groupKey = (id: string) => `group:${id}`;
export const teamGroupKey = (name: string) => `tgroup:${name}`;

const SESSION_TONE: Record<SessionState, { tone: StatusTone; text: string }> = {
  connected: { tone: 'ok', text: 'подключён' },
  connecting: { tone: 'busy', text: 'подключение…' },
  reconnecting: { tone: 'busy', text: 'переподключение…' },
  idle: { tone: 'busy', text: 'сессия не запущена' },
  error: { tone: 'error', text: 'ошибка подключения' },
  disconnected: { tone: 'off', text: 'сессия завершена' },
  closing: { tone: 'off', text: 'сессия закрывается' },
};

const TUNNEL_TONE: Partial<Record<TunnelState, { tone: StatusTone; text: string }>> = {
  running: { tone: 'ok', text: 'работает' },
  starting: { tone: 'busy', text: 'запуск…' },
  reconnecting: { tone: 'busy', text: 'переподключение…' },
  error: { tone: 'error', text: 'ошибка' },
};

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' });

/** Whether `text` (lower-cased query) occurs in any of `fields`. */
function hit(text: string, ...fields: string[]): boolean {
  return fields.some((f) => f.toLocaleLowerCase().includes(text));
}

export function serverMatches(p: SshProfile, q: string): boolean {
  return !q || hit(q, p.name, p.host, `${p.username}@${p.host}`);
}

export function tunnelMatches(t: TunnelProfile, q: string): boolean {
  return !q || hit(q, t.name, t.bindHost, t.targetHost, String(t.bindPort));
}

type Draft = Omit<SidebarRow, 'pos' | 'size'>;

export function buildTree(input: TreeInput): SidebarRow[] {
  const q = input.filter.trim().toLocaleLowerCase();
  const filtering = q.length > 0;
  const open = (key: string) => filtering || !input.collapsed.has(key);
  const rows: Draft[] = [];
  const status = (p: SshProfile) => {
    const s = input.sessionStates[p.id];
    return s ? SESSION_TONE[s] : undefined;
  };
  const server = (p: SshProfile, key: string, level: number, parent: string): Draft => ({
    key,
    node: { kind: 'server', profile: p },
    label: p.name,
    level,
    parent,
    expandable: false,
    expanded: false,
    status: status(p),
  });
  /** A section header — it folds even while empty — and, when open, its children. */
  const section = (id: SectionId, children: Draft[], label = SECTION_LABEL[id]) => {
    const key = sectionKey(id);
    const expanded = open(key);
    rows.push({
      key,
      node: { kind: 'section', section: id },
      label,
      level: 1,
      parent: null,
      expandable: true,
      expanded,
    });
    if (expanded) rows.push(...children);
  };

  const profiles = [...input.profiles].sort(byName);

  if (!filtering) {
    rows.push(
      {
        key: 'nav:terminals',
        node: { kind: 'nav', target: 'terminals' },
        label: 'Терминалы',
        level: 1,
        parent: null,
        expandable: false,
        expanded: false,
      },
      ...(input.personalHidden
        ? []
        : [
            {
              key: 'nav:servers',
              node: { kind: 'nav', target: 'servers' },
              label: 'Все серверы',
              level: 1,
              parent: null,
              expandable: false,
              expanded: false,
              count: profiles.length,
            } satisfies Draft,
          ]),
      // ── s7c: automation nav row ──
      {
        key: 'nav:automation',
        node: { kind: 'nav', target: 'automation' },
        label: t('nav.automation'),
        level: 1,
        parent: null,
        expandable: false,
        expanded: false,
      },
      // ── end s7c ──
    );
  }

  // Команда (team mode): the space's servers by server group, then the ungrouped.
  if (input.team) {
    const teamRows: Draft[] = [];
    const teamServer = (srv: AccessibleServer, level: number, parent: string): Draft => {
      const state = input.team!.sessionStates[srv.id];
      return {
        key: `team:${srv.id}`,
        node: { kind: 'teamServer', server: srv },
        label: srv.name,
        level,
        parent,
        expandable: false,
        expanded: false,
        status: state ? SESSION_TONE[state] : undefined,
      };
    };
    for (const g of groupTeamServers(input.team.servers, q)) {
      if (g.name === null) {
        teamRows.push(...g.servers.map((x) => teamServer(x, 2, sectionKey('team'))));
        continue;
      }
      const key = teamGroupKey(g.name);
      const expanded = open(key);
      teamRows.push({
        key,
        node: { kind: 'teamGroup', name: g.name },
        label: g.name,
        level: 2,
        parent: sectionKey('team'),
        expandable: true,
        expanded,
        count: g.servers.length,
      });
      if (expanded) teamRows.push(...g.servers.map((x) => teamServer(x, 3, key)));
    }
    if (!filtering || teamRows.length > 0) section('team', teamRows);
  }

  const personal = !input.personalHidden;

  // Избранное.
  const favorites = profiles.filter((p) => p.favorite && serverMatches(p, q));
  if (personal && favorites.length > 0)
    section(
      'favorites',
      favorites.map((p) => server(p, `fav:${p.id}`, 2, sectionKey('favorites'))),
    );

  // Группы: folders, then the servers without one.
  const groupIds = new Set(input.groups.map((g) => g.id));
  const groupRows: Draft[] = [];
  for (const g of input.groups) {
    const members = profiles.filter((p) => p.groupId === g.id);
    const named = filtering && hit(q, g.name);
    const shown = named ? members : members.filter((p) => serverMatches(p, q));
    if (filtering && !named && shown.length === 0) continue;
    const key = groupKey(g.id);
    const expanded = shown.length > 0 && open(key);
    groupRows.push({
      key,
      node: { kind: 'group', group: g },
      label: g.name,
      level: 2,
      parent: sectionKey('groups'),
      expandable: shown.length > 0,
      expanded,
      count: members.length,
    });
    if (expanded) groupRows.push(...shown.map((p) => server(p, `srv:${p.id}`, 3, key)));
  }
  for (const p of profiles)
    if ((!p.groupId || !groupIds.has(p.groupId)) && serverMatches(p, q))
      groupRows.push(server(p, `srv:${p.id}`, 2, sectionKey('groups')));
  // Shown even when empty: its menu creates the first group or server.
  if (personal && (!filtering || groupRows.length > 0))
    section('groups', groupRows, input.groups.length > 0 ? 'Группы' : 'Серверы');

  // Туннели; none yet: a row that creates the first.
  const tunnels = [...input.tunnels].sort(byName).filter((t) => tunnelMatches(t, q));
  const tunnelRows: Draft[] = tunnels.map((t) => ({
    key: `tun:${t.id}`,
    node: { kind: 'tunnel', tunnel: t },
    label: t.name,
    level: 2,
    parent: sectionKey('tunnels'),
    expandable: false,
    expanded: false,
    status: TUNNEL_TONE[input.tunnelStates[t.id] ?? 'stopped'],
  }));
  if (!filtering && input.tunnels.length === 0)
    tunnelRows.push({
      key: 'add:tunnel',
      node: { kind: 'add', what: 'tunnel' },
      label: 'Добавить туннель',
      level: 2,
      parent: sectionKey('tunnels'),
      expandable: false,
      expanded: false,
    });
  if (personal && (!filtering || tunnels.length > 0)) section('tunnels', tunnelRows);

  // Недавние.
  const recent = input.recent.filter(({ profile }) => serverMatches(profile, q));
  if (personal && (!filtering || recent.length > 0))
    section(
      'recent',
      recent.map(({ entry, profile }) => ({
        key: `rec:${profile.id}`,
        node: { kind: 'recent', profile, entry },
        label: profile.name,
        level: 2,
        parent: sectionKey('recent'),
        expandable: false,
        expanded: false,
        status: status(profile),
      })),
    );

  const siblings = new Map<string | null, Draft[]>();
  for (const r of rows) {
    const list = siblings.get(r.parent) ?? [];
    list.push(r);
    siblings.set(r.parent, list);
  }
  return rows.map((r) => {
    const list = siblings.get(r.parent)!;
    return { ...r, pos: list.indexOf(r) + 1, size: list.length };
  });
}

/** The server a row stands for (a server, a favourite, a recent connection). */
/** A team server row's tooltip: its name and address. */
export function teamRowTitle(server: AccessibleServer): string {
  return `${server.name} — ${teamAddress(server)}`;
}

export function rowProfile(row: SidebarRow): SshProfile | null {
  return row.node.kind === 'server' || row.node.kind === 'recent' ? row.node.profile : null;
}

/**
 * Where servers dropped on `row` go: a group (its id), out of any group
 * (`null`: the Группы header or a server listed outside the folders), or
 * nowhere (`undefined`).
 */
export function dropGroupFor(row: SidebarRow): string | null | undefined {
  const n = row.node;
  if (n.kind === 'group') return n.group.id;
  if (n.kind === 'section') return n.section === 'groups' ? null : undefined;
  if (n.kind === 'server' && row.key.startsWith('srv:'))
    return row.parent?.startsWith('group:') ? row.parent.slice('group:'.length) : null;
  return undefined;
}
