import {
  CheckMenuItem,
  Menu,
  MenuItem,
  Submenu,
  type AboutMetadata,
  type PredefinedMenuItemOptions,
} from '@tauri-apps/api/menu';

import { reportToCore } from '../boot';
import { useSnippetsPane } from '../features/snippets/paneStore';
import { useStatusBar } from '../layouts/statusBarStore';
import { useSidebar } from '../layouts/sidebarStore';
import { getTerm } from '../features/terminal/registry';
import { api } from '../ipc/api';
import { describeError } from '../ipc/errors';
import { activeSessionId, useLayout } from '../stores/layout';
import { useSessions } from '../stores/sessions';
import { useUi } from '../stores/ui';
import { LICENCE_NOTE } from './About';
import { runActionFrom } from './actions';
import {
  buildMenuModel,
  PRODUCT,
  type ActionEntry,
  type MenuContext,
  type MenuEntry,
  type MenuRole,
} from './menuModel';
import { OS } from './platform';
import { actionById, currentBindings, subscribeBindings } from './shortcuts';
import { useMainWindows } from './windows';

/**
 * The macOS menu bar, built from `menuModel` with Tauri's menu API and kept in
 * step with the bindings (Settings → Горячие клавиши) and with what can run
 * now (disabled, not hidden). Windows and Linux have no menu bar: the «≡»
 * button (`components/MainMenu.tsx`) shows the same model.
 *
 * Keys and menus. WKWebView hands a key press to the page first and passes
 * it to the menu bar only when the page did not take it (`preventDefault`;
 * wry 0.58 keeps WebKit's `performKeyEquivalent:` for a window's own WebView).
 * App's keydown listener runs every app chord by `KeyboardEvent.code` (so ⌘T
 * works on any keyboard layout) and takes it, so our items' key equivalents
 * act only when the WebView is not focused; keys the page leaves (⌘H, ⌘M,
 * ⌃⌘F, ⌘C/⌘V in a text field) reach the system items. Menu items show the
 * same chords and run the same `runAction` path; `runActionFrom` drops a
 * second run of one key press should both ever arrive. ⌘Q is the app's own
 * «Завершить» (the close question for live sessions); a predefined Quit would
 * end the app without it. Until this menu replaces it (a moment at start),
 * Tauri's default macOS menu is there, keeping Edit working.
 *
 * Several windows. macOS has one menu bar for the app. Every main window
 * builds its own menu (its state: tabs, session, checks), and the window
 * that got the focus last sets its menu as the app's (`menuOwner`, from the
 * shell's `jafari-terminal://main-focused`): so the menu bar always acts on the main
 * window in front, and stays on it while Settings is in front. A menu item
 * reaches only the window that made it (Tauri routes an item's events to the
 * creating WebView); a window that is not the owner ignores its own items as
 * well, for the moment between a focus change and the new menu.
 *
 * Copy and paste. Edit's text items are the system's (`copy:`, `paste:` …) so
 * text fields behave natively. In the terminal ⌘C/⌘V are app chords (copy the
 * xterm selection, paste with the multi-line guard) handled before the menu;
 * choosing Edit → Paste with the mouse sends a native paste event, which the
 * terminal routes through the same guard, and Edit → Copy reaches xterm's own
 * copy handler (`enableTerminalCopy`).
 */

/** Our chord's key → the accelerator key (`keyboard-types` Code names muda parses). */
const ACCEL_KEYS: Record<string, string> = {
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
};

const NAMED_KEYS = new Set([
  'Tab',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Insert',
  'Delete',
  'Space',
  'Enter',
  'Backspace',
  'Escape',
  'Slash',
  'Backslash',
  'Comma',
  'Period',
  'Semicolon',
  'Quote',
  'Backquote',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
]);

const ACCEL_MODS: Record<string, string> = {
  Ctrl: 'Ctrl',
  Alt: 'Alt',
  Shift: 'Shift',
  Meta: 'Cmd',
};
const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];

/**
 * A stored chord (`Shift+Meta+BracketRight`, built from `KeyboardEvent.code`)
 * as a Tauri accelerator (`Shift+Cmd+BracketRight`): physical keys, so the
 * menu shows the key the app listens to. Null when it has no accelerator form
 * (Tauri would silently drop an accelerator it cannot parse).
 */
export function toAccelerator(chord: string): string | null {
  const parts = chord.split('+');
  const key = parts.pop() ?? '';
  if (parts.some((m) => !(m in ACCEL_MODS))) return null;
  let code: string | null = null;
  if (/^[A-Z]$/.test(key)) code = `Key${key}`;
  else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
  else if (/^F([1-9]|1[0-2])$/.test(key)) code = key;
  else if (ACCEL_KEYS[key]) code = ACCEL_KEYS[key];
  else if (NAMED_KEYS.has(key)) code = key;
  if (!code) return null;
  const mods = MOD_ORDER.filter((m) => parts.includes(m)).map((m) => ACCEL_MODS[m]);
  return [...mods, code].join('+');
}

