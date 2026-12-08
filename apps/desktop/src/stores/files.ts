import { create } from 'zustand';
import type {
  ChmodScope,
  ConflictPolicy,
  FileEntry,
  SftpBrowser,
  TransferInfo,
} from '@jafari-terminal/shared-types';

import { onTransferChanged } from '../app/notices';
import { api } from '../ipc/api';
import { describeError, toIpcError } from '../ipc/errors';
import { toast } from './toasts';

export type Side = 'local' | 'remote';

export interface PanelState {
  path: string;
  entries: FileEntry[];
  selected: string[];
  /** Keyboard cursor (path). */
  cursor: string | null;
  loading: boolean;
  error: string | null;
}

const emptyPanel = (): PanelState => ({
  path: '',
  entries: [],
  selected: [],
  cursor: null,
  loading: false,
  error: null,
});

/** One SFTP tab's file browser: the channel and both panels. */
export interface SftpView {
  /** SSH session the channel is (being) opened over. */
  sessionId: string | null;
  browser: SftpBrowser | null;
  /** The channel is being opened. */
  opening: boolean;
  /** The SFTP channel was lost (SSH dropped); actions need a reopen. */
  disconnected: boolean;
  /** Why opening failed (the tab offers a retry). */
  error: string | null;
  local: PanelState;
  remote: PanelState;
}

export const EMPTY_PANEL: PanelState = Object.freeze(emptyPanel()) as PanelState;

const emptyView = (): SftpView => ({
  sessionId: null,
  browser: null,
  opening: false,
  disconnected: false,
  error: null,
  local: emptyPanel(),
  remote: emptyPanel(),
});

interface FilesState {
  /** File browsers by SFTP tab id. */
  views: Record<string, SftpView>;
  transfers: Record<string, TransferInfo>;
  policy: ConflictPolicy;
  /** The transfer queue under the panels is unfolded (remembered between runs). */
  transfersOpen: boolean;
  setTransfersOpen: (open: boolean) => void;
  /** Dot files are listed (remembered between runs; off by default). */
  showHidden: boolean;
  setShowHidden: (show: boolean) => void;
  /** Opens the tab's SFTP channel over `sessionId` (closing one over another session). */
  open: (tabId: string, sessionId: string) => Promise<void>;
  reopen: (tabId: string) => Promise<void>;
  /**
   * Closes the tab's SFTP channel (never the SSH session). `forget` also drops
   * the panels — the tab itself is gone.
   */
  close: (tabId: string, opts?: { forget?: boolean }) => Promise<void>;
  initLocal: (tabId: string) => Promise<void>;
  navigate: (tabId: string, side: Side, path: string) => Promise<void>;
  refresh: (tabId: string, side: Side) => Promise<void>;
  select: (tabId: string, side: Side, path: string, mode: 'single' | 'toggle' | 'range') => void;
  setCursor: (tabId: string, side: Side, path: string | null) => void;
  /** Selection and cursor straight from the table. */
  setPanel: (tabId: string, side: Side, patch: Partial<PanelState>) => void;
  mkdir: (tabId: string, side: Side, name: string) => Promise<void>;
  rename: (tabId: string, side: Side, path: string, name: string) => Promise<void>;
  remove: (tabId: string, side: Side, paths: string[]) => Promise<void>;
  /**
   * Sets permissions; with `scope`, below a directory too (what the scope
   * names). Resolves when done (errors are toasts).
   */
  chmod: (
    tabId: string,
    side: Side,
    path: string,
    mode: number,
    scope?: ChmodScope | null,
  ) => Promise<void>;
  /** Copies the given paths to the other side's current directory. */
  copy: (tabId: string, from: Side, paths: string[]) => Promise<void>;
  uploadPaths: (tabId: string, paths: string[]) => Promise<void>;
  setPolicy: (p: ConflictPolicy) => void;
  applyTransfer: (t: TransferInfo) => void;
  loadTransfers: () => Promise<void>;
}

export function parentPath(side: Side, path: string): string {
  if (side === 'remote' || !/^[A-Za-z]:[\\/]/.test(path)) {
    const p = path.replace(/\/+$/, '');
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  }
  const p = path.replace(/[\\/]+$/, '');
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i <= 2 ? p.slice(0, 3) : p.slice(0, i);
}

/** A tab's browser, or an empty one before it has opened anything. */
export function viewOf(state: { views: Record<string, SftpView> }, tabId: string): SftpView {
  return state.views[tabId] ?? EMPTY_VIEW;
}
const EMPTY_VIEW: SftpView = Object.freeze({
  ...emptyView(),
  local: EMPTY_PANEL,
  remote: EMPTY_PANEL,
}) as SftpView;

/** Transfers still in progress for a browser (cancelled when it closes). */
export function activeTransfers(
  transfers: Record<string, TransferInfo>,
  browserId: string | undefined,
): TransferInfo[] {
  if (!browserId) return [];
  return Object.values(transfers).filter(
    (t) =>
      t.browserId === browserId &&
      (t.state === 'queued' || t.state === 'running' || t.state === 'conflict'),
  );
}

