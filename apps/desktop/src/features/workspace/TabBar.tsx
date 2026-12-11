import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  Cable,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Globe,
  House,
  Loader2,
  MoreHorizontal,
  Pin,
  Plus,
  Server,
  SquareTerminal,
  Star,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import {
  belowElement,
  openContextMenuFromKey,
  openContextMenuFromPointer,
  showContextMenu,
  usePageMenu,
  type CtxItem,
} from '../../app/contextMenu';
import { SHORTCUT_LABELS, useBindings } from '../../app/shortcuts';
import {
  canMoveToNewWindow,
  carriesTab,
  draggedTab,
  droppedOutside,
  moveTabToNewWindow,
  moveTabToWindow,
  requestTab,
  TAB_DRAG_TYPE,
  tabDragData,
  useMainWindows,
  watchDragOut,
  windowMenuLabel,
} from '../../app/windows';
import { cn } from '../../shared/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../shared/ui/tooltip';
import { MenuButton, type MenuEntry } from '../../components/Menu';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { dragRegion, useIntegratedChrome, useTitleBarDrag } from '../../layouts/windowChrome';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { useFiles, type SftpView } from '../../stores/files';
import { toggleLogging } from '../terminal/logging';
import { GROUP_COLORS } from '../connections/GroupDialog';
import { connectSftp, liveSessionsOf, openSftpTab } from '../files/openSftp';
import {
  isTerminal,
  leaves,
  tabPanes,
  type Pane,
  type SftpTab,
  type TabState,
  type TerminalTab,
} from './layout';
import { useProfileGroup } from './serverGroup';
import { tabTitle } from './titles';
import { WorkspaceMenu } from './WorkspaceMenu';
import { EnvironmentBadge } from '../server/environment';
import { sftpBlocked } from '../team/gateway';
import { isTeamProfileId, teamServerOf } from '../team/ids';
import { canPrepareServers, openPrepare } from '../team/prepare';
import { teamEnvironmentOf } from '../team/titles';
import { useTeam } from '../../stores/team';
import { activeOn, useOperations } from '../server/operations';
import { tabMode } from '../server/mode';
import { t } from '../../shared/i18n';

const STATE_DOT: Record<string, string> = {
  connected: 'bg-success',
  connecting: 'bg-warning',
  reconnecting: 'bg-warning',
  disconnected: 'bg-muted-foreground/50',
  error: 'bg-destructive',
  closing: 'bg-muted-foreground/50',
  idle: 'bg-muted-foreground/50',
};

/** Names for the tab colours (a native menu shows text, not swatches). */
const COLOR_NAMES: Record<string, string> = {
  '#ef4444': 'Красный',
  '#f59e0b': 'Оранжевый',
  '#34d399': 'Зелёный',
  '#22d3ee': 'Бирюзовый',
  '#38bdf8': 'Голубой',
  '#6366f1': 'Синий',
  '#a78bfa': 'Фиолетовый',
  '#f472b6': 'Розовый',
  '#cbd5e1': 'Серый',
};

/** Closes several tabs; asks first when that ends more than one tab's sessions. */
async function closeTabs(tabs: TabState[], title: string) {
  if (tabs.length > 1) {
    const ok = await confirmDestructive({
      title,
      message: 'Сессии в этих вкладках будут завершены. Закреплённые вкладки останутся.',
      action: 'Закрыть',
    }).catch((e: unknown) => {
      toast.error(describeError(e));
      return false;
    });
    if (!ok) return;
  }
  const { closeTab } = useLayout.getState();
  await Promise.all(tabs.map((t) => closeTab(t.id)));
}

type Store = ReturnType<typeof useLayout.getState>;

/**
 * The tab's context menu (right click, Shift+F10, the Menu key, the «…» button),
 * built from the current state when it opens.
 */
