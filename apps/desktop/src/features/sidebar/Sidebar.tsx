import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { PanelLeftClose, Search, Settings } from 'lucide-react';
import type { TunnelState } from '@jafari-terminal/shared-types';

import { runAction } from '../../app/actions';
import type { CtxItem } from '../../app/contextMenu';
import { ariaChord, formatChord, isMac } from '../../app/platform';
import { actionById, chordFor, useBindings } from '../../app/shortcuts';
import { MainMenu } from '../../components/MainMenu';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { useSidebar } from '../../layouts/sidebarStore';
import { dragRegion } from '../../layouts/windowChrome';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Input } from '../../shared/ui/input';
import { useGroups } from '../../stores/groups';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { ALL_SERVERS, useUi, type ServersScope, type View } from '../../stores/ui';
import {
  connectServer,
  groupMenu,
  moveServers,
  removeGroup,
  removeServers,
  removeTunnel,
  reorderGroup,
  serverMenu,
  startTunnel,
  tunnelActive,
  tunnelMenu,
  useServerSessionStates,
} from '../connections/commands';
import { editGroup, editProfile, editTunnel } from '../connections/editors';
import { recentConnections, useHistory } from '../connections/history';
import { clearHistory } from '../connections/HistoryPanel';
import { serversIn } from '../servers/scope';
import { SidebarTree, type RowAdd, type SelectHow } from './SidebarTree';
import { buildTree, groupKey, rowProfile, sectionKey, type SidebarRow } from './tree';

/** Closed sections and groups (`sec:…`, `group:…`), kept between runs. */
const COLLAPSED_KEY = 'jafari-terminal.sidebar.closedNodes';
const RECENT_LIMIT = 5;

const fail = (e: unknown) => toast.error(describeError(e));

/** Runs a registry action by id (the same command as the menus and the palette). */
function run(id: string) {
  const def = actionById(id);
  if (def) void runAction(def.action);
}

/** A registry action's chord, written for people; null when unbound. */
function chordText(id: string): string | null {
  const c = chordFor(id);
  return c ? formatChord(c) : null;
}

/** The app's version, asked once per run (the footer shows it). */
let knownVersion: string | null = null;

