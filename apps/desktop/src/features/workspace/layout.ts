/**
 * Tabs and split panes as plain data, with pure update functions (easy to
 * test, easy to save). A terminal tab holds a tree of splits whose leaves are
 * panes; a pane runs one session — or waits for one (`sessionId: null`, e.g.
 * an SSH pane restored from a workspace that should not connect by itself).
 * An SFTP tab holds no panes: it browses files over an SSH session to a
 * profile — or waits for one (`sessionId: null`).
 */
import type {
  LayoutNode,
  PaneSpec,
  ServerView,
  SplitDirection,
  TabLayout,
  WorkspaceLayout,
} from '@jafari-terminal/shared-types';

export type PaneId = string;

export interface Pane {
  id: PaneId;
  spec: PaneSpec;
  sessionId: string | null;
}

export type Node =
  | { type: 'leaf'; paneId: PaneId }
  | { type: 'split'; direction: SplitDirection; sizes: number[]; children: Node[] };

interface TabBase {
  id: string;
  /** User-given title; `null` = derived (the active pane, «SFTP: <profile>»). */
  title: string | null;
  color: string | null;
  pinned: boolean;
}

export interface TerminalTab extends TabBase {
  kind: 'terminal';
  root: Node;
  activePane: PaneId;
  /**
   * Server Workspace state (features/server): the open section and the mode
   * while the tab shows a server. Absent = the terminal, visual mode.
   */
  server?: ServerView;
}

export interface SftpTab extends TabBase {
  kind: 'sftp';
  /** Server profile whose SSH connection carries the SFTP channel. */
  profileId: string;
  /** SSH session reused for SFTP; `null` until one is picked or connected. */
  sessionId: string | null;
}

export type TabState = TerminalTab | SftpTab;

/** Which SSH connection an SFTP tab rides on. */
export type SftpBinding = Pick<SftpTab, 'profileId' | 'sessionId'>;

export interface LayoutState {
  tabs: TabState[];
  activeTab: string | null;
  panes: Record<PaneId, Pane>;
}

export const EMPTY: LayoutState = { tabs: [], activeTab: null, panes: {} };
export const LAYOUT_VERSION = 1;
export const MAX_DEPTH = 4;
const MIN_SIZE = 0.1;

let counter = 0;
export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export function leaves(node: Node): PaneId[] {
  return node.type === 'leaf' ? [node.paneId] : node.children.flatMap(leaves);
}

function depth(node: Node): number {
  return node.type === 'leaf' ? 0 : 1 + Math.max(...node.children.map(depth));
}

export const isTerminal = (t: TabState | undefined): t is TerminalTab => t?.kind === 'terminal';
export const isSftp = (t: TabState | undefined): t is SftpTab => t?.kind === 'sftp';

/** The panes of a tab (an SFTP tab has none). */
export function tabPanes(tab: TabState): PaneId[] {
  return tab.kind === 'terminal' ? leaves(tab.root) : [];
}

export function findTab(state: LayoutState, paneId: PaneId): TerminalTab | undefined {
  return state.tabs.find((t): t is TerminalTab => isTerminal(t) && leaves(t.root).includes(paneId));
}

export function activeTab(state: LayoutState): TabState | undefined {
  return state.tabs.find((t) => t.id === state.activeTab);
}

/** The focused pane of the active tab; none while an SFTP tab is shown. */
export function activePane(state: LayoutState): Pane | undefined {
  const tab = activeTab(state);
  return isTerminal(tab) ? state.panes[tab.activePane] : undefined;
}

function updateTab(state: LayoutState, tabId: string, f: (t: TabState) => TabState): LayoutState {
  return { ...state, tabs: state.tabs.map((t) => (t.id === tabId ? f(t) : t)) };
}

/** Changes a terminal tab's server section and/or mode. */
export function setServerView(
  state: LayoutState,
  tabId: string,
  patch: Partial<ServerView>,
): LayoutState {
  return updateTab(state, tabId, (t) =>
    t.kind === 'terminal'
      ? { ...t, server: { section: 'terminal', mode: 'visual', ...t.server, ...patch } }
      : t,
  );
}

function updateTerminal(
  state: LayoutState,
  tabId: string,
  f: (t: TerminalTab) => TerminalTab,
): LayoutState {
  return updateTab(state, tabId, (t) => (isTerminal(t) ? f(t) : t));
}

/** Pinned tabs always stay in front of unpinned ones. */
function orderPinned(tabs: TabState[]): TabState[] {
  return [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)];
}