const OPEN_KEY = 'jafari-terminal.sftp.transfersOpen';
const HIDDEN_KEY = 'jafari-terminal.sftp.showHidden';

function readTransfersOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}

function readShowHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

/** Names starting with a dot are hidden (Unix convention, both sides). */
export const isHiddenName = (name: string) => name.startsWith('.');

/** A request id for a cancellable file operation. */
export function newRequestId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export const useFiles = create<FilesState>((set, get) => {
  const view = (tabId: string) => viewOf(get(), tabId);
  const patchView = (tabId: string, p: Partial<SftpView>) =>
    set((s) => ({ views: { ...s.views, [tabId]: { ...(s.views[tabId] ?? emptyView()), ...p } } }));
  const patch = (tabId: string, side: Side, p: Partial<PanelState>) =>
    set((s) => {
      const v = s.views[tabId] ?? emptyView();
      return { views: { ...s.views, [tabId]: { ...v, [side]: { ...v[side], ...p } } } };
    });
  const lost = (tabId: string, e: unknown) => {
    if (toIpcError(e).code === 'sftp.disconnected') patchView(tabId, { disconnected: true });
  };
  const fail = (tabId: string, e: unknown) => {
    lost(tabId, e);
    toast.error(describeError(e));
  };
  const list = (tabId: string, side: Side, path: string) => {
    const b = view(tabId).browser;
    if (side === 'local') return api.localList(path);
    if (!b) throw new Error('SFTP не открыт');
    return api.sftpList(b.id, path);
  };

  return {
    views: {},
    transfers: {},
    policy: 'ask',
    transfersOpen: readTransfersOpen(),
    showHidden: readShowHidden(),

    setShowHidden: (showHidden) => {
      set({ showHidden });
      try {
        localStorage.setItem(HIDDEN_KEY, showHidden ? '1' : '0');
      } catch {
        // Storage unavailable: the choice lasts for this session only.
      }
    },

    setTransfersOpen: (transfersOpen) => {
      set({ transfersOpen });
      try {
        localStorage.setItem(OPEN_KEY, transfersOpen ? '1' : '0');
      } catch {
        // Private mode or blocked storage: the panel just forgets.
      }
    },

    open: async (tabId, sessionId) => {
      const v = view(tabId);
      if (v.sessionId === sessionId && (v.opening || (v.browser && !v.disconnected))) return;
      if (v.browser) await get().close(tabId);
      patchView(tabId, {
        sessionId,
        opening: true,
        error: null,
        disconnected: false,
        remote: emptyPanel(),
      });
      try {
        const browser = await api.sftpOpen(sessionId);
        // Closed, or pointed at another session, while the channel opened.
        if (get().views[tabId]?.sessionId !== sessionId) {
          await api.sftpClose(browser.id).catch(() => {});
          return;
        }
        patchView(tabId, { browser, opening: false });
        await get().navigate(tabId, 'remote', browser.home);
      } catch (e) {
        if (get().views[tabId]?.sessionId === sessionId)
          patchView(tabId, { opening: false, error: describeError(e) });
      }
    },

    reopen: async (tabId) => {
      const b = view(tabId).browser;
      if (!b) return;
      try {
        const browser = await api.sftpReopen(b.id);
        patchView(tabId, { browser, disconnected: false });
        await get().refresh(tabId, 'remote');
      } catch (e) {
        fail(tabId, e);
      }
    },

    close: async (tabId, opts = {}) => {
      const v = get().views[tabId];
      if (!v) return;
      if (opts.forget) {
        set((s) => {
          const views = { ...s.views };
          delete views[tabId];
          return { views };
        });
      } else {
        patchView(tabId, {
          sessionId: null,
          browser: null,
          opening: false,
          disconnected: false,
          error: null,
          remote: emptyPanel(),
        });
      }
      if (v.browser) await api.sftpClose(v.browser.id).catch(() => {});
    },

    initLocal: async (tabId) => {
      if (view(tabId).local.path) return;
      try {
        await get().navigate(tabId, 'local', await api.localHome());
      } catch (e) {
        fail(tabId, e);
      }
    },

    navigate: async (tabId, side, path) => {
      patch(tabId, side, { loading: true, error: null });
      try {
        const entries = await list(tabId, side, path);
        patch(tabId, side, {
          path,
          entries,
          selected: [],
          cursor: entries[0]?.path ?? null,
          loading: false,
        });
      } catch (e) {
        lost(tabId, e);
        patch(tabId, side, { loading: false, error: describeError(e) });
      }
    },

    refresh: async (tabId, side) => {
      const { path, selected, cursor } = view(tabId)[side];
      if (!path) return;
      try {
        const entries = await list(tabId, side, path);
        const exists = new Set(entries.map((e) => e.path));
        patch(tabId, side, {
          entries,
          error: null,
          selected: selected.filter((p) => exists.has(p)),
          cursor: cursor && exists.has(cursor) ? cursor : (entries[0]?.path ?? null),
        });
      } catch (e) {
        lost(tabId, e);
        patch(tabId, side, { error: describeError(e) });
      }
    },

    select: (tabId, side, path, mode) => {
      const panel = view(tabId)[side];
      let selected: string[];
      if (mode === 'toggle') {
        selected = panel.selected.includes(path)
          ? panel.selected.filter((p) => p !== path)
          : [...panel.selected, path];
      } else if (mode === 'range' && panel.cursor) {
        const ids = panel.entries.map((e) => e.path);
        const [a, b] = [ids.indexOf(panel.cursor), ids.indexOf(path)].sort((x, y) => x - y);
        selected = ids.slice(a, (b ?? a ?? 0) + 1);
      } else {
        selected = [path];
      }
      patch(tabId, side, { selected, cursor: path });
    },

    setCursor: (tabId, side, path) => patch(tabId, side, { cursor: path }),
    setPanel: (tabId, side, p) => patch(tabId, side, p),

    mkdir: async (tabId, side, name) => {
      const { path } = view(tabId)[side];
      const b = view(tabId).browser;
      try {
        if (side === 'local') await api.localMkdir(path, name);
        else if (b) await api.sftpMkdir(b.id, path, name);
        await get().refresh(tabId, side);
      } catch (e) {
        fail(tabId, e);
      }
    },

    rename: async (tabId, side, path, name) => {
      const b = view(tabId).browser;
      try {
        if (side === 'local') await api.localRename(path, name);
        else if (b) await api.sftpRename(b.id, path, name);
        await get().refresh(tabId, side);
      } catch (e) {
        fail(tabId, e);
      }
    },

    remove: async (tabId, side, paths) => {
      const b = view(tabId).browser;
      for (const p of paths) {
        try {
          if (side === 'local') await api.localRemove(p);
          else if (b) await api.sftpRemove(b.id, p);
        } catch (e) {
          fail(tabId, e);
          break;
        }
      }
      await get().refresh(tabId, side);
    },

    chmod: async (tabId, side, path, mode, scope) => {
      const b = view(tabId).browser;
      try {
        if (scope) {
          if (side === 'remote' && !b) return;
          const r = await api.filesChmodRecursive(
            newRequestId(),
            side,
            side === 'remote' ? b!.id : null,
            path,
            mode,
            scope,
          );
          if (r.failedCount > 0)
            toast.error(
              `Права изменены: ${r.changed}, не удалось: ${r.failedCount}.\n${r.failed.slice(0, 3).join('\n')}`,
            );
          else toast.success(`Права изменены: ${r.changed}`);
        } else if (side === 'local') await api.localChmod(path, mode);
        else if (b) await api.sftpChmod(b.id, path, mode);
        await get().refresh(tabId, side);
      } catch (e) {
        fail(tabId, e);
      }
    },

    copy: async (tabId, from, paths) => {
      const v = view(tabId);
      const b = v.browser;
      if (!b || paths.length === 0) return;
      const { policy } = get();
      try {
        const queued =
          from === 'local'
            ? await api.transferUpload(b.id, paths, v.remote.path, policy)
            : await api.transferDownload(b.id, paths, v.local.path, policy);
        // Events are the truth: a small file may already be running or done
        // by the time this reply arrives, and its «queued» copy must not win.
        queued.forEach((t) => {
          if (!get().transfers[t.id]) get().applyTransfer(t);
        });
        if (queued.length === 0) toast.info('Нечего передавать');
      } catch (e) {
        fail(tabId, e);
      }
    },

    uploadPaths: async (tabId, paths) => get().copy(tabId, 'local', paths),

    setPolicy: (policy) => set({ policy }),

    applyTransfer: (t) => {
      const prev = get().transfers[t.id];
      set((s) => ({ transfers: { ...s.transfers, [t.id]: t } }));
      onTransferChanged(prev, t);
      const tabs = Object.entries(get().views).filter(([, v]) => v.browser?.id === t.browserId);
      for (const [tabId, v] of tabs) {
        // A finished transfer changes the destination listing.
        if (t.state === 'done' && prev?.state !== 'done') {
          const side: Side = t.direction === 'upload' ? 'remote' : 'local';
          const dest = t.direction === 'upload' ? t.remotePath : t.localPath;
          if (parentPath(side, dest) === v[side].path) void get().refresh(tabId, side);
        }
        if (t.errorCode === 'sftp.disconnected') patchView(tabId, { disconnected: true });
      }
    },

    loadTransfers: async () => {
      const all = await api.transfersList();
      set({ transfers: Object.fromEntries(all.map((t) => [t.id, t])) });
    },
  };
});