function useAppVersion(): string | null {
  const [version, setVersion] = useState(knownVersion);
  useEffect(() => {
    if (knownVersion) return;
    let live = true;
    api.appInfo().then(
      (info) => {
        if (typeof info?.version !== 'string') return;
        knownVersion = info.version;
        if (live) setVersion(info.version);
      },
      () => {
        // No version line then; About has the details.
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return version;
}

function readClosed(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeClosed(keys: ReadonlySet<string>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch {
    // Storage unavailable: folders stay as they are for this run only.
  }
}

/** The row standing for what the main area shows. */
function currentKey(view: View, scope: ServersScope): string | null {
  switch (view) {
    case 'terminals':
      return 'nav:terminals';
    case 'servers':
      if (scope.type === 'favorites') return sectionKey('favorites');
      if (scope.type === 'group') return groupKey(scope.id);
      return 'nav:servers';
    case 'tunnels':
      return sectionKey('tunnels');
    case 'history':
      return sectionKey('recent');
    // ── s7c: automation nav row ──
    case 'automation':
      return 'nav:automation';
    // ── end s7c ──
    default:
      return null;
  }
}

/** What a row opens in the main area, if anything. */
function destination(row: SidebarRow): { view: View; scope?: ServersScope } | null {
  const n = row.node;
  switch (n.kind) {
    case 'nav':
      return n.target === 'servers' ? { view: 'servers', scope: ALL_SERVERS } : { view: n.target };
    case 'group':
      return { view: 'servers', scope: { type: 'group', id: n.group.id } };
    case 'section':
      switch (n.section) {
        case 'favorites':
          return { view: 'servers', scope: { type: 'favorites' } };
        case 'groups':
          return { view: 'servers', scope: ALL_SERVERS };
        case 'tunnels':
          return { view: 'tunnels' };
        case 'recent':
          return { view: 'history' };
      }
      return null;
    default:
      return null;
  }
}

function go(to: { view: View; scope?: ServersScope }) {
  const ui = useUi.getState();
  if (to.view === 'servers') ui.openServers(to.scope);
  else ui.setView(to.view);
}

/** A server picked in the sidebar is the servers view's selection too. */
function pickServer(id: string) {
  const ui = useUi.getState();
  const inScope = serversIn(useProfiles.getState().profiles, ui.serversScope).some(
    (p) => p.id === id,
  );
  if (!inScope && ui.view === 'servers') useUi.setState({ serversScope: ALL_SERVERS });
  ui.selectServers([id], id);
}

/** The integrated title bar (ADR-0019) as the sidebar header takes part in it. */
export interface SidebarChrome {
  /** Drawn first in the header, at the window's top-left corner (`WindowCorner`). */
  corner?: ReactNode;
  /** The header's empty parts drag the window; a double click maximizes it. */
  drag: boolean;
  /** Right click on the header's empty parts: the window menu. */
  onContextMenu?: (e: MouseEvent) => void;
}

/**
 * The window's sidebar: a source list of objects (Apple HIG «Sidebars»),
 * always shown. Header (`--h-lg`, in line with the tab row): the logo, the
 * name and the «≡» menu on Windows/Linux (macOS keeps the menus in its menu
 * bar); with the integrated title bar it starts with the window's corner and
 * drags the window. Then a filter for servers and tunnels (Ctrl+K / ⌘K focuses
 * it), the tree, and a footer (`--h-sm`, in line with the status bar):
 * Настройки and the version. A click opens what a row stands for (a group
 * lists its servers, Туннели the tunnels…); a server is only selected — the
 * inspector shows it when the servers view is open — and connects on Enter
 * or a double click. Folders and sections stay open or closed between runs.
 *
 * The header fits at the narrowest width (220 px) without truncating the
 * name — macOS, with the traffic lights and no «≡»: 68 (lights) + 12 + 16
 * (logo) + 8 + ~96 (name, 14 px semibold) + 12 = ~212 px; Windows/Linux:
 * 12 + 16 + 8 + ~96 + 8 + 32 («≡») + 12 = ~184 px. Window buttons a Linux
 * desktop puts on the left widen the sidebar's minimum (`cornerButtonsWidth`).
 */
export function Sidebar({ chrome }: { chrome?: SidebarChrome }) {
  const profiles = useProfiles((s) => s.profiles);
  const groups = useGroups((s) => s.groups);
  const tunnels = useTunnels((s) => s.tunnels);
  const statuses = useTunnels((s) => s.statuses);
  const history = useHistory((s) => s.rows);
  const view = useUi((s) => s.view);
  const scope = useUi((s) => s.serversScope);
  const sessionStates = useServerSessionStates();
  const [filter, setFilter] = useState('');
  const [closed, setClosed] = useState(readClosed);
  // A row picked in the tree, with the place the main area showed right after
  // the pick: it stays lit only while the main area stays there.
  const [pick, setPick] = useState<{ key: string; at: string | null } | null>(null);
  const treeBox = useRef<HTMLDivElement>(null);
  const filterField = useRef<HTMLInputElement>(null);
  // Where Ctrl+K came from: Esc in the filter goes back there.
  const returnTo = useRef<HTMLElement | null>(null);
  const version = useAppVersion();
  // Integrated title bar (ADR-0019): the header's empty parts drag the window too.
  const drag = dragRegion(chrome?.drag ?? false);
  // The chords in the hints follow the bindings.
  useBindings();

  // Ctrl+K (⌘K): the filter, its text selected to type over.
  useEffect(
    () =>
      useUi.subscribe((s, prev) => {
        if (s.filterRequest === prev.filterRequest) return;
        const field = filterField.current;
        if (!field) return;
        const from = document.activeElement;
        if (from !== field) returnTo.current = from instanceof HTMLElement ? from : null;
        field.focus();
        field.select();
      }),
    [],
  );

  useEffect(() => {
    useTunnels.getState().load().catch(fail);
  }, []);
  // History changes when a connection starts or ends: reload НЕДАВНИЕ then.
  const sshKey = useSessions((s) =>
    Object.values(s.sessions)
      .filter((x) => x.kind.type === 'ssh')
      .map((x) => `${x.id}:${x.state === 'connected' ? 1 : 0}`)
      .sort()
      .join(),
  );
  useEffect(() => {
    useHistory
      .getState()
      .load()
      .catch(() => {
        // НЕДАВНИЕ is a convenience: the history view reports its own errors.
      });
  }, [sshKey]);

  const tunnelStates = useMemo(() => {
    const out: Record<string, TunnelState> = {};
    for (const [id, s] of Object.entries(statuses)) out[id] = s.state;
    return out;
  }, [statuses]);
  const recent = useMemo(
    () => recentConnections(history ?? [], profiles, RECENT_LIMIT),
    [history, profiles],
  );
  const rows = useMemo(
    () =>
      buildTree({
        profiles,
        groups,
        tunnels,
        recent,
        sessionStates,
        tunnelStates,
        collapsed: closed,
        filter,
      }),
    [profiles, groups, tunnels, recent, sessionStates, tunnelStates, closed, filter],
  );

  const toggle = (row: SidebarRow, expanded: boolean) =>
    setClosed((old) => {
      const next = new Set(old);
      if (expanded) next.delete(row.key);
      else next.add(row.key);
      writeClosed(next);
      return next;
    });

  const setAllGroups = (expanded: boolean) =>
    setClosed((old) => {
      const next = new Set(old);
      for (const g of groups) {
        if (expanded) next.delete(groupKey(g.id));
        else next.add(groupKey(g.id));
      }
      writeClosed(next);
      return next;
    });

  /** What the main area shows, as a row key (null while filtering). */
  const here = () => {
    const ui = useUi.getState();
    return filter ? null : currentKey(ui.view, ui.serversScope);
  };

  /** What picking a row does in the main area. */
  const follow = (row: SidebarRow, how: SelectHow) => {
    const p = rowProfile(row);
    if (p) return pickServer(p.id);
    if (row.node.kind === 'tunnel') return useUi.getState().selectTunnel(row.node.tunnel.id);
    // «Добавить туннель» is a button: a click runs it, the arrows pass by.
    if (row.node.kind === 'add') return how === 'click' ? run('create.tunnel') : undefined;
    const to = destination(row);
    if (!to) return;
    // Arrows only follow within the view already shown (a group's servers
    // while the servers are listed); a click goes there.
    if (how === 'click' || to.view === useUi.getState().view) go(to);
  };

  const select = (row: SidebarRow, how: SelectHow) => {
    follow(row, how);
    // After the move it made: a click on a group shows the group, and so on.
    setPick({ key: row.key, at: here() });
  };

  const activate = (row: SidebarRow) => {
    const p = rowProfile(row);
    if (p) {
      void connectServer(p.id);
      return;
    }
    if (row.node.kind === 'add') return run('create.tunnel');
    if (row.node.kind === 'tunnel') {
      const t = row.node.tunnel;
      useUi.getState().selectTunnel(t.id);
      if (!tunnelActive(t.id)) void startTunnel(t);
      else go({ view: 'tunnels' });
      return;
    }
    const to = destination(row);
    if (to) go(to);
  };

  const remove = (row: SidebarRow) => {
    const n = row.node;
    if (n.kind === 'server') void removeServers([n.profile]);
    else if (n.kind === 'group') void removeGroup(n.group);
    else if (n.kind === 'tunnel') void removeTunnel(n.tunnel);
  };

  const menu = (row: SidebarRow | null): CtxItem[] => {
    const create: CtxItem[] = [
      { label: 'Добавить сервер…', action: () => editProfile('new') },
      { label: 'Новая группа…', action: () => editGroup('new') },
    ];
    if (!row) return [...create, { label: 'Новый туннель…', action: () => editTunnel('new') }];
    const n = row.node;
    const open = () => {
      const to = destination(row);
      if (to) go(to);
    };
    switch (n.kind) {
      case 'nav':
        // ── s7c: automation nav row ──
        if (n.target === 'automation') return [{ label: 'Открыть', action: open }];
        // ── end s7c ──
        return n.target === 'terminals'
          ? [{ label: 'Новый терминал', action: () => runAction({ type: 'newTerminal' }) }]
          : [{ label: 'Открыть', action: open }, 'separator', ...create];
      case 'server':
      case 'recent':
        return serverMenu(n.profile);
      case 'tunnel':
        return tunnelMenu(n.tunnel);
      case 'group':
        return groupMenu(n.group, open);
      case 'add':
        return [{ label: 'Новый туннель…', action: () => editTunnel('new') }];
      case 'section':
        switch (n.section) {
          case 'favorites':
            return [{ label: 'Открыть', action: open }];
          case 'groups':
            return [
              { label: 'Новая группа…', action: () => editGroup('new') },
              { label: 'Добавить сервер…', action: () => editProfile('new') },
              groups.length > 0 && 'separator',
              groups.length > 0 && {
                label: 'Развернуть все группы',
                action: () => setAllGroups(true),
              },
              groups.length > 0 && {
                label: 'Свернуть все группы',
                action: () => setAllGroups(false),
              },
            ];
          case 'tunnels':
            return [
              { label: 'Открыть', action: open },
              { label: 'Новый туннель…', action: () => editTunnel('new') },
            ];
          case 'recent':
            return [
              { label: 'Открыть историю', action: open },
              'separator',
              { label: 'Очистить историю…', action: () => clearHistory() },
            ];
        }
    }
    return [];
  };

  const moveGroup = (id: string, target: string, place: 'before' | 'after') => {
    const rest = groups.map((g) => g.id).filter((g) => g !== id);
    const at = rest.indexOf(target);
    if (at >= 0) void reorderGroup(id, at + (place === 'after' ? 1 : 0));
  };

  /** A section header's «+»: what the section lists, made new. */
  const addFor = (row: SidebarRow): RowAdd | null => {
    if (row.node.kind !== 'section') return null;
    const add = (id: string): RowAdd | null => {
      const def = actionById(id);
      return def ? { label: def.label, chord: chordText(id), run: () => run(id) } : null;
    };
    switch (row.node.section) {
      // Without groups the section lists servers («Серверы»): its «+» adds one.
      case 'groups':
        return add(groups.length > 0 ? 'create.group' : 'create.server');
      case 'tunnels':
        return add('create.tunnel');
      case 'recent':
        return add('connect');
      // Favourites are marked on a server (its menu), not created.
      case 'favorites':
        return null;
    }
  };

  const focusTree = () => treeBox.current?.querySelector<HTMLElement>('[role="tree"]')?.focus();

  const onFilterKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // Clears and leaves: back to where Ctrl+K came from, if it is still there.
      e.preventDefault();
      e.stopPropagation();
      setFilter('');
      const back = returnTo.current;
      returnTo.current = null;
      if (back?.isConnected) back.focus();
      else e.currentTarget.blur();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      focusTree();
      // After the focus (which picks the current place): the first match.
      const first = rows.find((r) => r.node.kind !== 'section') ?? rows[0];
      if (first) select(first, 'move');
    }
  };

  const current = filter ? null : currentKey(view, scope);
  // The main area went somewhere else (a tab, a hotkey, the last tab closed):
  // the highlight follows it, an older pick in the tree does not stay lit.
  const selected = pick && pick.at === current ? pick.key : null;

  const filterChord = chordFor('focusFilter');
  const settingsChord = chordText('settings');

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        data-slot="sidebar-header"
        className="flex h-(--h-lg) shrink-0 items-stretch border-b border-border select-none"
        onContextMenu={chrome?.onContextMenu}
        {...drag}
      >
        {chrome?.corner}
        <div className="flex min-w-0 flex-1 items-center gap-2 px-(--pad-x)" {...drag}>
          <img src="/icon.png" alt="" className="size-4 shrink-0" draggable={false} {...drag} />
          {/* Never truncated: the header is laid out to fit it (see above). */}
          <span className="flex-1 text-sm font-semibold tracking-tight whitespace-nowrap" {...drag}>
            Jafari Terminal
          </span>
          <button
            type="button"
            aria-label={t('sidebar.collapse')}
            title={t('sidebar.collapse')}
            onClick={() => useSidebar.getState().toggle()}
            className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <PanelLeftClose size={16} />
          </button>
          {/* Windows/Linux have no menu bar: «≡» opens the same menus. */}
          {!isMac && <MainMenu className="size-8 rounded-md" />}
        </div>
      </div>
      <div className="shrink-0 px-(--pad-x) py-2">
        <div className="relative">
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 grid aspect-square place-items-center text-muted-foreground"
          >
            <Search className="size-4" />
          </span>
          <Input
            ref={filterField}
            type="search"
            size="md"
            aria-label="Фильтр серверов и туннелей"
            aria-keyshortcuts={filterChord ? ariaChord(filterChord) : undefined}
            placeholder="Фильтр"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={onFilterKey}
            className={cn(
              'h-(--h-md) rounded-md pl-(--h-md)',
              filterChord && !filter ? 'pr-16' : 'pr-2',
            )}
          />
          {/* The hint gives way to the field's own clear button once there is text. */}
          {filterChord && !filter && (
            <kbd
              aria-hidden
              className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 font-sans text-xs text-muted-foreground"
            >
              {formatChord(filterChord)}
            </kbd>
          )}
        </div>
      </div>
      <div ref={treeBox} className="min-h-0 flex-1 overflow-y-auto">
        <SidebarTree
          label="Серверы и туннели"
          rows={rows}
          selected={selected}
          current={current}
          onLeave={() => setPick(null)}
          onSelect={select}
          onActivate={activate}
          onToggle={toggle}
          menu={menu}
          onDelete={remove}
          onMoveServers={(ids, groupId) => void moveServers(ids, groupId)}
          onMoveGroup={moveGroup}
          addFor={addFor}
          empty={
            <p className="px-(--pad-x) py-4 text-center text-sm text-muted-foreground">
              Ничего не найдено
            </p>
          }
        />
      </div>
      <div
        data-slot="sidebar-footer"
        className="flex h-(--h-sm) shrink-0 items-center justify-between gap-2 border-t border-border px-(--pad-x) text-xs text-muted-foreground"
      >
        <button
          type="button"
          title={settingsChord ? `Настройки (${settingsChord})` : 'Настройки'}
          onClick={() => run('settings')}
          className="flex h-full items-center gap-2 rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Settings className="size-4 shrink-0" aria-hidden />
          Настройки
        </button>
        {version && (
          <span className="tabular-nums" title={`Версия ${version}`}>
            v{version}
          </span>
        )}
      </div>
    </div>
  );
}