function tabMenu(tabId: string, startRename: (tabId: string) => void): CtxItem[] {
  const store = useLayout.getState();
  const { layout } = store;
  const index = layout.tabs.findIndex((t) => t.id === tabId);
  const tab = layout.tabs[index];
  if (!tab) return [];
  const closableOthers = layout.tabs.filter((t) => t.id !== tab.id && !t.pinned);
  const closableRight = layout.tabs.slice(index + 1).filter((t) => !t.pinned);

  return [
    { label: 'Переименовать', action: () => startRename(tab.id) },
    { label: tab.pinned ? 'Открепить' : 'Закрепить', action: () => store.togglePin(tab.id) },
    {
      label: 'Цвет',
      items: [null, ...GROUP_COLORS].map((c) => ({
        label: c ? (COLOR_NAMES[c] ?? c) : 'Без цвета',
        checked: tab.color === c,
        action: () => store.setTabColor(tab.id, c),
      })),
    },
    'separator',
    ...(tab.kind === 'sftp' ? sftpItems(store, tab) : terminalItems(store, tab)),
    'separator',
    { label: 'Закрыть', action: () => store.closeTab(tab.id) },
    closableOthers.length > 0 && {
      label: 'Закрыть другие',
      action: () => closeTabs(closableOthers, `Закрыть другие вкладки (${closableOthers.length})?`),
    },
    closableRight.length > 0 && {
      label: 'Закрыть вкладки справа',
      action: () => closeTabs(closableRight, `Закрыть вкладки справа (${closableRight.length})?`),
    },
  ];
}

function terminalItems(store: Store, tab: TerminalTab): CtxItem[] {
  const { layout } = store;
  const pane = layout.panes[tab.activePane];
  const spec = pane?.spec;
  const session = pane?.sessionId ? useSessions.getState().sessions[pane.sessionId] : undefined;
  const ssh = session?.kind.type === 'ssh' ? session : undefined;
  const targets = layout.tabs.filter((t): t is TerminalTab => isTerminal(t) && t.id !== tab.id);
  const canDuplicate =
    spec?.type === 'local' ||
    (spec?.type === 'ssh' &&
      (isTeamProfileId(spec.profileId) ||
        useProfiles.getState().profiles.some((p) => p.id === spec.profileId)));
  return [
    canDuplicate && spec && { label: 'Дублировать', action: () => store.newTab(spec) },
    pane &&
      !pane.sessionId &&
      !store.starting[pane.id] && {
        label: spec?.type === 'ssh' ? 'Подключить' : 'Запустить',
        action: () => store.startPane(pane.id),
      },
    ssh &&
      (ssh.state === 'disconnected' || ssh.state === 'error') && {
        label: 'Переподключить',
        action: () => useSessions.getState().reconnect(ssh.id),
      },
    // Not offered where the team's gateway does not let files through.
    ssh?.state === 'connected' &&
      !sftpBlocked(ssh) && {
        label: 'Открыть SFTP',
        action: () => openSftpTab({ sessionId: ssh.id }),
      },
    // Server Workspace modes (ТЗ §28): the classic terminal has no section bar,
    // so its way back is here. The SSH connection is not touched.
    ssh && {
      label: tabMode(tab) === 'classic' ? t('mode.visual') : t('mode.classic'),
      action: () =>
        store.setServerView(
          tab.id,
          tabMode(tab) === 'classic'
            ? { mode: 'visual' }
            : { mode: 'classic', section: 'terminal' },
        ),
    },
    // «Подготовить сервер» (team owner/administrator): over a connected session of a
    // personal profile — never over a team session, which depends on those files.
    ssh?.state === 'connected' &&
      !teamServerOf(ssh) &&
      canPrepareServers() && {
        label: t('team.prepare.menu'),
        action: () => openPrepare({ sessionId: ssh.id }),
      },
    session && {
      label: session.logging ? 'Остановить запись лога' : 'Записывать лог сессии…',
      action: () => toggleLogging(session.id),
    },
    leaves(tab.root).length > 1 && {
      label: 'Активную панель — в новую вкладку',
      action: () => store.movePaneToNewTab(tab.activePane),
    },
    targets.length > 0 && {
      label: 'Активную панель — во вкладку',
      items: targets.map((o) => ({
        label: `«${tabTitle(layout, o)}»`,
        action: () => store.movePaneToTab(tab.activePane, o.id),
      })),
    },
    // Several windows (app/windows.ts): the sessions go along, still running.
    canMoveToNewWindow(tab.id) && {
      label: 'Переместить в новое окно',
      action: () => moveTabToNewWindow(tab.id),
    },
    ...moveToWindowItem(tab.id),
  ];
}

