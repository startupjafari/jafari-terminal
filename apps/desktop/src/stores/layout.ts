import { create } from 'zustand';
import type {
  PaneSpec,
  ServerView,
  SplitDirection,
  Workspace,
} from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../app/confirm';
import * as L from '../features/workspace/layout';
import { getTerm } from '../features/terminal/registry';
import { withoutTeamPanes } from '../features/team/workspace';
import { api, type Credentials } from '../ipc/api';
import { describeError } from '../ipc/errors';
import { useBroadcast } from './broadcast';
import { activeTransfers, useFiles } from './files';
import { releaseSession, setFocusIfActive, setOnSessionClosed, useSessions } from './sessions';
import { toast } from './toasts';

interface LayoutStore {
  layout: L.LayoutState;
  /** Panes whose session is being started. */
  starting: Record<L.PaneId, true>;
  /** Restore-on-start has run (autosave may write only after it). */
  restored: boolean;

  newTab: (spec: PaneSpec, credentials?: Credentials | null) => Promise<void>;
  split: (direction: SplitDirection) => Promise<void>;
  /** Starts (or connects) a pane that has no session yet. */
  startPane: (paneId: L.PaneId) => Promise<void>;
  closePane: (paneId: L.PaneId) => Promise<void>;
  /**
   * Closes a tab: a terminal tab's sessions end; an SFTP tab closes its SFTP
   * channel only (asking first when that cancels transfers).
   */
  closeTab: (tabId: string) => Promise<void>;
  /** Adds an SFTP tab (next to the active one by default); returns its id. */
  addSftpTab: (
    binding: L.SftpBinding,
    opts?: { after?: string | null; activate?: boolean },
  ) => string;
  /** Points an SFTP tab at another SSH session, or at none. */
  bindSftp: (tabId: string, sessionId: string | null) => void;
  focusPane: (paneId: L.PaneId) => void;
  focusDirection: (dir: L.Direction) => void;
  resizeActive: (delta: number) => void;
  setSizes: (tabId: string, path: number[], sizes: number[]) => void;
  activateTab: (tabId: string) => void;
  gotoTab: (index: number) => void;
  cycleTab: (delta: 1 | -1) => void;
  moveTab: (tabId: string, toIndex: number) => void;
  moveActiveTab: (delta: 1 | -1) => void;
  renameTab: (tabId: string, title: string | null) => void;
  setTabColor: (tabId: string, color: string | null) => void;
  togglePin: (tabId: string) => void;
  /** Server Workspace: the tab's open section and/or mode. */
  // ── s7d: also the hybrid layout's panel sizes ──
  setServerView: (tabId: string, patch: Partial<ServerView>) => void;
  // ── end s7d ──
  movePaneToNewTab: (paneId: L.PaneId) => void;
  movePaneToTab: (paneId: L.PaneId, tabId: string) => void;
  /** Adds a saved workspace's tabs; SSH panes connect only if it says so. */
  openWorkspace: (ws: Workspace, opts?: { autoConnect?: boolean }) => Promise<void>;
  /**
   * The tab moved to another window: it goes from here with its terminals,
   * its sessions keep running there. SFTP tabs here that rode on those
   * sessions wait for another one. Returns the sessions let go.
   */
  detachTab: (tabId: string) => string[];
  /** A tab moved here (its sessions already shown here): added and shown. */
  insertTab: (moved: L.TabExport, index?: number) => string | null;
  /** Called by the session store when the core closed a session. */
  onSessionClosed: (sessionId: string) => void;
}