/** What decides availability, read from the stores. */
export function menuContext(): MenuContext {
  const sid = activeSessionId();
  return {
    view: useUi.getState().view,
    tabs: useLayout.getState().layout.tabs.length,
    session: sid !== null,
    logging: sid !== null && !!useSessions.getState().sessions[sid]?.logging,
    snippetsPane: useUi.getState().view === 'terminals' && useSnippetsPane.getState().open,
    statusBar: useStatusBar.getState().visible,
    sidebar: !useSidebar.getState().collapsed,
  };
}

type Predefined = PredefinedMenuItemOptions['item'];

const PREDEFINED: Record<Exclude<MenuRole, 'about'>, Predefined> = {
  services: 'Services',
  hide: 'Hide',
  hideOthers: 'HideOthers',
  showAll: 'ShowAll',
  undo: 'Undo',
  redo: 'Redo',
  cut: 'Cut',
  copy: 'Copy',
  paste: 'Paste',
  selectAll: 'SelectAll',
  minimize: 'Minimize',
  zoom: 'Maximize',
  fullscreen: 'Fullscreen',
  bringAllToFront: 'BringAllToFront',
};

/** A native item we keep for updates, with what it shows now. */
interface Live {
  entry: ActionEntry;
  item: MenuItem | CheckMenuItem;
  enabled: boolean;
  checked: boolean | undefined;
}

interface Built {
  menu: Menu;
  /** Our resources (menu, submenus, items), closed when replaced. */
  owned: { close(): Promise<void> }[];
  /** By path (`file/newTerminal`): an action may appear in two menus. */
  live: Map<string, Live>;
  /** Everything but enabled/checked: a change here means a new menu. */
  shape: string;
}

/**
 * The model without enabled/checked values (check items stay check items).
 * Labels and accelerators are in it: muda cannot remove an accelerator from a
 * macOS item, so a binding change builds the menu again.
 */
export function menuShape(model: readonly MenuEntry[]): string {
  return JSON.stringify(model, (k, v: unknown) =>
    k === 'enabled' ? undefined : k === 'checked' ? (v === undefined ? undefined : true) : v,
  );
}

async function aboutMetadata(): Promise<AboutMetadata> {
  try {
    const info = await api.appInfo();
    return { name: PRODUCT, version: info.version, copyright: LICENCE_NOTE };
  } catch {
    // The panel falls back to the bundle's name and version.
    return { name: PRODUCT, copyright: LICENCE_NOTE };
  }
}

async function build(model: readonly MenuEntry[], about: AboutMetadata): Promise<Built> {
  const owned: Built['owned'] = [];
  const live = new Map<string, Live>();

  type Child = MenuItem | CheckMenuItem | Submenu | PredefinedMenuItemOptions;
  const make = async (e: MenuEntry, path: string): Promise<Child> => {
    switch (e.type) {
      case 'separator':
        return { item: 'Separator' };
      case 'role':
        return { item: e.role === 'about' ? { About: about } : PREDEFINED[e.role], text: e.label };
      case 'action': {
        const def = actionById(e.id);
        const accelerator = e.chord ? toAccelerator(e.chord) : null;
        const key = `${path}/${e.id}`;
        const opts = {
          text: e.label,
          enabled: e.enabled,
          ...(accelerator ? { accelerator } : {}),
          action: () => {
            const rec = live.get(key);
            // A check item flips its own mark when chosen; the state decides it.
            if (rec && rec.checked !== undefined) rec.checked = !rec.checked;
            // Another window has the menu bar now: not ours to act on.
            if (def && useMainWindows.getState().menuOwner)
              void runActionFrom('menu', def).catch(report);
            schedule?.();
          },
        };
        const item =
          e.checked === undefined
            ? await MenuItem.new(opts)
            : await CheckMenuItem.new({ ...opts, checked: e.checked });
        owned.push(item);
        live.set(key, { entry: e, item, enabled: e.enabled, checked: e.checked });
        return item;
      }
      case 'submenu': {
        const items = await Promise.all(e.items.map((c) => make(c, `${path}/${e.id}`)));
        const sub = await Submenu.new({ text: e.label, items });
        owned.push(sub);
        if (e.nsRole === 'window') await sub.setAsWindowsMenuForNSApp();
        if (e.nsRole === 'help') await sub.setAsHelpMenuForNSApp();
        return sub;
      }
    }
  };

  const items = await Promise.all(model.map((e) => make(e, '')));
  const menu = await Menu.new({ items });
  owned.push(menu);
  return { menu, owned, live, shape: menuShape(model) };
}