/** «Переместить в окно ▸ …» when other main windows are open. */
function moveToWindowItem(tabId: string): CtxItem[] {
  const { others } = useMainWindows.getState();
  if (others.length === 0) return [];
  return [
    {
      label: 'Переместить в окно',
      items: others.map((w) => ({
        label: windowMenuLabel(w, others),
        action: () => moveTabToWindow(tabId, w.label),
      })),
    },
  ];
}

function sftpItems(store: Store, tab: SftpTab): CtxItem[] {
  const view = useFiles.getState().views[tab.id];
  // The terminal pane running the SSH session this tab rides on.
  const host = tab.sessionId
    ? Object.values(store.layout.panes).find((p) => p.sessionId === tab.sessionId)
    : undefined;
  return [
    {
      label: 'Дублировать',
      action: () => void store.addSftpTab({ profileId: tab.profileId, sessionId: tab.sessionId }),
    },
    !tab.sessionId &&
      liveSessionsOf(tab.profileId).length === 0 && {
        label: 'Подключить',
        action: () => connectSftp(tab.profileId, tab.id),
      },
    view?.disconnected && {
      label: 'Переоткрыть SFTP',
      action: () => useFiles.getState().reopen(tab.id),
    },
    host && { label: 'Перейти к терминалу сервера', action: () => store.focusPane(host.id) },
  ];
}

/** The tab's status dot: its session's state, or for SFTP the channel's. */
function dotClass(tab: TabState, session: { state: string } | undefined, view?: SftpView): string {
  if (tab.kind === 'sftp') {
    if (view?.disconnected || view?.error) return 'bg-destructive';
    if (view?.browser) return 'bg-success';
    if (view?.opening) return 'bg-warning';
  }
  return session
    ? (STATE_DOT[session.state] ?? 'bg-muted-foreground/50')
    : 'bg-muted-foreground/50';
}

/**
 * What a tab runs, shown by its first icon. Tunnels have no tabs (they run
 * from the sidebar and the Туннели view); their icon is listed so the scheme
 * stays one when they get one.
 */
type TabType = 'ssh' | 'sftp' | 'tunnel' | 'local';

const TYPE_ICON: Record<TabType, LucideIcon> = {
  ssh: Server,
  sftp: FolderOpen,
  tunnel: Cable,
  local: SquareTerminal,
};

function tabType(tab: TabState, pane: Pane | undefined, session: SessionInfo | undefined): TabType {
  if (tab.kind === 'sftp') return 'sftp';
  return session?.kind.type === 'ssh' || pane?.spec.type === 'ssh' ? 'ssh' : 'local';
}

/** The server behind a tab (its group colours the active stripe), or null for a local shell. */
function tabProfile(
  tab: TabState,
  pane: Pane | undefined,
  session: SessionInfo | undefined,
): string | null {
  if (tab.kind === 'sftp') return tab.profileId;
  if (session?.kind.type === 'ssh') return session.kind.profileId;
  return pane?.spec.type === 'ssh' ? pane.spec.profileId : null;
}

/**
 * The bar is `bg-sidebar`; the selected tab is a step lighter in both themes
 * and carries the blue accent line (`TabStripe`).
 */
const SELECTED = 'bg-background text-foreground dark:bg-muted';
const UNSELECTED = 'text-muted-foreground hover:bg-accent hover:text-foreground';
/** A small square button of the row (scroll arrows, the tab list, «+»). */
const ROW_BUTTON =
  'grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-expanded:bg-accent disabled:pointer-events-none disabled:opacity-40';
