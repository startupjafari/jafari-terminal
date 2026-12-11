import { getCurrentWindow } from '@tauri-apps/api/window';

import { openSftpTab } from '../features/files/openSftp';
import { openPalette } from '../features/palette/mode';
import { openShortcuts } from '../features/shortcuts/store';
import { requestNewSnippet, toggleSnippetsPane } from '../features/snippets/paneStore';
import { toggleLogging } from '../features/terminal/logging';
import { getTerm } from '../features/terminal/registry';
import { describeError } from '../ipc/errors';
import { useBroadcast } from '../stores/broadcast';
import { activeSessionId, useLayout } from '../stores/layout';
import { pasteInto, useSessions } from '../stores/sessions';
import { useSettings } from '../stores/settings';
import { toast } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { useStatusBar } from '../layouts/statusBarStore';
import { openAbout } from './About';
import { openAuxWindow } from './auxWindows';
import { markQuit } from './background';
import { requestQuit } from './closeGuard';
import { isMac } from './platform';
import { appShortcutDef, type ActionDef, type AppAction } from './shortcuts';
import { openNewWindow, useMainWindows } from './windows';

/** Terminal font size bounds, as the core validates them (`terminal.fontSize`). */
export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 32;
export const FONT_SIZE_DEFAULT = 13;

export function zoomedFontSize(current: number, delta: 1 | -1 | 0): number {
  if (delta === 0) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(current) + delta));
}

// One save at a time: a held ⌘= / Ctrl+= steps from the saved size each time.
let zoomQueue: Promise<void> = Promise.resolve();

function zoomFont(delta: 1 | -1 | 0): Promise<void> {
  zoomQueue = zoomQueue.then(async () => {
    const settings = useSettings.getState().settings;
    if (!settings) return;
    const fontSize = zoomedFontSize(settings.terminal.fontSize, delta);
    if (fontSize === settings.terminal.fontSize) return;
    try {
      // Open terminals follow the saved settings (App's live-apply effect).
      await useSettings.getState().save({ terminal: { fontSize } });
    } catch (e) {
      toast.error(describeError(e));
    }
  });
  return zoomQueue;
}

/** Where a command came from: a key press in the WebView or a menu (native or «≡»). */
export type ActionSource = 'keyboard' | 'menu';

/**
 * The same action from the other source this soon after is one key press seen
 * twice (a native menu key equivalent and the WebView keydown), never two.
 * WKWebView gives the page the key first and the menu only what the page did
 * not take (`preventDefault`), so this should never trigger; it is the guard
 * should a WebKit version deliver both.
 */
const ECHO_MS = 250;
let lastRun: { id: string; source: ActionSource; at: number } | null = null;

/** Runs a registry action from a key press or a menu item (see `ECHO_MS`). */
export function runActionFrom(source: ActionSource, def: ActionDef): Promise<void> {
  const now = performance.now();
  if (lastRun && lastRun.id === def.id && lastRun.source !== source && now - lastRun.at < ECHO_MS)
    return Promise.resolve();
  lastRun = { id: def.id, source, at: now };
  return runAction(def.action);
}

/**
 * The main window's keydown listener for app shortcuts (bubble phase, on
 * `window`). Taken here (preventDefault), an app chord does not reach the
 * macOS menu bar as well: WKWebView offers the menu only what the page left
 * (menu.ts).
 *
 * A key the focused element already took (`defaultPrevented`) is that
 * element's, not the app's: React and CodeMirror handlers run before this
 * listener, so a file panel's Ctrl+H (dot files) and Alt+←/→ (its history),
 * a table's Ctrl+A or the editor's Ctrl+F never also open «Домой», move the
 * pane focus or the terminal search. App chords the terminal lets through
 * (`setAppChordFilter`) are not prevented by xterm.
 */
export function onAppKeydown(e: KeyboardEvent): void {
  if (e.defaultPrevented) return;
  const def = appShortcutDef(e);
  if (!def) return;
  e.preventDefault();
  e.stopPropagation();
  void runActionFrom('keyboard', def);
}

/** Tests only. */
export function resetActionEcho() {
  lastRun = null;
}

async function windowCall(f: (w: ReturnType<typeof getCurrentWindow>) => Promise<unknown>) {
  try {
    await f(getCurrentWindow());
  } catch (e) {
    toast.error(describeError(e));
  }
}