function report(e: unknown) {
  reportToCore('warn', `menu bar: ${describeError(e)}`);
}

/**
 * Edit → Copy chosen with the mouse while a terminal is focused: WebKit enables
 * Copy for a DOM selection, or when the page cancels `beforecopy`; xterm keeps
 * its selection outside the DOM. Cancelling `beforecopy` for a terminal with a
 * selection enables the item; the `copy` event that follows is xterm's own
 * (it writes the selection). ⌘C never gets here: it is the app's copy chord.
 */
function enableTerminalCopy(): () => void {
  const onBeforeCopy = (e: Event) => {
    const host =
      e.target instanceof Element ? e.target.closest<HTMLElement>('.nx-term-host') : null;
    const sid = host?.dataset.session;
    if (sid && getTerm(sid)?.term.hasSelection()) e.preventDefault();
  };
  document.addEventListener('beforecopy', onBeforeCopy, true);
  return () => document.removeEventListener('beforecopy', onBeforeCopy, true);
}

/** Set while the menu bar runs: asks for a sync (after a check item was chosen). */
let schedule: (() => void) | null = null;
/** Menu work in order: one build or update at a time. */
let chain: Promise<void> = Promise.resolve();

/**
 * Installs the macOS menu bar and keeps it current; returns the stop function.
 * Elsewhere it does nothing (the «≡» menu reads the model when opened).
 */
export function startNativeMenu(): () => void {
  if (OS !== 'macos') return () => {};
  let stopped = false;
  let built: Built | null = null;
  let about: AboutMetadata | null = null;
  let queued = false;
  /** The menu this window last made the app's. */
  let installed: Menu | null = null;

  const sync = async () => {
    queued = false;
    if (stopped) return;
    const owner = useMainWindows.getState().menuOwner;
    const model = buildMenuModel('macos', currentBindings(), menuContext());
    if (!built || built.shape !== menuShape(model)) {
      about ??= await aboutMetadata();
      const next = await build(model, about);
      if (owner) {
        await next.menu.setAsAppMenu();
        installed = next.menu;
      }
      const old = built;
      built = next;
      // The old menu is out of the menu bar: release it (its ids are unique,
      // so its handlers going away does not touch the new ones).
      if (old) for (const r of old.owned) void r.close().catch(() => {});
      return;
    }
    // This window came to the front: its menu goes into the menu bar.
    if (owner && installed !== built.menu) {
      await built.menu.setAsAppMenu();
      installed = built.menu;
    }
    const updates: Promise<void>[] = [];
    const walk = (entries: readonly MenuEntry[], path: string) => {
      for (const e of entries) {
        if (e.type === 'submenu') walk(e.items, `${path}/${e.id}`);
        if (e.type !== 'action') continue;
        const rec = built?.live.get(`${path}/${e.id}`);
        if (!rec) continue;
        if (rec.enabled !== e.enabled) {
          rec.enabled = e.enabled;
          updates.push(rec.item.setEnabled(e.enabled));
        }
        if (e.checked !== undefined && rec.checked !== e.checked && 'setChecked' in rec.item) {
          rec.checked = e.checked;
          updates.push(rec.item.setChecked(e.checked));
        }
        rec.entry = e;
      }
    };
    walk(model, '');
    await Promise.all(updates);
  };

  // A menu bar that cannot be built (missing permission…) is not retried forever.
  let failures = 0;
  const request = () => {
    if (queued || stopped || failures >= 3) return;
    queued = true;
    chain = chain.then(sync).catch((e: unknown) => {
      failures += 1;
      report(e);
    });
  };
  schedule = request;

  let lastContext = '';
  const onState = () => {
    const key = JSON.stringify(menuContext());
    if (key === lastContext) return;
    lastContext = key;
    request();
  };
  const stops = [
    subscribeBindings(request),
    useMainWindows.subscribe((s, prev) => {
      if (s.menuOwner === prev.menuOwner) return;
      // Another window put its menu in; ours goes back in when we are in front.
      if (!s.menuOwner) installed = null;
      request();
    }),
    useLayout.subscribe(onState),
    useUi.subscribe(onState),
    useSessions.subscribe(onState),
    useSnippetsPane.subscribe(onState),
    useStatusBar.subscribe(onState),
    useSidebar.subscribe(onState),
    enableTerminalCopy(),
  ];
  onState();

  return () => {
    stopped = true;
    if (schedule === request) schedule = null;
    for (const s of stops) s();
  };
}

/** Tests only: resolves once the queued menu work is done. */
export async function settleNativeMenu(): Promise<void> {
  let current: Promise<void>;
  do {
    current = chain;
    await current;
    // Store updates during the work may have queued more.
    await new Promise((r) => setTimeout(r, 0));
  } while (current !== chain);
}
