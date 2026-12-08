import { describe, expect, it } from 'vitest';

import {
  EMPTY,
  activePane,
  addSftpTab,
  addTab,
  exportTab,
  importTab,
  cycleTab,
  focusPane,
  fromWorkspaceLayout,
  leaves,
  merge,
  movePaneToNewTab,
  movePaneToTab,
  moveTab,
  neighbor,
  removePane,
  renameTab,
  resizePane,
  setSizes,
  setTabColor,
  splitPane,
  toWorkspaceLayout,
  setServerView,
  togglePin,
  type LayoutState,
  type Pane,
  type TerminalTab,
} from './layout';

const local = (id: string): Pane => ({
  id,
  spec: { type: 'local', shellId: null },
  sessionId: `s-${id}`,
});
const ssh = (id: string, profileId = 'p1'): Pane => ({
  id,
  spec: { type: 'ssh', profileId },
  sessionId: null,
});

/** The `i`-th tab, which the test expects to be a terminal tab. */
function term(s: LayoutState, i = 0): TerminalTab {
  const t = s.tabs[i];
  if (t?.kind !== 'terminal') throw new Error(`tab ${i} is not a terminal tab`);
  return t;
}

function threeTabs(): LayoutState {
  let s = addTab(EMPTY, local('a'));
  s = addTab(s, local('b'));
  s = addTab(s, local('c'));
  return s;
}

describe('tabs', () => {
  it('adds, activates and cycles', () => {
    const s = threeTabs();
    expect(s.tabs).toHaveLength(3);
    expect(activePane(s)?.id).toBe('c');
    expect(activePane(cycleTab(s, 1))?.id).toBe('a');
    expect(activePane(cycleTab(s, -1))?.id).toBe('b');
  });

  it('moves tabs and keeps pinned ones in front', () => {
    let s = threeTabs();
    const [a, b, c] = s.tabs.map((t) => t.id);
    s = moveTab(s, c!, 0);
    expect(s.tabs.map((t) => t.id)).toEqual([c, a, b]);
    s = togglePin(s, b!);
    expect(s.tabs.map((t) => t.id)).toEqual([b, c, a]);
    // An unpinned tab cannot move into the pinned zone, and vice versa.
    expect(moveTab(s, a!, 0).tabs.map((t) => t.id)).toEqual([b, a, c]);
    expect(moveTab(s, b!, 2).tabs.map((t) => t.id)).toEqual([b, c, a]);
  });

  it('renames with limits and sets colour labels', () => {
    let s = threeTabs();
    const id = s.tabs[0]!.id;
    s = renameTab(s, id, '  прод-логи  ');
    expect(s.tabs[0]!.title).toBe('прод-логи');
    expect(renameTab(s, id, '   ').tabs[0]!.title).toBeNull();
    expect([...(renameTab(s, id, 'я'.repeat(100)).tabs[0]!.title ?? '')]).toHaveLength(64);
    s = setTabColor(s, id, '#ef4444');
    expect(s.tabs[0]!.color).toBe('#ef4444');
    expect(setTabColor(s, id, 'red').tabs[0]!.color).toBe('#ef4444');
  });
});