/** Executes an application action (from a shortcut or the Command Palette). */
export async function runAction(action: AppAction): Promise<void> {
  const layout = useLayout.getState();
  const inTerminals = useUi.getState().view === 'terminals';
  switch (action.type) {
    case 'nav':
      useUi.getState().setView(action.view);
      return;
    case 'newTerminal':
      useUi.getState().setView('terminals');
      await layout.newTab({ type: 'local', shellId: null });
      return;
    case 'closePane': {
      const tab = layout.layout.tabs.find((t) => t.id === layout.layout.activeTab);
      // An SFTP tab has no panes: the shortcut closes the tab (its channel).
      if (inTerminals && tab)
        await (tab.kind === 'sftp' ? layout.closeTab(tab.id) : layout.closePane(tab.activePane));
      return;
    }
    case 'home':
      useUi.getState().setView('home');
      return;
    case 'closeTab': {
      const tab = layout.layout.tabs.find((t) => t.id === layout.layout.activeTab);
      // Домой cannot be closed; pinned tabs close from their menu only.
      if (inTerminals && tab && !tab.pinned) await layout.closeTab(tab.id);
      return;
    }
    case 'focusFilter':
      useUi.getState().requestFilter();
      return;
    case 'openSftp': {
      const sid = activeSessionId();
      const session = sid ? useSessions.getState().sessions[sid] : undefined;
      if (!sid || session?.kind.type !== 'ssh' || session.state !== 'connected')
        return toast.info('Нет подключённого SSH-сервера');
      await openSftpTab({ sessionId: sid });
      return;
    }
    case 'debugGrid':
      useUi.getState().toggleDebugGrid();
      return;
    case 'nextTab':
    case 'prevTab':
      // From Домой (or another view) the first move shows the current tab.
      if (!inTerminals && layout.layout.tabs.length > 0) useUi.getState().setView('terminals');
      else layout.cycleTab(action.type === 'nextTab' ? 1 : -1);
      return;
    case 'gotoTab':
      if (action.index < layout.layout.tabs.length) {
        useUi.getState().setView('terminals');
        layout.gotoTab(action.index);
      }
      return;
    case 'moveTab':
      layout.moveActiveTab(action.delta);
      return;
    case 'renameTab':
      // The tab bar renames in place: it has to be on screen.
      useUi.getState().setView('terminals');
      useUi.getState().requestRename();
      return;
    case 'split':
      if (inTerminals) await layout.split(action.direction);
      return;
    case 'focusPane':
      if (inTerminals) layout.focusDirection(action.dir);
      return;
    case 'resizePane':
      if (inTerminals) layout.resizeActive(action.delta);
      return;
    case 'saveWorkspace':
      useUi.getState().setView('terminals');
      useUi.getState().requestSaveWorkspace();
      return;
    case 'copy': {
      const sid = activeSessionId();
      const sel = sid ? getTerm(sid)?.term.getSelection() : '';
      if (!sel) return;
      try {
        await navigator.clipboard.writeText(sel);
      } catch {
        toast.error('Нет доступа к буферу обмена');
      }
      return;
    }
    case 'palette':
      openPalette('all');
      return;
    case 'connect':
      openPalette('connect');
      return;
    case 'openWorkspace':
      openPalette('workspaces');
      return;
    // Closing asks first when sessions are live (CloseRequested → close
    // guard): this window's own, or all of them when it is the last one.
    // A predefined Quit item would not ask.
    case 'closeWindow':
      return windowCall((w) => w.close());
    case 'newWindow':
      return openNewWindow();
    // Several windows: one question for all their sessions, then the app
    // ends (`requestQuit`, an exit — never background mode). One window:
    // quitting is closing it, told to the shell first so the close is not
    // turned into background mode (tray.rs).
    case 'quit':
      if (useMainWindows.getState().windows.length > 1) return requestQuit();
      return windowCall(async (w) => {
        await markQuit();
        await w.close();
      });
    case 'minimize':
      return windowCall((w) => w.minimize());
    case 'toggleFullscreen':
      return windowCall(async (w) => w.setFullscreen(!(await w.isFullscreen())));
    case 'about':
      openAbout();
      return;
    case 'showShortcuts':
      openShortcuts();
      return;
    case 'create':
      // Snippets are made in their pane next to the terminal.
      if (action.what === 'snippet') requestNewSnippet();
      else useUi.getState().requestCreate(action.what);
      return;
    case 'search': {
      const sid = activeSessionId();
      if (!sid) return toast.info('Нет открытого терминала');
      useUi.getState().setView('terminals');
      useUi.getState().setSearch(sid);
      return;
    }
    case 'snippetPicker':
      useUi.getState().setSnippetPicker(true);
      return;
    case 'toggleSnippetsPane':
      toggleSnippetsPane();
      return;
    case 'broadcast':
      useUi.getState().setView('terminals');
      useBroadcast.getState().setPicking(true);
      return;
    case 'toggleLogging': {
      const sid = activeSessionId();
      if (!sid) return toast.info('Нет открытого терминала');
      toggleLogging(sid);
      return;
    }
    // Their own windows (focused if open); the core makes them (auxWindows.ts).
    case 'settings':
    case 'diagnostics':
      return openAuxWindow(action.type).catch((e: unknown) => {
        toast.error(describeError(e));
      });
    case 'toggleStatusBar':
      useStatusBar.getState().toggle();
      return;
    case 'fontZoom':
      return zoomFont(action.delta);
    case 'paste': {
      const sid = activeSessionId();
      if (!sid) return;
      let text: string;
      try {
        text = await navigator.clipboard.readText();
      } catch {
        toast.info(
          isMac
            ? 'Буфер обмена недоступен для чтения — вставьте через меню (Edit → Paste)'
            : 'Буфер обмена недоступен для чтения — используйте Shift+Insert',
        );
        return;
      }
      if (text) pasteInto(sid, text);
      return;
    }
  }
}
