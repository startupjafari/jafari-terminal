import { useEffect } from 'react';
import { create } from 'zustand';

/**
 * What the main area shows. `home` is the pinned Домой tab (features/home):
 * the start page, opened at launch. The sidebar (features/sidebar) is a source
 * list of objects; the main area is the terminals, or a list the sidebar opened.
 */
export type View =
  | 'home'
  | 'terminals'
  | 'servers'
  | 'tunnels'
  | 'history'
  // ── s7c: automation page (ADR-0032) ──
  | 'automation'
  // ── end s7c ──
  | LegacyView;

/**
 * `connections` is the old name of `servers` (`setView` maps it). Settings and
 * diagnostics are their own windows now; their view names stay only while
 * tests of their stand-in views still set them (nothing in the app does).
 */
export type LegacyView = 'connections' | 'settings' | 'diagnostics';

/** Which servers the servers view lists. */
export type ServersScope = { type: 'all' } | { type: 'favorites' } | { type: 'group'; id: string };

export const ALL_SERVERS: ServersScope = { type: 'all' };

interface UiState {
  view: View;
  setView: (view: View) => void;
  /** The servers view's list: all servers, the favourites or one group. */
  serversScope: ServersScope;
  /** Shows the servers view, with `scope` when given. */
  openServers: (scope?: ServersScope) => void;
  /** Servers selected in the servers view (or the sidebar), in display order. */
  serverSelection: string[];
  /** The server the inspector shows (the table's focused row). */
  focusedServer: string | null;
  selectServers: (ids: string[], focused: string | null) => void;
  /** The tunnel selected in the sidebar or the tunnels view. */
  selectedTunnel: string | null;
  selectTunnel: (id: string | null) => void;
  /** Bumped to move keyboard focus to the sidebar's server filter (Ctrl+K). */
  filterRequest: number;
  requestFilter: () => void;
  /** The 4 px debug grid over the window (Ctrl+Shift+G). */
  debugGrid: boolean;
  toggleDebugGrid: () => void;
  /** The servers view's inspector pane (kept between runs). */
  inspector: boolean;
  /** Hide/show the inspector; from another view, show the servers with it. */
  toggleInspector: () => void;
  /** Bumped to ask the tab bar to start renaming the active tab. */
  renameRequest: number;
  requestRename: () => void;
  /** Bumped to open the "save workspace" dialog. */
  saveWorkspaceRequest: number;
  requestSaveWorkspace: () => void;
  /** Overlays. */
  palette: boolean;
  setPalette: (open: boolean) => void;
  /** Session whose search bar is open. */
  search: string | null;
  setSearch: (sessionId: string | null) => void;
  /** Snippet picker (insert into the active terminal). */
  snippetPicker: boolean;
  setSnippetPicker: (open: boolean) => void;
  /**
   * "Create …" asked from the palette or a menu: the dialog opens over any
   * view — servers, tunnels and groups in features/connections/editors (the
   * snippet form is the snippets pane's, `requestNewSnippet`).
   */
  pendingCreate: CreateKind | null;
  requestCreate: (kind: CreateKind) => void;
}

export type CreateKind = 'server' | 'tunnel' | 'snippet' | 'group';

const INSPECTOR_KEY = 'jafari-terminal.inspector';

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Storage unavailable: the choice lasts for this run only.
  }
}

export const useUi = create<UiState>((set, get) => ({
  view: 'home',
  setView: (view) => set({ view: view === 'connections' ? 'servers' : view }),
  serversScope: ALL_SERVERS,
  openServers: (scope) => set({ view: 'servers', ...(scope ? { serversScope: scope } : {}) }),
  serverSelection: [],
  focusedServer: null,
  selectServers: (serverSelection, focusedServer) => set({ serverSelection, focusedServer }),
  selectedTunnel: null,
  selectTunnel: (selectedTunnel) => set({ selectedTunnel }),
  filterRequest: 0,
  requestFilter: () => set((s) => ({ filterRequest: s.filterRequest + 1 })),
  debugGrid: false,
  toggleDebugGrid: () => set((s) => ({ debugGrid: !s.debugGrid })),
  inspector: readFlag(INSPECTOR_KEY, true),
  toggleInspector: () => {
    const s = get();
    const inspector = s.view === 'servers' ? !s.inspector : true;
    writeFlag(INSPECTOR_KEY, inspector);
    set({ inspector, view: 'servers' });
  },
  renameRequest: 0,
  requestRename: () => set((s) => ({ renameRequest: s.renameRequest + 1 })),
  saveWorkspaceRequest: 0,
  requestSaveWorkspace: () => set((s) => ({ saveWorkspaceRequest: s.saveWorkspaceRequest + 1 })),
  palette: false,
  setPalette: (palette) => set({ palette }),
  search: null,
  setSearch: (search) => set({ search }),
  snippetPicker: false,
  setSnippetPicker: (snippetPicker) => set({ snippetPicker }),
  pendingCreate: null,
  requestCreate: (kind) => set({ pendingCreate: kind }),
}));

/** Opens a screen's "new …" dialog when the palette asks for it (now or on mount). */
export function useCreateRequest(kind: CreateKind, open: () => void) {
  useEffect(() => {
    const take = () => {
      if (useUi.getState().pendingCreate !== kind) return;
      useUi.setState({ pendingCreate: null });
      open();
    };
    take();
    return useUi.subscribe(take);
    // `open` is a state setter wrapper; the request is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);
}