export const useLayout = create<LayoutStore>((set, get) => {
  const update = (f: (l: L.LayoutState) => L.LayoutState) => set((s) => ({ layout: f(s.layout) }));
  const paneBySession = (sid: string) =>
    Object.values(get().layout.panes).find((p) => p.sessionId === sid);

  return {
    layout: L.EMPTY,
    starting: {},
    restored: false,

    newTab: async (spec, credentials = null) => {
      const pane: L.Pane = { id: L.newId('pane'), spec, sessionId: null };
      update((l) => L.addTab(l, pane));
      await startPaneWith(pane.id, credentials);
    },

    split: async (direction) => {
      const current = L.activePane(get().layout);
      if (!current) return;
      // A split opens the same kind of session as the pane it splits.
      const pane: L.Pane = { id: L.newId('pane'), spec: current.spec, sessionId: null };
      const before = get().layout;
      update((l) => L.splitPane(l, current.id, direction, pane));
      if (get().layout === before) {
        toast.info(`Максимальная глубина разделения — ${L.MAX_DEPTH}`);
        return;
      }
      await startPaneWith(pane.id, null);
    },

    startPane: (paneId) => startPaneWith(paneId, null),

    closePane: async (paneId) => {
      const pane = get().layout.panes[paneId];
      if (!pane) return;
      update((l) => L.removePane(l, paneId));
      if (pane.sessionId) await useSessions.getState().close(pane.sessionId);
    },

    closeTab: async (tabId) => {
      const tab = get().layout.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (tab.kind === 'terminal') {
        await Promise.all(L.leaves(tab.root).map((p) => get().closePane(p)));
        return;
      }
      const files = useFiles.getState();
      const running = activeTransfers(files.transfers, files.views[tabId]?.browser?.id).length;
      if (running > 0) {
        const ok = await confirmDestructive({
          title: 'Закрыть вкладку SFTP?',
          message: `Передачи этой вкладки (${running}) будут отменены. SSH-сессия останется открытой.`,
          action: 'Закрыть',
        }).catch((e: unknown) => {
          toast.error(describeError(e));
          return false;
        });
        if (!ok) return;
      }
      update((l) => L.removeTab(l, tabId));
      await useFiles.getState().close(tabId, { forget: true });
    },

    addSftpTab: (binding, opts = {}) => {
      const id = L.newId('tab');
      update((l) => L.addSftpTab(l, binding, { ...opts, id }));
      return id;
    },

    bindSftp: (tabId, sessionId) => update((l) => L.bindSftp(l, tabId, sessionId)),

    focusPane: (paneId) => update((l) => L.focusPane(l, paneId)),
    focusDirection: (dir) => {
      const pane = L.activePane(get().layout);
      const next = pane && L.neighbor(get().layout, pane.id, dir);
      if (next) get().focusPane(next);
    },
    resizeActive: (delta) => {
      const pane = L.activePane(get().layout);
      if (pane) update((l) => L.resizePane(l, pane.id, delta));
    },
    setSizes: (tabId, path, sizes) => update((l) => L.setSizes(l, tabId, path, sizes)),
    activateTab: (tabId) => update((l) => L.setActiveTab(l, tabId)),
    gotoTab: (index) => {
      const tab = get().layout.tabs[index];
      if (tab) get().activateTab(tab.id);
    },
    cycleTab: (delta) => update((l) => L.cycleTab(l, delta)),
    moveTab: (tabId, toIndex) => update((l) => L.moveTab(l, tabId, toIndex)),
    moveActiveTab: (delta) => {
      const l = get().layout;
      const i = l.tabs.findIndex((t) => t.id === l.activeTab);
      if (i >= 0) get().moveTab(l.tabs[i]!.id, i + delta);
    },
    renameTab: (tabId, title) => update((l) => L.renameTab(l, tabId, title)),
    setTabColor: (tabId, color) => update((l) => L.setTabColor(l, tabId, color)),
    togglePin: (tabId) => update((l) => L.togglePin(l, tabId)),
    setServerView: (tabId, patch) => update((l) => L.setServerView(l, tabId, patch)),
    movePaneToNewTab: (paneId) => update((l) => L.movePaneToNewTab(l, paneId)),
    movePaneToTab: (paneId, tabId) => update((l) => L.movePaneToTab(l, paneId, tabId)),

    openWorkspace: async (ws, opts = {}) => {
      const extra = L.fromWorkspaceLayout(ws.layout);
      update((l) => L.merge(l, extra));
      const autoConnect = opts.autoConnect ?? ws.autoConnect;
      // Local shells always start; SSH connects only by explicit choice.
      const toStart = Object.values(extra.panes).filter(
        (p) => p.spec.type === 'local' || autoConnect,
      );
      await Promise.all(toStart.map((p) => startPaneWith(p.id, null)));
    },

    detachTab: (tabId) => {
      const tab = get().layout.tabs.find((t) => t.id === tabId);
      if (!L.isTerminal(tab)) return [];
      const ids = L.leaves(tab.root)
        .map((p) => get().layout.panes[p]?.sessionId)
        .filter((id): id is string => !!id);
      update((l) => L.removeTab(l, tabId));
      for (const id of ids) {
        releaseSession(id);
        useBroadcast.getState().drop(id);
      }
      for (const t of get().layout.tabs) {
        if (t.kind !== 'sftp' || !t.sessionId || !ids.includes(t.sessionId)) continue;
        get().bindSftp(t.id, null);
        void useFiles.getState().close(t.id);
      }
      return ids;
    },

    insertTab: (moved, index) => {
      const next = L.importTab(get().layout, moved, index);
      if (!next) return null;
      set({ layout: next.state });
      return next.tabId;
    },

    onSessionClosed: (sessionId) => {
      const pane = paneBySession(sessionId);
      if (pane) update((l) => L.removePane(l, pane.id));
      // SFTP tabs over that session stay, waiting for another one.
      for (const tab of get().layout.tabs) {
        if (tab.kind !== 'sftp' || tab.sessionId !== sessionId) continue;
        get().bindSftp(tab.id, null);
        void useFiles.getState().close(tab.id);
      }
    },
  };

  async function startPaneWith(paneId: L.PaneId, credentials: Credentials | null) {
    const pane = get().layout.panes[paneId];
    if (!pane || pane.sessionId || get().starting[paneId]) return;
    set((s) => ({ starting: { ...s.starting, [paneId]: true } }));
    const sid = await useSessions.getState().start(pane.spec, credentials);
    set((s) => {
      const starting = { ...s.starting };
      delete starting[paneId];
      const current = s.layout.panes[paneId];
      if (!current) return { starting }; // pane closed meanwhile
      return {
        starting,
        layout: {
          ...s.layout,
          panes: { ...s.layout.panes, [paneId]: { ...current, sessionId: sid } },
        },
      };
    });
    // The pane was closed while its session started: close the orphan.
    if (sid && !get().layout.panes[paneId]) await useSessions.getState().close(sid);
  }
});