type TabOpts = Partial<Pick<TabState, 'title' | 'color' | 'pinned'>>;

const base = (opts: TabOpts): TabBase => ({
  id: newId('tab'),
  title: opts.title ?? null,
  color: opts.color ?? null,
  pinned: opts.pinned ?? false,
});

export function addTab(state: LayoutState, pane: Pane, opts: TabOpts = {}): LayoutState {
  const tab: TerminalTab = {
    ...base(opts),
    kind: 'terminal',
    root: { type: 'leaf', paneId: pane.id },
    activePane: pane.id,
  };
  return {
    tabs: orderPinned([...state.tabs, tab]),
    activeTab: tab.id,
    panes: { ...state.panes, [pane.id]: pane },
  };
}

/**
 * Adds an SFTP tab right after `after` (the active tab by default) and,
 * unless told otherwise, shows it.
 */
export function addSftpTab(
  state: LayoutState,
  binding: SftpBinding,
  opts: TabOpts & { id?: string; after?: string | null; activate?: boolean } = {},
): LayoutState {
  const tab: SftpTab = {
    ...base(opts),
    ...(opts.id ? { id: opts.id } : {}),
    kind: 'sftp',
    ...binding,
  };
  const anchor = state.tabs.findIndex((t) => t.id === (opts.after ?? state.activeTab));
  const tabs = [...state.tabs];
  tabs.splice(anchor < 0 ? tabs.length : anchor + 1, 0, tab);
  return {
    ...state,
    tabs: orderPinned(tabs),
    activeTab: (opts.activate ?? true) ? tab.id : (state.activeTab ?? tab.id),
  };
}

/** Points an SFTP tab at another SSH session (or none). */
export function bindSftp(state: LayoutState, tabId: string, sessionId: string | null): LayoutState {
  return updateTab(state, tabId, (t) =>
    isSftp(t) && t.sessionId !== sessionId ? { ...t, sessionId } : t,
  );
}

/** Drops a tab with its panes; the neighbour on the same spot becomes active. */
export function removeTab(state: LayoutState, tabId: string): LayoutState {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return state;
  const tab = state.tabs[idx]!;
  const panes = { ...state.panes };
  tabPanes(tab).forEach((p) => delete panes[p]);
  const tabs = state.tabs.filter((t) => t.id !== tabId);
  const activeTabId =
    state.activeTab === tabId
      ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null)
      : state.activeTab;
  return { tabs, activeTab: activeTabId, panes };
}

/** Splits `paneId` and puts `pane` after it (right of it for `row`, below for `column`). */
export function splitPane(
  state: LayoutState,
  paneId: PaneId,
  direction: SplitDirection,
  pane: Pane,
): LayoutState {
  const tab = findTab(state, paneId);
  if (!tab) return state;
  const insert = (node: Node, level: number): Node => {
    if (node.type === 'leaf') {
      if (node.paneId !== paneId) return node;
      return {
        type: 'split',
        direction,
        sizes: [0.5, 0.5],
        children: [node, { type: 'leaf', paneId: pane.id }],
      };
    }
    const idx = node.children.findIndex((c) => c.type === 'leaf' && c.paneId === paneId);
    if (idx >= 0 && node.direction === direction) {
      // Same direction: add a sibling and share the space evenly.
      const children = [...node.children];
      children.splice(idx + 1, 0, { type: 'leaf', paneId: pane.id });
      return { ...node, children, sizes: children.map(() => 1 / children.length) };
    }
    return { ...node, children: node.children.map((c) => insert(c, level + 1)) };
  };
  const root = insert(tab.root, 0);
  if (depth(root) > MAX_DEPTH) return state;
  return {
    ...updateTerminal(state, tab.id, (t) => ({ ...t, root, activePane: pane.id })),
    panes: { ...state.panes, [pane.id]: pane },
    activeTab: tab.id,
  };
}