describe('split panes', () => {
  it('splits, focuses the new pane and reuses a same-direction split', () => {
    let s = addTab(EMPTY, local('a'));
    s = splitPane(s, 'a', 'row', local('b'));
    s = splitPane(s, 'b', 'row', local('c'));
    const root = term(s).root;
    expect(root.type).toBe('split');
    if (root.type === 'split') {
      expect(root.children).toHaveLength(3);
      expect(root.sizes.map((x) => x.toFixed(3))).toEqual(['0.333', '0.333', '0.333']);
    }
    expect(activePane(s)?.id).toBe('c');
    s = splitPane(s, 'c', 'column', local('d'));
    expect(leaves(term(s).root)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('refuses splits deeper than the limit', () => {
    let s = addTab(EMPTY, local('p0'));
    for (let i = 1; i <= 6; i++) {
      s = splitPane(s, `p${i - 1}`, i % 2 ? 'row' : 'column', local(`p${i}`));
    }
    expect(leaves(term(s).root).length).toBeLessThanOrEqual(5);
  });

  it('removing panes collapses splits and closes the empty tab', () => {
    let s = addTab(EMPTY, local('a'));
    s = splitPane(s, 'a', 'row', local('b'));
    s = splitPane(s, 'b', 'column', local('c'));
    s = removePane(s, 'b');
    expect(leaves(term(s).root)).toEqual(['a', 'c']);
    expect(s.panes.b).toBeUndefined();
    s = removePane(s, 'a');
    expect(term(s).root).toEqual({ type: 'leaf', paneId: 'c' });
    s = removePane(s, 'c');
    expect(s.tabs).toHaveLength(0);
    expect(s.activeTab).toBeNull();
  });

  it('navigates between panes geometrically', () => {
    // a | (b / c)
    let s = addTab(EMPTY, local('a'));
    s = splitPane(s, 'a', 'row', local('b'));
    s = splitPane(s, 'b', 'column', local('c'));
    expect(neighbor(s, 'a', 'right')).toBe('b');
    expect(neighbor(s, 'b', 'down')).toBe('c');
    expect(neighbor(s, 'c', 'up')).toBe('b');
    expect(neighbor(s, 'c', 'left')).toBe('a');
    expect(neighbor(s, 'a', 'left')).toBeNull();
    expect(activePane(focusPane(s, 'a'))?.id).toBe('a');
  });

  it('resizes within limits', () => {
    let s = addTab(EMPTY, local('a'));
    s = splitPane(s, 'a', 'row', local('b'));
    s = resizePane(s, 'a', 0.2);
    const root = term(s).root;
    expect(root.type === 'split' && root.sizes.map((x) => +x.toFixed(2))).toEqual([0.7, 0.3]);
    expect(resizePane(s, 'a', 0.3)).toBe(s); // would leave b below the minimum
    expect(term(setSizes(s, s.tabs[0]!.id, [], [1, 3])).root).toMatchObject({
      sizes: [0.25, 0.75],
    });
  });

  it('moves panes to a new tab or another tab', () => {
    let s = addTab(EMPTY, local('a'));
    s = splitPane(s, 'a', 'row', local('b'));
    s = addTab(s, local('x'));
    const xTab = s.tabs[1]!.id;
    const moved = movePaneToTab(s, 'b', xTab);
    expect(leaves(term(moved).root)).toEqual(['a']);
    expect(leaves(term(moved, 1).root)).toEqual(['x', 'b']);
    const own = movePaneToNewTab(s, 'b');
    expect(own.tabs).toHaveLength(3);
    expect(own.panes.b?.sessionId).toBe('s-b'); // the live session moves with it
    expect(movePaneToNewTab(own, 'x')).toBe(own); // a lone pane already has its tab
  });
});

describe('workspace persistence', () => {
  it('round-trips through the saved layout without live session ids', () => {
    let s = addTab(EMPTY, local('a'), { title: 'Логи', color: '#22d3ee', pinned: true });
    s = splitPane(s, 'a', 'row', ssh('b', 'prof-1'));
    s = addTab(s, ssh('c', 'prof-2'));
    s = setSizes(s, s.tabs[0]!.id, [], [0.7, 0.3]);
    s = focusPane(s, 'b');
    const saved = toWorkspaceLayout(s);
    expect(JSON.stringify(saved)).not.toContain('s-a');
    expect(saved.activeTab).toBe(0);
    expect(saved.tabs[0]).toMatchObject({ title: 'Логи', pinned: true, activePane: 1 });

    const restored = fromWorkspaceLayout(saved);
    expect(toWorkspaceLayout(restored)).toEqual(saved);
    expect(Object.values(restored.panes).every((p) => p.sessionId === null)).toBe(true);
    expect(activePane(restored)?.spec).toEqual({ type: 'ssh', profileId: 'prof-1' });
  });

  it('keeps the Server Workspace section and mode of a tab, and only when set', () => {
    let s = addTab(EMPTY, ssh('a'));
    s = addTab(s, ssh('b'));
    s = setServerView(s, s.tabs[0]!.id, { section: 'overview' });
    const saved = toWorkspaceLayout(s);
    expect(saved.tabs[0]!.server).toEqual({ section: 'overview', mode: 'visual' });
    // Untouched tabs save exactly as before v0.2 (older builds read them).
    expect('server' in saved.tabs[1]!).toBe(false);
    const restored = fromWorkspaceLayout(saved);
    expect(restored.tabs[0]).toMatchObject({ server: { section: 'overview', mode: 'visual' } });
    s = setServerView(restored, restored.tabs[0]!.id, { mode: 'classic' });
    expect(s.tabs[0]).toMatchObject({ server: { section: 'overview', mode: 'classic' } });
  });

  it('opening a workspace appends tabs instead of replacing them', () => {
    const mine = threeTabs();
    const other = fromWorkspaceLayout(toWorkspaceLayout(addTab(EMPTY, ssh('z'))));
    const merged = merge(mine, other);
    expect(merged.tabs).toHaveLength(4);
    expect(merged.activeTab).toBe(other.activeTab);
  });
});

describe('a tab moving to another window', () => {
  it('travels with its splits, sizes, title and sessions, and arrives with new ids', () => {
    let src = addTab(EMPTY, local('a'));
    src = addTab(src, local('b'));
    src = splitPane(src, 'b', 'row', ssh('c'));
    src = setSizes(src, src.activeTab!, [], [0.7, 0.3]);
    src = renameTab(src, src.activeTab!, 'deploy');
    src = focusPane(src, 'b');
    const moved = exportTab(src, src.activeTab!)!;
    expect(moved.sessions).toEqual(['s-b', null]);
    expect(moved.tab.title).toBe('deploy');

    // Into a window with a pinned tab, dropped at the front.
    let dst = addTab(EMPTY, local('x'));
    dst = togglePin(dst, dst.activeTab!);
    const result = importTab(dst, moved, 0)!;
    const tabs = result.state.tabs;
    // Pinned tabs stay in front; the new tab is shown.
    expect(tabs.map((t) => t.pinned)).toEqual([true, false]);
    expect(result.state.activeTab).toBe(result.tabId);
    const arrived = term(result.state, 1);
    expect(arrived.title).toBe('deploy');
    const ids = leaves(arrived.root);
    expect(ids).not.toContain('b');
    expect(ids.map((p) => result.state.panes[p]!.sessionId)).toEqual(['s-b', null]);
    expect(ids.map((p) => result.state.panes[p]!.spec.type)).toEqual(['local', 'ssh']);
    expect(arrived.activePane).toBe(ids[0]);
    expect(arrived.root.type === 'split' && arrived.root.sizes).toEqual([0.7, 0.3]);
    // The window's own panes are untouched.
    expect(result.state.panes.x).toEqual(dst.panes.x);
  });

  it('an SFTP tab stays in its window', () => {
    const s = addSftpTab(addTab(EMPTY, local('a')), { profileId: 'p1', sessionId: 's-a' });
    expect(exportTab(s, s.activeTab!)).toBeNull();
    expect(exportTab(s, 'nope')).toBeNull();
  });
});