setOnSessionClosed((id) => useLayout.getState().onSessionClosed(id));
setFocusIfActive((id) => {
  const pane = L.activePane(useLayout.getState().layout);
  if (pane?.sessionId === id) getTerm(id)?.term.focus();
});

/** Session id shown in the focused pane of the active tab. */
export function activeSessionId(): string | null {
  return L.activePane(useLayout.getState().layout)?.sessionId ?? null;
}

// ---- autosave / restore -----------------------------------------------------

const AUTOSAVE_DELAY = 800;
let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
/** Saves now if the window autosaves (set while autosave runs). */
let saveNow: (() => void) | null = null;

/**
 * Saves the layout (debounced) after restore has run. With several windows
 * only the primary one saves (`enabled`, see `app/windows.ts`): the
 * `autosave` workspace is one window's tabs, the ones the next start brings
 * back. A window that becomes primary saves at once (`autosaveNow`).
 */
export function startAutosave(enabled: () => boolean = () => true): () => void {
  let last = '';
  const save = (s: ReturnType<typeof useLayout.getState>, delay: number) => {
    if (!s.restored || !enabled()) return;
    // Team sessions are not saved: access is decided anew on every connection.
    const layout = L.toWorkspaceLayout(withoutTeamPanes(s.layout));
    const json = JSON.stringify(layout);
    if (json === last) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      last = json;
      api
        .workspaceAutosavePut(layout)
        .catch((e) => console.warn('autosave failed', describeError(e)));
    }, delay);
  };
  const stop = useLayout.subscribe((s) => save(s, AUTOSAVE_DELAY));
  const now = () => save(useLayout.getState(), 0);
  saveNow = now;
  return () => {
    stop();
    if (saveNow === now) saveNow = null;
  };
}

/** This window just became the one that autosaves: its tabs are saved now. */
export function autosaveNow() {
  saveNow?.();
}

/** Reopens the previous tabs and panes (SSH panes wait for the user). */
export async function restoreLastSession(enabled: boolean): Promise<void> {
  try {
    if (enabled) {
      const autosave = await api.workspaceAutosaveGet();
      if (autosave && autosave.layout.tabs.length > 0) {
        await useLayout.getState().openWorkspace(autosave, { autoConnect: false });
      }
    }
  } catch (e) {
    toast.error(`Не удалось восстановить вкладки: ${describeError(e)}`);
  } finally {
    useLayout.setState({ restored: true });
  }
}