/** Removes a pane; collapses splits left with one child; drops an empty tab. */
export function removePane(state: LayoutState, paneId: PaneId): LayoutState {
  const tab = findTab(state, paneId);
  if (!tab) return state;
  const panes = { ...state.panes };
  delete panes[paneId];
  const prune = (node: Node): Node | null => {
    if (node.type === 'leaf') return node.paneId === paneId ? null : node;
    const kept: { child: Node; size: number }[] = [];
    node.children.forEach((c, i) => {
      const p = prune(c);
      if (p) kept.push({ child: p, size: node.sizes[i] ?? 0 });
    });
    if (kept.length === 0) return null;
    if (kept.length === 1) return kept[0]!.child;
    const total = kept.reduce((a, k) => a + k.size, 0) || 1;
    return { ...node, children: kept.map((k) => k.child), sizes: kept.map((k) => k.size / total) };
  };
  const root = prune(tab.root);
  if (!root) return removeTab(state, tab.id);
  const order = leaves(tab.root);
  const remaining = leaves(root);
  let nextActive = tab.activePane;
  if (tab.activePane === paneId) {
    const i = order.indexOf(paneId);
    nextActive = remaining[Math.min(i, remaining.length - 1)] ?? remaining[0]!;
  }
  return {
    ...updateTerminal(state, tab.id, (t) => ({ ...t, root, activePane: nextActive })),
    panes,
  };
}

export function focusPane(state: LayoutState, paneId: PaneId): LayoutState {
  const tab = findTab(state, paneId);
  if (!tab) return state;
  return {
    ...updateTerminal(state, tab.id, (t) => ({ ...t, activePane: paneId })),
    activeTab: tab.id,
  };
}

export function setActiveTab(state: LayoutState, tabId: string): LayoutState {
  return state.tabs.some((t) => t.id === tabId) ? { ...state, activeTab: tabId } : state;
}

export function cycleTab(state: LayoutState, delta: 1 | -1): LayoutState {
  const n = state.tabs.length;
  if (n < 2) return state;
  const i = state.tabs.findIndex((t) => t.id === state.activeTab);
  return { ...state, activeTab: state.tabs[(i + delta + n) % n]!.id };
}

/** Moves a tab to `toIndex`, respecting the pinned/unpinned zones. */
export function moveTab(state: LayoutState, tabId: string, toIndex: number): LayoutState {
  const from = state.tabs.findIndex((t) => t.id === tabId);
  if (from < 0) return state;
  const tab = state.tabs[from]!;
  const pinnedCount = state.tabs.filter((t) => t.pinned).length;
  const [lo, hi] = tab.pinned ? [0, pinnedCount - 1] : [pinnedCount, state.tabs.length - 1];
  const to = Math.max(lo, Math.min(hi, toIndex));
  if (to === from) return state;
  const tabs = [...state.tabs];
  tabs.splice(from, 1);
  tabs.splice(to, 0, tab);
  return { ...state, tabs };
}

export function renameTab(state: LayoutState, tabId: string, title: string | null): LayoutState {
  const clean = title?.trim() ? [...title.trim()].slice(0, 64).join('') : null;
  return updateTab(state, tabId, (t) => ({ ...t, title: clean }));
}