/** How far one press of a scroll arrow moves the row, px (about one tab). */
const SCROLL_STEP = 200;

const TAB_KEYS = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];

/**
 * WAI-ARIA tabs, manual activation: arrows, Home and End move focus along the
 * row, Домой included (Enter/Space activate, in each tab).
 */
function moveTabFocus(e: KeyboardEvent<HTMLElement>) {
  if (!TAB_KEYS.includes(e.key)) return;
  e.preventDefault();
  const list = e.currentTarget.closest('[role="tablist"]');
  const tabs = [...(list?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
  const n = tabs.length;
  const i = tabs.indexOf(e.currentTarget);
  const next =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? n - 1
        : (i + (e.key === 'ArrowRight' ? 1 : -1) + n) % n;
  tabs[next]?.focus();
}

/**
 * The session tabs. With the system title bar they head the main area
 * (`place="view"`); with the integrated one (ADR-0019) they are the window's
 * title row (`place="titlebar"`) — the shell renders both places in every
 * view, one of them renders the row, the other nothing.
 */
export function TabBar({ place = 'view' }: { place?: 'view' | 'titlebar' }) {
  const integrated = useIntegratedChrome();
  if ((place === 'titlebar') !== integrated) return null;
  return <TabStrip inTitleBar={place === 'titlebar'} />;
}

/** A tab or a new one is chosen: the terminals view shows it (the title row is in every view). */
function showTerminals() {
  const ui = useUi.getState();
  // Not a write when it is shown already: the macOS menu rebuilds on every change.
  if (ui.view !== 'terminals') ui.setView('terminals');
}

function showHome() {
  const ui = useUi.getState();
  if (ui.view !== 'home') ui.setView('home');
}

function TabStrip({ inTitleBar }: { inTitleBar: boolean }) {
  const layout = useLayout((s) => s.layout);
  const store = useLayout();
  const sessions = useSessions((s) => s.sessions);
  useSessions((s) => s.remoteTitles); // re-render on title changes
  const views = useFiles((s) => s.views);
  const profiles = useProfiles((s) => s.profiles);
  // Team mode: a team server's environment badge comes from the catalog.
  const teamCatalog = useTeam((s) => s.catalog);
  const operations = useOperations((s) => s.byId);
  const view = useUi((s) => s.view);
  // The row is on screen in every view: a session tab is the selected one
  // only while the terminals view shows it, Домой while the home page is up.
  const shown = view === 'terminals';
  // No tooltip over an open menu (Windows draws menus in the page).
  const menuOpen = usePageMenu((s) => s.menu !== null);
  // Empty parts of the title row drag the window (tabs and buttons never do;
  // nothing does in full screen).
  const drag = dragRegion(useTitleBarDrag());
  // Tooltips show the current shortcut bindings.
  useBindings();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [shells, setShells] = useState<{ id: string; name: string }[]>([]);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.shellsList().then(setShells, () => setShells([]));
  }, []);
  // Ctrl+Shift+R renames the active tab.
  useEffect(
    () =>
      useUi.subscribe((s, prev) => {
        const active = useLayout.getState().layout.activeTab;
        if (s.renameRequest !== prev.renameRequest && active) setRenaming(active);
      }),
    [],
  );
  // The active tab scrolls into view when the row overflows.
  useEffect(() => {
    const id = shown ? layout.activeTab : null;
    if (!id || !scroller.current) return;
    const el = [...scroller.current.children].find(
      (c) => c instanceof HTMLElement && c.dataset.tabId === id,
    );
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [layout.activeTab, shown]);

  // Many tabs (ТЗ §7): they shrink to their minimum, then the row itself
  // scrolls — the wheel, or the arrows at its ends, shown only while it
  // overflows. Each arrow is off at its own end.
  const [edges, setEdges] = useState({ start: false, end: false });
  const measureEdges = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((old) => (old.start === start && old.end === end ? old : { start, end }));
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measureEdges();
    // No ResizeObserver (jsdom in tests): no arrows.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measureEdges);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureEdges, layout.tabs.length]);
  const overflowing = edges.start || edges.end;
  const scrollBy = (dir: 1 | -1) =>
    scroller.current?.scrollBy({ left: dir * SCROLL_STEP, behavior: 'smooth' });

  /** «Все вкладки»: every open tab with its state; a pick shows it. */
  const tabListItems = (): MenuEntry[] => {
    const now = useLayout.getState().layout;
    const sessionsNow = useSessions.getState().sessions;
    const viewsNow = useFiles.getState().views;
    const onTerminals = useUi.getState().view === 'terminals';
    return now.tabs.map((tab) => {
      const pane = isTerminal(tab) ? now.panes[tab.activePane] : undefined;
      const sid = tab.kind === 'sftp' ? tab.sessionId : pane?.sessionId;
      const session = sid ? sessionsNow[sid] : undefined;
      const current = onTerminals && tab.id === now.activeTab;
      return {
        label: tabTitle(now, tab),
        hint: current ? t('ui3.layout.tabs.current') : undefined,
        icon: (
          <span aria-hidden className="grid size-4 shrink-0 place-items-center">
            <span className={cn('size-2 rounded-full', dotClass(tab, session, viewsNow[tab.id]))} />
          </span>
        ),
        onSelect: () => {
          showTerminals();
          useLayout.getState().activateTab(tab.id);
        },
      };
    });
  };

  const favorites = profiles.filter((p) => p.favorite);
  const newTabItems = (): MenuEntry[] => [
    { heading: 'Локальный терминал' },
    ...shells.map((s) => ({
      label: s.name,
      icon: <SquareTerminal size={16} />,
      onSelect: () => {
        showTerminals();
        void store.newTab({ type: 'local', shellId: s.id });
      },
    })),
    ...(favorites.length
      ? [
          'separator' as const,
          { heading: 'Избранные серверы' },
          ...favorites.map((p) => ({
            label: p.name,
            hint: `${p.username}@${p.host}`,
            icon: <Star size={16} />,
            onSelect: () => {
              showTerminals();
              void store.newTab({ type: 'ssh', profileId: p.id });
            },
          })),
        ]
      : []),
    'separator',
    {
      label: 'Все серверы…',
      icon: <Globe size={16} />,
      onSelect: () => useUi.getState().setView('servers'),
    },
  ];

  const menuFor = (tabId: string) => () => tabMenu(tabId, setRenaming);
  // While one of our tabs is dragged: did the pointer leave the window?
  const dragOut = useRef<ReturnType<typeof watchDragOut> | null>(null);
  useEffect(() => () => dragOut.current?.stop(), []);
  /** A tab of another Jafari Terminal window is dragged over this tab bar: accept it. */
  const acceptForeign = (e: DragEvent) => {
    if (dragging || !carriesTab(e.dataTransfer)) return false;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    return true;
  };
  /** A tab of another window dropped here, at `index` (the end by default). */
  const dropForeign = (e: DragEvent, index?: number) => {
    const from = draggedTab(e.dataTransfer);
    if (!from) return false;
    e.preventDefault();
    void requestTab(from, index);
    return true;
  };
  const closeLabel =
    SHORTCUT_LABELS.closeTab === '—' ? 'Закрыть' : `Закрыть (${SHORTCUT_LABELS.closeTab})`;

  return (
    <div
      className={
        inTitleBar
          ? 'flex h-full min-w-0 flex-1 items-stretch'
          : 'flex h-(--h-header) shrink-0 items-stretch border-b border-border bg-sidebar'
      }
      {...drag}
    >
      <div
        role="tablist"
        aria-label="Вкладки"
        className="flex min-w-0 flex-1 items-stretch"
        {...drag}
      >
        <HomeTab
          selected={view === 'home'}
          // Roving focus: Домой takes it while shown, or when there is no tab.
          focusable={view === 'home' || !layout.activeTab}
          menuOpen={menuOpen}
        />
        <span aria-hidden className="h-6 w-px shrink-0 self-center bg-border" />
        {overflowing && (
          // For the mouse: the keyboard moves along the tabs with the arrows.
          <span className="flex shrink-0 items-center px-0.5">
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('ui3.layout.tabs.scrollStart')}
              title={t('ui3.layout.tabs.scrollStart')}
              disabled={!edges.start}
              onClick={() => scrollBy(-1)}
              className={ROW_BUTTON}
            >
              <ChevronLeft className="size-(--icon)" aria-hidden />
            </button>
          </span>
        )}
        <div
          ref={scroller}
          className="flex min-w-0 flex-1 items-stretch overflow-x-auto [&::-webkit-scrollbar]:hidden"
          onScroll={measureEdges}
          // A plain wheel scrolls the overflowing row sideways.
          onWheel={(e) => {
            const el = e.currentTarget;
            if (e.deltaX === 0 && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
          }}
          // A tab from another window dropped past the last tab goes to the end.
          onDragOver={(e) => {
            if (e.target === e.currentTarget) acceptForeign(e);
          }}
          onDrop={(e) => {
            if (e.target === e.currentTarget && !dragging) dropForeign(e);
          }}
          {...drag}
        >
          {layout.tabs.map((tab, index) => {
            const current = tab.id === layout.activeTab;
            const active = current && shown;
            const pane = isTerminal(tab) ? layout.panes[tab.activePane] : undefined;
            const sid = tab.kind === 'sftp' ? tab.sessionId : pane?.sessionId;
            const session = sid ? sessions[sid] : undefined;
            const title = tabTitle(layout, tab);
            const ids = tabPanes(tab);
            const TypeIcon = TYPE_ICON[tabType(tab, pane, session)];
            const logging = ids.some((p) => {
              const paneSession = layout.panes[p]?.sessionId;
              return paneSession ? !!sessions[paneSession]?.logging : false;
            });
            const tabSessions = ids
              .map((p) => layout.panes[p]?.sessionId)
              .filter((x): x is string => !!x);
            if (tab.kind === 'sftp' && tab.sessionId) tabSessions.push(tab.sessionId);
            const busy = activeOn(operations, tabSessions);
            const profileId = tabProfile(tab, pane, session);
            const environment = profileId
              ? (profiles.find((p) => p.id === profileId)?.environment ??
                teamEnvironmentOf(profileId, teamCatalog))
              : undefined;
            return (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                role="tab"
                aria-selected={active}
                aria-label={title}
                tabIndex={current && view !== 'home' ? 0 : -1}
                draggable={renaming !== tab.id}
                onDragStart={(e) => {
                  setDragging(tab.id);
                  e.dataTransfer.effectAllowed = 'move';
                  // Our own type: other Jafari Terminal windows take the tab, other apps
                  // ignore it (no text of it lands in an editor).
                  e.dataTransfer.setData(TAB_DRAG_TYPE, tabDragData(tab.id));
                  dragOut.current?.stop();
                  dragOut.current = watchDragOut();
                }}
                onDragOver={(e) => {
                  if (dragging) e.preventDefault();
                  else acceptForeign(e);
                }}
                onDrop={(e) => {
                  if (!dragging) {
                    dropForeign(e, index);
                    return;
                  }
                  e.preventDefault();
                  store.moveTab(dragging, index);
                  setDragging(null);
                }}
                onDragEnd={(e) => {
                  const left = dragOut.current?.left() ?? false;
                  dragOut.current?.stop();
                  dragOut.current = null;
                  setDragging(null);
                  // Nothing took it and it ended outside: a window of its own,
                  // under the pointer. Dropped on another Jafari Terminal tab bar, that
                  // window asks for it instead (dropEffect is then «move»).
                  if (
                    e.dataTransfer.dropEffect === 'none' &&
                    droppedOutside(e, left) &&
                    canMoveToNewWindow(tab.id)
                  )
                    void moveTabToNewWindow(tab.id, { atCursor: true });
                }}
                onClick={() => {
                  showTerminals();
                  store.activateTab(tab.id);
                }}
                onDoubleClick={() => setRenaming(tab.id)}
                // The middle button closes; its press would start autoscroll.
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button !== 1) return;
                  e.preventDefault();
                  if (!tab.pinned) void store.closeTab(tab.id);
                }}
                onContextMenu={(e) => openContextMenuFromPointer(e, menuFor(tab.id))}
                onKeyDown={(e) => {
                  // Keys typed into the rename field are not tab navigation.
                  if (e.target !== e.currentTarget) return;
                  if (openContextMenuFromKey(e, menuFor(tab.id), e.currentTarget)) return;
                  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
                  // Enter/Space activates (activating moves focus into the terminal).
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    showTerminals();
                    store.activateTab(tab.id);
                    return;
                  }
                  moveTabFocus(e);
                }}
                className={cn(
                  // 140–220 px: tabs shrink to the minimum, then the row scrolls.
                  'group relative flex h-full w-55 max-w-55 min-w-35 shrink cursor-default items-center gap-2 px-2 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  active ? SELECTED : UNSELECTED,
                  dragging === tab.id && 'opacity-50',
                )}
              >
                <TabTypeIcon icon={TypeIcon} profileId={profileId} />
                <span
                  aria-hidden
                  className={cn(
                    'size-2 shrink-0 rounded-full',
                    dotClass(tab, session, views[tab.id]),
                  )}
                />
                {renaming === tab.id ? (
                  <RenameInput
                    initial={tab.title ?? title}
                    onDone={(value) => {
                      if (value !== null) store.renameTab(tab.id, value);
                      setRenaming(null);
                    }}
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate" title={title}>
                    {title}
                  </span>
                )}
                <EnvironmentBadge env={environment} />
                {busy > 0 && (
                  <span
                    role="status"
                    aria-label={`${t('ops.tabBusy')}: ${busy}`}
                    title={`${t('ops.tabBusy')}: ${busy}`}
                    className="flex shrink-0 text-primary"
                  >
                    <Loader2 aria-hidden className="size-(--icon-sm) animate-spin" />
                  </span>
                )}
                {logging && (
                  <span
                    role="img"
                    aria-label="Идёт запись лога"
                    title="Идёт запись лога"
                    className="shrink-0 rounded-sm bg-destructive/15 px-1 text-xs font-semibold text-destructive"
                  >
                    REC
                  </span>
                )}
                {ids.length > 1 && (
                  <span className="shrink-0 rounded-sm bg-muted px-1 text-xs text-muted-foreground tabular-nums">
                    {ids.length}
                  </span>
                )}
                {/* Both buttons are for the mouse; the keyboard has Shift+F10 / the Menu key. */}
                <Tooltip open={menuOpen ? false : undefined}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`Меню вкладки «${title}»`}
                      aria-haspopup="menu"
                      onClick={(e) => {
                        e.stopPropagation();
                        const button = e.currentTarget;
                        void showContextMenu(menuFor(tab.id)(), belowElement(button), button);
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                      // Shown on hover only: the tab keeps its width, the title gives way.
                      className="hidden size-6 shrink-0 place-items-center rounded-sm text-muted-foreground group-hover:grid hover:bg-accent hover:text-foreground"
                    >
                      <MoreHorizontal size={16} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">Меню вкладки «{title}»</TooltipContent>
                </Tooltip>
                {/* The close slot is always there, so nothing moves when × shows;
                    a pinned tab (not closable from here) shows its pin in it. */}
                {tab.pinned ? (
                  <span
                    role="img"
                    aria-label="Закреплена"
                    title="Закреплена"
                    className="grid size-6 shrink-0 place-items-center text-primary"
                  >
                    <Pin size={16} />
                  </span>
                ) : (
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={`Закрыть «${title}»`}
                    title={closeLabel}
                    onClick={(e) => {
                      e.stopPropagation();
                      void store.closeTab(tab.id);
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                    className={cn(
                      'grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground',
                      // Always visible on the active tab, on hover or focus elsewhere.
                      active
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100',
                    )}
                  >
                    <X size={16} />
                  </button>
                )}
                <TabStripe color={tab.color} active={active} />
              </div>
            );
          })}
        </div>
        {overflowing && (
          <span className="flex shrink-0 items-center px-0.5">
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('ui3.layout.tabs.scrollEnd')}
              title={t('ui3.layout.tabs.scrollEnd')}
              disabled={!edges.end}
              onClick={() => scrollBy(1)}
              className={ROW_BUTTON}
            >
              <ChevronRight className="size-(--icon)" aria-hidden />
            </button>
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 px-1" {...drag}>
        {layout.tabs.length > 1 && (
          <MenuButton
            label={t('ui3.layout.tabs.all', { count: layout.tabs.length })}
            items={tabListItems}
            align="right"
            className={ROW_BUTTON}
          >
            <ChevronDown className="size-(--icon)" aria-hidden />
          </MenuButton>
        )}
        <MenuButton
          label={`Новая вкладка (${SHORTCUT_LABELS.newTerminal} — терминал по умолчанию)`}
          items={newTabItems}
          align="right"
          className={ROW_BUTTON}
        >
          <Plus className="size-(--icon)" />
        </MenuButton>
        <WorkspaceMenu />
      </div>
    </div>
  );
}

/**
 * The pinned Домой tab (features/home): first in the row, icon only, never
 * closed, dragged or dropped before.
 */
function HomeTab({
  selected,
  focusable,
  menuOpen,
}: {
  selected: boolean;
  focusable: boolean;
  menuOpen: boolean;
}) {
  const chord = SHORTCUT_LABELS.home;
  return (
    <Tooltip open={menuOpen ? false : undefined}>
      <TooltipTrigger asChild>
        <div
          role="tab"
          aria-selected={selected}
          aria-label="Домой"
          tabIndex={focusable ? 0 : -1}
          onClick={showHome}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              showHome();
              return;
            }
            moveTabFocus(e);
          }}
          className={cn(
            'relative grid h-full w-10 shrink-0 cursor-default place-items-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
            selected ? SELECTED : UNSELECTED,
          )}
        >
          <House size={16} aria-hidden />
          {selected && (
            <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent side="bottom">Домой{chord === '—' ? '' : ` · ${chord}`}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The tab's type icon (server, SFTP, local shell), in its server group's
 * colour when the group has one — the group stays visible on every tab,
 * while the accent line marks only the active one.
 */
function TabTypeIcon({ icon: Icon, profileId }: { icon: LucideIcon; profileId: string | null }) {
  const group = useProfileGroup(profileId);
  return (
    <Icon
      aria-hidden
      className="size-(--icon) shrink-0"
      style={group?.color ? { color: group.color } : undefined}
    />
  );
}

/**
 * The 2 px line under a tab (ТЗ §7): the active tab's is the blue accent
 * (a colour set on the tab by hand wins). An inactive tab keeps only a
 * colour set on it, faint, so tabs coloured by hand still tell apart.
 */
function TabStripe({ color, active }: { color: string | null; active: boolean }) {
  if (!active && !color) return null;
  return (
    <span
      aria-hidden
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-0 h-0.5',
        !active && 'opacity-40',
      )}
      style={{ background: color ?? 'var(--primary)' }}
    />
  );
}

function RenameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (value: string | null) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      aria-label="Название вкладки"
      value={value}
      maxLength={64}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') onDone(value);
        if (e.key === 'Escape') onDone(null);
      }}
      onBlur={() => onDone(value)}
      className="h-6 min-w-0 flex-1 rounded-sm border border-primary bg-muted px-1 text-sm text-foreground focus:outline-none"
    />
  );
}