export function setTabColor(state: LayoutState, tabId: string, color: string | null): LayoutState {
  if (color !== null && !/^#[0-9a-f]{6}$/i.test(color)) return state;
  return updateTab(state, tabId, (t) => ({ ...t, color }));
}

export function togglePin(state: LayoutState, tabId: string): LayoutState {
  const next = updateTab(state, tabId, (t) => ({ ...t, pinned: !t.pinned }));
  return { ...next, tabs: orderPinned(next.tabs) };
}

/** Moves a pane out of its tab into a new tab of its own. */
export function movePaneToNewTab(state: LayoutState, paneId: PaneId): LayoutState {
  const pane = state.panes[paneId];
  const tab = findTab(state, paneId);
  if (!pane || !tab || leaves(tab.root).length < 2) return state;
  return addTab(removePane(state, paneId), pane);
}

/** Moves a pane into another tab, split to the right of that tab's active pane. */
export function movePaneToTab(state: LayoutState, paneId: PaneId, tabId: string): LayoutState {
  const pane = state.panes[paneId];
  const target = state.tabs.find((t) => t.id === tabId);
  const source = findTab(state, paneId);
  if (!pane || !isTerminal(target) || !source || source.id === target.id) return state;
  const removed = removePane(state, paneId);
  const t = removed.tabs.find((x) => x.id === tabId);
  if (!isTerminal(t)) return state;
  return splitPane(removed, t.activePane, 'row', pane);
}

export function setSizes(
  state: LayoutState,
  tabId: string,
  path: number[],
  sizes: number[],
): LayoutState {
  if (sizes.some((s) => !Number.isFinite(s) || s < MIN_SIZE)) return state;
  const total = sizes.reduce((a, b) => a + b, 0);
  const norm = sizes.map((s) => s / total);
  const walk = (node: Node, p: number[]): Node => {
    if (node.type === 'leaf') return node;
    if (p.length === 0) return node.sizes.length === norm.length ? { ...node, sizes: norm } : node;
    const [head, ...rest] = p;
    return { ...node, children: node.children.map((c, i) => (i === head ? walk(c, rest) : c)) };
  };
  return updateTerminal(state, tabId, (t) => ({ ...t, root: walk(t.root, path) }));
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Pane rectangles in a unit square, for keyboard navigation between panes. */
export function paneRects(
  node: Node,
  rect: Rect = { x: 0, y: 0, w: 1, h: 1 },
): Record<PaneId, Rect> {
  if (node.type === 'leaf') return { [node.paneId]: rect };
  let offset = 0;
  const out: Record<PaneId, Rect> = {};
  node.children.forEach((c, i) => {
    const s = node.sizes[i] ?? 0;
    const r =
      node.direction === 'row'
        ? { x: rect.x + offset * rect.w, y: rect.y, w: s * rect.w, h: rect.h }
        : { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: s * rect.h };
    Object.assign(out, paneRects(c, r));
    offset += s;
  });
  return out;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/** The pane next to `paneId` in a direction (nearest overlapping neighbour). */
export function neighbor(state: LayoutState, paneId: PaneId, dir: Direction): PaneId | null {
  const tab = findTab(state, paneId);
  if (!tab) return null;
  const rects = paneRects(tab.root);
  const me = rects[paneId]!;
  const eps = 1e-6;
  let best: { id: PaneId; dist: number } | null = null;
  for (const [id, r] of Object.entries(rects)) {
    if (id === paneId) continue;
    const overlapsY = r.y < me.y + me.h - eps && r.y + r.h > me.y + eps;
    const overlapsX = r.x < me.x + me.w - eps && r.x + r.w > me.x + eps;
    let dist = -1;
    if (dir === 'right' && overlapsY && r.x >= me.x + me.w - eps) dist = r.x - (me.x + me.w);
    if (dir === 'left' && overlapsY && r.x + r.w <= me.x + eps) dist = me.x - (r.x + r.w);
    if (dir === 'down' && overlapsX && r.y >= me.y + me.h - eps) dist = r.y - (me.y + me.h);
    if (dir === 'up' && overlapsX && r.y + r.h <= me.y + eps) dist = me.y - (r.y + r.h);
    if (dist >= 0 && (!best || dist < best.dist)) best = { id, dist };
  }
  return best?.id ?? null;
}

/** Grows (delta > 0) or shrinks the active pane within its parent split. */
export function resizePane(state: LayoutState, paneId: PaneId, delta: number): LayoutState {
  const tab = findTab(state, paneId);
  if (!tab) return state;
  const find = (
    node: Node,
    path: number[],
  ): { path: number[]; index: number; sizes: number[] } | null => {
    if (node.type === 'leaf') return null;
    const i = node.children.findIndex((c) => c.type === 'leaf' && c.paneId === paneId);
    if (i >= 0) return { path, index: i, sizes: node.sizes };
    for (let k = 0; k < node.children.length; k++) {
      const r = find(node.children[k]!, [...path, k]);
      if (r) return r;
    }
    return null;
  };
  const hit = find(tab.root, []);
  if (!hit) return state;
  const sizes = [...hit.sizes];
  const other = hit.index === sizes.length - 1 ? hit.index - 1 : hit.index + 1;
  sizes[hit.index] = sizes[hit.index]! + delta;
  sizes[other] = sizes[other]! - delta;
  return setSizes(state, tab.id, hit.path, sizes);
}

// ---- persistence -----------------------------------------------------------
//
// An SFTP tab is saved as `kind: 'sftp'` with a root that is one SSH leaf for
// its profile; no live session ids are saved. Terminal tabs carry no `kind`,
// exactly as layouts did before SFTP tabs, and a layout without `kind` (or
// with one this version does not know) restores as terminal tabs.

export function toWorkspaceLayout(state: LayoutState): WorkspaceLayout {
  const toNode = (node: Node): LayoutNode =>
    node.type === 'leaf'
      ? { type: 'leaf', spec: state.panes[node.paneId]!.spec }
      : {
          type: 'split',
          direction: node.direction,
          sizes: node.sizes,
          children: node.children.map(toNode),
        };
  const tabs: TabLayout[] = state.tabs.map((t) => {
    const common = { title: t.title, color: t.color, pinned: t.pinned };
    if (t.kind === 'sftp') {
      return {
        ...common,
        kind: 'sftp',
        root: { type: 'leaf', spec: { type: 'ssh', profileId: t.profileId } },
        activePane: 0,
      };
    }
    return {
      ...common,
      root: toNode(t.root),
      activePane: Math.max(0, leaves(t.root).indexOf(t.activePane)),
      ...(t.server ? { server: t.server } : {}),
    };
  });
  const active = state.tabs.findIndex((t) => t.id === state.activeTab);
  return { version: LAYOUT_VERSION, tabs, activeTab: Math.max(0, active) };
}

/**
 * Rebuilds tabs from a saved layout; every pane starts without a session and
 * every SFTP tab without a channel (it opens one when shown).
 */
export function fromWorkspaceLayout(layout: WorkspaceLayout): LayoutState {
  const panes: Record<PaneId, Pane> = {};
  const toNode = (node: LayoutNode): Node => {
    if (node.type === 'leaf') {
      const id = newId('pane');
      panes[id] = { id, spec: node.spec, sessionId: null };
      return { type: 'leaf', paneId: id };
    }
    return {
      type: 'split',
      direction: node.direction,
      sizes: node.sizes,
      children: node.children.map(toNode),
    };
  };
  const tabs: TabState[] = layout.tabs.map((t): TabState => {
    const common = { id: newId('tab'), title: t.title, color: t.color, pinned: t.pinned };
    if (t.kind === 'sftp' && t.root.type === 'leaf' && t.root.spec.type === 'ssh') {
      return { ...common, kind: 'sftp', profileId: t.root.spec.profileId, sessionId: null };
    }
    const root = toNode(t.root);
    const ids = leaves(root);
    return {
      ...common,
      kind: 'terminal',
      root,
      activePane: ids[t.activePane] ?? ids[0]!,
      ...(t.server ? { server: t.server } : {}),
    };
  });
  return {
    tabs: orderPinned(tabs),
    activeTab: tabs[layout.activeTab]?.id ?? tabs[0]?.id ?? null,
    panes,
  };
}

/** Appends another layout's tabs (opening a workspace never closes yours). */
export function merge(state: LayoutState, extra: LayoutState): LayoutState {
  return {
    tabs: orderPinned([...state.tabs, ...extra.tabs]),
    activeTab: extra.activeTab ?? state.activeTab,
    panes: { ...state.panes, ...extra.panes },
  };
}

// ---- moving a tab to another window ------------------------------------------
//
// A terminal tab travels in its saved form (`TabLayout`) plus the session of
// each pane in leaf order: the receiving window rebuilds it with its own pane
// and tab ids and attaches to the same sessions (`app/windows.ts`).

export interface TabExport {
  tab: TabLayout;
  /** The session of each pane, depth-first leaf order (`null`: none yet). */
  sessions: (string | null)[];
}

/** A terminal tab in its travelling form; `null` for an SFTP tab or none. */
export function exportTab(state: LayoutState, tabId: string): TabExport | null {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!isTerminal(tab)) return null;
  const saved = toWorkspaceLayout({ tabs: [tab], activeTab: tab.id, panes: state.panes });
  return {
    tab: saved.tabs[0]!,
    sessions: leaves(tab.root).map((p) => state.panes[p]?.sessionId ?? null),
  };
}

/**
 * Adds a moved tab at `index` (the end by default; pinned tabs stay in
 * front) and shows it; `null` when it is not a terminal tab.
 */
export function importTab(
  state: LayoutState,
  moved: TabExport,
  index?: number,
): { state: LayoutState; tabId: string } | null {
  const extra = fromWorkspaceLayout({
    version: LAYOUT_VERSION,
    tabs: [moved.tab],
    activeTab: 0,
  });
  const tab = extra.tabs[0];
  if (!isTerminal(tab)) return null;
  leaves(tab.root).forEach((p, i) => {
    extra.panes[p] = { ...extra.panes[p]!, sessionId: moved.sessions[i] ?? null };
  });
  const tabs = [...state.tabs];
  const at = index === undefined ? tabs.length : Math.max(0, Math.min(tabs.length, index));
  tabs.splice(at, 0, tab);
  return {
    state: {
      tabs: orderPinned(tabs),
      activeTab: tab.id,
      panes: { ...state.panes, ...extra.panes },
    },
    tabId: tab.id,
  };
}
