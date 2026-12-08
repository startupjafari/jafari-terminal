import { useSyncExternalStore } from 'react';

import type { Direction } from '../features/workspace/layout';
import type { View } from '../stores/ui';
import { formatChord, isMac, OS, type Os } from './platform';

/**
 * Application actions and their keyboard chords, per OS. On Windows and Linux
 * Ctrl+<letter> belongs to the shell, so defaults use Ctrl+Shift+<key>
 * (terminal-app convention) and Alt+<digit/arrow>. On macOS ⌘ is the main
 * modifier (Apple HIG) and never reaches the shell (ADR-0014, 2026-12).
 * The user can rebind any action (Settings → Горячие клавиши); custom chords
 * must also stay out of the shell's way (see `validateChord`).
 *
 * Chords are stored layout-independent, modifiers in the order
 * Ctrl+Alt+Shift+Meta (`Shift+Meta+P` is ⇧⌘P); `formatChord` writes them for
 * people.
 */
export type AppAction =
  | { type: 'nav'; view: View }
  | { type: 'newTerminal' }
  | { type: 'closePane' }
  | { type: 'nextTab' }
  | { type: 'prevTab' }
  | { type: 'gotoTab'; index: number }
  | { type: 'moveTab'; delta: 1 | -1 }
  | { type: 'renameTab' }
  | { type: 'split'; direction: 'row' | 'column' }
  | { type: 'focusPane'; dir: Direction }
  | { type: 'resizePane'; delta: number }
  | { type: 'saveWorkspace' }
  | { type: 'copy' }
  | { type: 'paste' }
  | { type: 'palette' }
  | { type: 'search' }
  | { type: 'snippetPicker' }
  /** Show/hide the snippets pane next to the terminal. */
  | { type: 'toggleSnippetsPane' }
  | { type: 'broadcast' }
  | { type: 'toggleLogging' }
  /** The Settings window (⌘, / Ctrl+,). */
  | { type: 'settings' }
  /** The Diagnostics window (Справка). */
  | { type: 'diagnostics' }
  /** Show/hide the main window's status bar (Вид). */
  | { type: 'toggleStatusBar' }
  /** Collapse the sidebar to its rail / show it again (Вид). */
  | { type: 'toggleSidebar' }
  /** The pinned Домой tab (features/home). */
  | { type: 'home' }
  /** Close the active tab (every pane of it). */
  | { type: 'closeTab' }
  /** Keyboard focus to the sidebar's server filter. */
  | { type: 'focusFilter' }
  /** An SFTP tab on the active tab's SSH server. */
  | { type: 'openSftp' }
  /** The 4 px debug grid over the window. */
  | { type: 'debugGrid' }
  /** The servers view's inspector pane (Вид). */
  | { type: 'toggleInspector' }
  /** Terminal font size: +1 / −1 point, 0 = back to the default. */
  | { type: 'fontZoom'; delta: 1 | -1 | 0 }
  | { type: 'create'; what: 'server' | 'tunnel' | 'snippet' | 'group' }
  /** The palette narrowed to servers (File → Подключиться…). */
  | { type: 'connect' }
  /** The palette narrowed to saved workspaces. */
  | { type: 'openWorkspace' }
  /** Another main window with one local terminal (`app/windows.ts`). */
  | { type: 'newWindow' }
  /** Close this main window: through the close-with-sessions question. */
  | { type: 'closeWindow' }
  /** Quit: one question for the live sessions of every window, then exit. */
  | { type: 'quit' }
  | { type: 'minimize' }
  | { type: 'toggleFullscreen' }
  | { type: 'about' }
  /** The «Сочетания клавиш» window (Справка). */
  | { type: 'showShortcuts' };

/**
 * Main-area sections in sidebar/rail order; Ctrl+Shift+<n> (⌥⌘<n> on macOS)
 * opens the n-th.
 */
export const SECTIONS: View[] = ['terminals', 'servers', 'tunnels', 'history'];
// Former sections have new homes: SFTP is a tab (`openSftpTab`), snippets a
// pane next to the terminal (`toggleSnippetsPane`), Settings and Diagnostics
// their own windows (`settings`, `diagnostics`).

export const VIEW_LABELS: Record<View, string> = {
  home: 'Домой',
  terminals: 'Терминалы',
  servers: 'Серверы',
  tunnels: 'Туннели',
  history: 'История подключений',
  // ── s7c: automation page ──
  automation: 'Автоматизация',
  // ── end s7c ──
  connections: 'Серверы',
  diagnostics: 'Диагностика',
  settings: 'Настройки',
};

const SECTION_KEYWORDS: Partial<Record<View, string>> = {
  servers: 'servers hosts ssh profiles groups',
  tunnels: 'tunnels port forwarding socks',
  history: 'history recent connections',
};

/**
 * The registry id of a section's action: `nav.<view>`; History keeps the id
 * it had as a palette command (`history`), so its custom binding survives.
 */
export function sectionActionId(view: View): string {
  return view === 'history' ? 'history' : `nav.${view}`;
}

export interface ActionDef {
  /** Stable id, also the key in `settings.keybindings`. */
  readonly id: string;
  readonly label: string;
  readonly group: string;
  /** Default chord on the current OS, or null (palette only). */
  readonly chord: string | null;
  /** More default chords (Ctrl+Tab next to ⇧⌘]); dropped once the action is rebound. */
  readonly also: readonly string[];
  /** `chord` on a given OS (menu models are built per OS). */
  chordOn(os: Os): string | null;
  /** `also` on a given OS. */
  alsoOn(os: Os): readonly string[];
  readonly action: AppAction;
  /** English words for the palette search (works with any keyboard layout). */
  readonly keywords?: string;
}

/**
 * An action with its defaults: `pc` on Windows/Linux, `mac` on macOS;
 * `win` / `linux` override `pc` where the two differ (quit: Ctrl+Shift+Q is
 * GNOME's, Windows closes with Alt+F4 on its own).
 */
interface Spec {
  id: string;
  label: string;
  group: string;
  pc: string | null;
  mac: string | null;
  win?: string | null;
  linux?: string | null;
  pcAlso?: string[];
  macAlso?: string[];
  action: AppAction;
  keywords?: string;
}

function def({ pc, mac, win, linux, pcAlso = [], macAlso = [], ...rest }: Spec): ActionDef {
  const chordOn = (os: Os): string | null => {
    if (os === 'macos') return mac;
    if (os === 'windows' && win !== undefined) return win;
    if (os === 'linux' && linux !== undefined) return linux;
    return pc;
  };
  const alsoOn = (os: Os): readonly string[] => (os === 'macos' ? macAlso : pcAlso);
  // Getters, so tests can switch the OS (`setOsForTesting`) after import.
  return {
    ...rest,
    get chord() {
      return chordOn(OS);
    },
    get also() {
      return alsoOn(OS);
    },
    chordOn,
    alsoOn,
  };
}

const DIRS: [Direction, string, string][] = [
  ['left', 'Left', 'влево'],
  ['right', 'Right', 'вправо'],
  ['up', 'Up', 'вверх'],
  ['down', 'Down', 'вниз'],
];

const SPECS: Spec[] = [
  {
    id: 'palette',
    label: 'Палитра команд',
    group: 'Общее',
    pc: 'Ctrl+Shift+P',
    mac: 'Shift+Meta+P',
    keywords: 'command palette',
    action: { type: 'palette' },
  },
  {
    id: 'settings',
    label: 'Настройки',
    group: 'Общее',
    pc: 'Ctrl+Comma',
    mac: 'Meta+Comma',
    keywords: 'settings preferences options',
    action: { type: 'settings' },
  },
  ...SECTIONS.map((view, i): Spec => ({
    id: sectionActionId(view),
    label: `Открыть раздел «${VIEW_LABELS[view]}»`,
    group: 'Разделы',
    pc: `Ctrl+Shift+${i + 1}`,
    mac: `Alt+Meta+${i + 1}`,
    keywords: `open section ${view} ${SECTION_KEYWORDS[view] ?? ''}`.trim(),
    action: { type: 'nav', view },
  })),
  {
    id: 'create.server',
    label: 'Добавить сервер',
    group: 'Создать',
    pc: null,
    mac: null,
    keywords: 'add new server ssh profile host',
    action: { type: 'create', what: 'server' },
  },
  {
    id: 'create.tunnel',
    label: 'Новый туннель',
    group: 'Создать',
    pc: null,
    mac: null,
    keywords: 'add new tunnel port forward socks',
    action: { type: 'create', what: 'tunnel' },
  },
  {
    id: 'create.snippet',
    label: 'Новый сниппет',
    group: 'Создать',
    pc: null,
    mac: null,
    keywords: 'add new snippet command',
    action: { type: 'create', what: 'snippet' },
  },
  {
    id: 'create.group',
    label: 'Новая группа серверов',
    group: 'Создать',
    pc: null,
    mac: null,
    keywords: 'add new group folder',
    action: { type: 'create', what: 'group' },
  },
  {
    id: 'newTerminal',
    label: 'Новый терминал',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+T',
    mac: 'Meta+T',
    keywords: 'new terminal tab shell',
    action: { type: 'newTerminal' },
  },
  {
    id: 'closePane',
    label: 'Закрыть панель',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+W',
    mac: 'Meta+W',
    keywords: 'close pane',
    action: { type: 'closePane' },
  },
  // The redesign's table (ADR-0020): Ctrl+<key> on Windows/Linux for the
  // main window's everyday moves. These chords are taken from the shell
  // (Ctrl+W, Ctrl+K, Ctrl+F … no longer reach it); rebind in Settings.
  {
    id: 'home',
    label: 'Домой',
    group: 'Вкладки',
    pc: 'Ctrl+H',
    pcAlso: ['Ctrl+1'],
    // ⌘H hides the app on macOS.
    mac: 'Shift+Meta+H',
    macAlso: ['Meta+1'],
    keywords: 'home start page dashboard',
    action: { type: 'home' },
  },
  {
    id: 'closeTab',
    label: 'Закрыть вкладку',
    group: 'Вкладки',
    pc: 'Ctrl+W',
    mac: null,
    keywords: 'close tab',
    action: { type: 'closeTab' },
  },
  {
    id: 'focusFilter',
    label: 'Фильтр серверов',
    group: 'Общее',
    pc: 'Ctrl+K',
    mac: 'Meta+K',
    keywords: 'filter servers find sidebar',
    action: { type: 'focusFilter' },
  },
  {
    id: 'openSftp',
    label: 'SFTP к текущему серверу',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+S',
    mac: 'Shift+Meta+S',
    keywords: 'sftp files transfer current server',
    action: { type: 'openSftp' },
  },
  {
    id: 'debugGrid',
    label: 'Отладочная сетка 4 px',
    group: 'Окно',
    pc: 'Ctrl+Shift+G',
    mac: 'Shift+Meta+G',
    keywords: 'debug grid layout symmetry',
    action: { type: 'debugGrid' },
  },
  {
    id: 'nextTab',
    label: 'Следующая вкладка',
    group: 'Вкладки',
    pc: 'Ctrl+Tab',
    mac: 'Shift+Meta+BracketRight',
    macAlso: ['Ctrl+Tab'],
    keywords: 'next tab',
    action: { type: 'nextTab' },
  },
  {
    id: 'prevTab',
    label: 'Предыдущая вкладка',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+Tab',
    mac: 'Shift+Meta+BracketLeft',
    macAlso: ['Ctrl+Shift+Tab'],
    keywords: 'previous tab',
    action: { type: 'prevTab' },
  },
  // Домой is tab 1 (Ctrl+1): session tabs are 2–9.
  ...Array.from({ length: 8 }, (_, i): Spec => ({
    id: `gotoTab.${i + 1}`,
    label: `Перейти на вкладку ${i + 2}`,
    group: 'Вкладки',
    pc: `Ctrl+${i + 2}`,
    mac: `Meta+${i + 2}`,
    keywords: `go to tab ${i + 2}`,
    action: { type: 'gotoTab', index: i },
  })),
  {
    id: 'moveTab.left',
    label: 'Сдвинуть вкладку влево',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+PageUp',
    mac: 'Shift+Meta+Left',
    keywords: 'move tab left',
    action: { type: 'moveTab', delta: -1 },
  },
  {
    id: 'moveTab.right',
    label: 'Сдвинуть вкладку вправо',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+PageDown',
    mac: 'Shift+Meta+Right',
    keywords: 'move tab right',
    action: { type: 'moveTab', delta: 1 },
  },
  {
    id: 'renameTab',
    label: 'Переименовать вкладку',
    group: 'Вкладки',
    pc: 'Ctrl+Shift+R',
    mac: 'Shift+Meta+R',
    keywords: 'rename tab',
    action: { type: 'renameTab' },
  },
  {
    id: 'saveWorkspace',
    label: 'Сохранить workspace',
    group: 'Вкладки',
    // Ctrl+Shift+S is SFTP now (ADR-0020).
    pc: 'Ctrl+Alt+S',
    mac: 'Alt+Meta+S',
    keywords: 'save workspace',
    action: { type: 'saveWorkspace' },
  },
  {
    id: 'split.right',
    label: 'Разделить вправо',
    group: 'Панели',
    pc: 'Ctrl+Shift+D',
    mac: 'Meta+D',
    keywords: 'split right vertical',
    action: { type: 'split', direction: 'row' },
  },
  {
    id: 'split.down',
    label: 'Разделить вниз',
    group: 'Панели',
    pc: 'Ctrl+Shift+E',
    mac: 'Shift+Meta+D',
    keywords: 'split down horizontal',
    action: { type: 'split', direction: 'column' },
  },
  ...DIRS.map(([dir, key, ru]): Spec => ({
    id: `focusPane.${dir}`,
    label: `Фокус на панель ${ru}`,
    group: 'Панели',
    pc: `Alt+${key}`,
    mac: `Alt+Meta+${key}`,
    keywords: `focus pane ${dir}`,
    action: { type: 'focusPane', dir },
  })),
  ...DIRS.map(([dir, key, ru]): Spec => ({
    id: `resizePane.${dir}`,
    label: `Граница панели ${ru}`,
    group: 'Панели',
    pc: `Alt+Shift+${key}`,
    mac: `Ctrl+Meta+${key}`,
    keywords: `resize pane ${dir}`,
    action: { type: 'resizePane', delta: dir === 'right' || dir === 'down' ? 0.05 : -0.05 },
  })),
  {
    id: 'copy',
    label: 'Копировать выделение',
    group: 'Терминал',
    pc: 'Ctrl+Shift+C',
    mac: 'Meta+C',
    keywords: 'copy selection',
    action: { type: 'copy' },
  },
  {
    id: 'paste',
    label: 'Вставить',
    group: 'Терминал',
    pc: 'Ctrl+Shift+V',
    mac: 'Meta+V',
    keywords: 'paste',
    action: { type: 'paste' },
  },
  {
    id: 'search',
    label: 'Поиск в терминале',
    group: 'Терминал',
    pc: 'Ctrl+F',
    pcAlso: ['Ctrl+Shift+F'],
    mac: 'Meta+F',
    keywords: 'search find terminal',
    action: { type: 'search' },
  },
  {
    id: 'snippetPicker',
    label: 'Вставить сниппет',
    group: 'Терминал',
    pc: 'Ctrl+Shift+L',
    mac: 'Shift+Meta+L',
    keywords: 'snippet insert',
    action: { type: 'snippetPicker' },
  },
  {
    id: 'broadcast',
    label: 'Broadcast: выбрать сессии / выключить',
    group: 'Терминал',
    pc: 'Ctrl+Shift+B',
    mac: 'Shift+Meta+B',
    keywords: 'broadcast multiple sessions',
    action: { type: 'broadcast' },
  },
  {
    id: 'toggleLogging',
    label: 'Запись лога сессии: вкл/выкл',
    group: 'Терминал',
    pc: null,
    mac: null,
    keywords: 'log logging record session',
    action: { type: 'toggleLogging' },
  },
  {
    id: 'fontZoomIn',
    label: 'Шрифт терминала крупнее',
    group: 'Терминал',
    // Ctrl++ / ⌘+ is the same key with Shift on most layouts.
    pc: 'Ctrl+Equal',
    pcAlso: ['Ctrl+Shift+Equal'],
    mac: 'Meta+Equal',
    macAlso: ['Shift+Meta+Equal'],
    keywords: 'font zoom in bigger larger size',
    action: { type: 'fontZoom', delta: 1 },
  },
  {
    id: 'fontZoomOut',
    label: 'Шрифт терминала мельче',
    group: 'Терминал',
    pc: 'Ctrl+Minus',
    mac: 'Meta+Minus',
    keywords: 'font zoom out smaller size',
    action: { type: 'fontZoom', delta: -1 },
  },
  {
    id: 'fontZoomReset',
    label: 'Шрифт терминала по умолчанию',
    group: 'Терминал',
    pc: 'Ctrl+0',
    mac: 'Meta+0',
    keywords: 'font zoom reset default actual size',
    action: { type: 'fontZoom', delta: 0 },
  },
  // Added with the menu bar (2026-12). Kept last: where a custom binding of an
  // older action already uses one of these chords, the older action keeps it.
  {
    id: 'connect',
    label: 'Новое подключение…',
    group: 'Общее',
    pc: 'Ctrl+T',
    pcAlso: ['Ctrl+Shift+O'],
    mac: 'Meta+O',
    keywords: 'connect open ssh server host',
    action: { type: 'connect' },
  },
  {
    id: 'openWorkspace',
    label: 'Открыть workspace…',
    group: 'Вкладки',
    pc: null,
    mac: null,
    keywords: 'open workspace layout',
    action: { type: 'openWorkspace' },
  },
  {
    id: 'closeWindow',
    label: 'Закрыть окно',
    group: 'Окно',
    pc: null,
    mac: 'Shift+Meta+W',
    keywords: 'close window',
    action: { type: 'closeWindow' },
  },
  {
    id: 'minimize',
    label: 'Свернуть окно',
    group: 'Окно',
    // ⌘M: the Window menu's own Minimize (macOS keeps it, see MAC_RESERVED).
    pc: null,
    mac: null,
    keywords: 'minimize window hide',
    action: { type: 'minimize' },
  },
  {
    id: 'toggleFullscreen',
    label: 'На весь экран',
    group: 'Окно',
    pc: 'F11',
    // ⌃⌘F (and 🌐F): the View menu's system item, native Full Screen.
    mac: null,
    keywords: 'full screen fullscreen',
    action: { type: 'toggleFullscreen' },
  },
  {
    id: 'toggleInspector',
    label: 'Скрыть/показать инспектор',
    group: 'Окно',
    // ⌥⌘I: macOS's Show/Hide Inspector; Ctrl+Shift+I is the WebView's dev tools elsewhere.
    pc: null,
    mac: 'Alt+Meta+I',
    keywords: 'inspector toggle show hide details properties server',
    action: { type: 'toggleInspector' },
  },
  {
    id: 'quit',
    label: 'Выйти из Jafari Terminal',
    group: 'Окно',
    pc: null,
    linux: 'Ctrl+Shift+Q',
    mac: 'Meta+Q',
    keywords: 'quit exit close app',
    action: { type: 'quit' },
  },
  {
    id: 'showShortcuts',
    label: 'Сочетания клавиш',
    group: 'Справка',
    // Ctrl+? (GNOME HIG «Keyboard Shortcuts»).
    pc: 'Ctrl+Shift+Slash',
    mac: null,
    keywords: 'keyboard shortcuts hotkeys keybindings help',
    action: { type: 'showShortcuts' },
  },
  {
    id: 'diagnostics',
    label: 'Диагностика',
    group: 'Справка',
    pc: null,
    mac: null,
    keywords: 'diagnostics report check connection probe version support',
    action: { type: 'diagnostics' },
  },
  {
    id: 'toggleStatusBar',
    label: 'Строка состояния',
    group: 'Окно',
    pc: null,
    mac: null,
    keywords: 'status bar statusbar show hide footer',
    action: { type: 'toggleStatusBar' },
  },
  {
    id: 'toggleSidebar',
    label: 'Боковая панель',
    group: 'Окно',
    // No default chord: Ctrl+B is tmux's prefix, terminals need it.
    pc: null,
    mac: null,
    keywords: 'sidebar collapse expand hide show panel',
    action: { type: 'toggleSidebar' },
  },
  {
    id: 'about',
    label: 'О программе',
    group: 'Справка',
    pc: null,
    mac: null,
    keywords: 'about version licence license',
    action: { type: 'about' },
  },
  {
    id: 'toggleSnippetsPane',
    label: 'Панель сниппетов',
    group: 'Терминал',
    // Ctrl+Shift+L / ⇧⌘L stay with the quick picker.
    pc: 'Ctrl+Shift+Y',
    mac: 'Ctrl+Meta+L',
    keywords: 'snippets pane panel show hide toggle',
    action: { type: 'toggleSnippetsPane' },
  },
  // Phase 5 (several windows). ⌘N is File → New Window in macOS apps;
  // Ctrl+Shift+N is the terminal-app «new window» elsewhere (GNOME Terminal,
  // Windows Terminal), and Ctrl+N stays with the shell.
  {
    id: 'newWindow',
    label: 'Новое окно',
    group: 'Окно',
    pc: 'Ctrl+Shift+N',
    mac: 'Meta+N',
    keywords: 'new window',
    action: { type: 'newWindow' },
  },
];

export const ACTIONS: readonly ActionDef[] = SPECS.map(def);

const BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));

type Chord = Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code' | 'key'> & {
  /** Where the key went (a text field keeps its editing keys). */
  target?: EventTarget | null;
};

const CODE_NAMES: Record<string, string> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Slash: 'Slash',
  Backslash: 'Backslash',
  Comma: 'Comma',
  Period: 'Period',
  Semicolon: 'Semicolon',
  Quote: 'Quote',
  Backquote: 'Backquote',
  Minus: 'Minus',
  Equal: 'Equal',
  BracketLeft: 'BracketLeft',
  BracketRight: 'BracketRight',
};

/** Layout-independent chord text (`Ctrl+Shift+T`), or null for bare modifiers. */
export function chordOf(e: Chord): string | null {
  let key: string | null = null;
  const c = e.code;
  if (/^Key[A-Z]$/.test(c)) key = c.slice(3);
  else if (/^Digit[0-9]$/.test(c)) key = c.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(c)) key = c;
  else if (CODE_NAMES[c]) key = CODE_NAMES[c];
  else if (
    [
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
    ].includes(c)
  )
    key = c;
  if (!key) return null;
  const mods = [
    e.ctrlKey && 'Ctrl',
    e.altKey && 'Alt',
    e.shiftKey && 'Shift',
    e.metaKey && 'Meta',
  ].filter(Boolean);
  return [...mods, key].join('+');
}

const MODS = ['Ctrl', 'Alt', 'Shift', 'Meta'];

/** Modifiers in the stored order (Ctrl+Alt+Shift+Meta), whatever came in. */
function normalize(chord: string): string {
  const parts = chord.split('+');
  const key = parts.pop() ?? '';
  return [...MODS.filter((m) => parts.includes(m)), key].join('+');
}

/** ⌘ chords macOS (or its standard app menu) takes before the app sees them. */
const MAC_RESERVED = new Set([
  'Meta+Q',
  'Shift+Meta+Q',
  'Alt+Shift+Meta+Q',
  'Ctrl+Meta+Q',
  'Meta+H',
  'Alt+Meta+H',
  'Meta+M',
  'Alt+Meta+M',
  'Meta+Tab',
  'Shift+Meta+Tab',
  'Meta+Space',
  'Alt+Meta+Space',
  'Ctrl+Meta+Space',
  'Meta+Backquote',
  'Shift+Meta+Backquote',
  'Ctrl+Meta+F',
  'Ctrl+Meta+D',
  'Alt+Meta+D',
  'Shift+Meta+3',
  'Shift+Meta+4',
  'Shift+Meta+5',
  'Shift+Meta+Slash',
]);

/**
 * Custom chords must not take keys the shell needs: they need Ctrl+Shift,
 * Alt (with something other than a letter — Alt+letter is readline) or
 * Ctrl+Alt. On macOS ⌘ never reaches the shell, so any ⌘ chord is fine
 * except the ones macOS keeps; elsewhere Meta (Win/Super) belongs to the
 * system. Returns a reason or null when fine.
 */
export function validateChord(chord: string, os: Os = OS): string | null {
  const parts = chord.split('+');
  const key = parts[parts.length - 1] ?? '';
  const mods = parts.slice(0, -1);
  const has = (m: string) => mods.includes(m);
  const mac = os === 'macos';
  if (!key || mods.some((m) => !MODS.includes(m))) return 'Неизвестное сочетание';
  if (key === 'Escape' || key === 'Enter' || key === 'Backspace')
    return 'Эта клавиша нужна терминалу';
  if (has('Meta')) {
    if (!mac) return `Клавиша ${os === 'windows' ? 'Win' : 'Super'} не поддерживается`;
    if (MAC_RESERVED.has(normalize(chord))) return 'Это сочетание занято macOS';
    return null;
  }
  if (has('Ctrl') && (has('Shift') || has('Alt'))) return null;
  if (has('Alt') && !has('Ctrl') && !/^[A-Z]$/.test(key)) return null;
  if (has('Alt'))
    return mac
      ? '⌥+буква занята readline (⌥B, ⌥F…) — добавьте ⌘'
      : 'Alt+буква занята readline (Alt+B, Alt+F…) — добавьте Ctrl или Shift';
  return mac
    ? 'Нужен ⌘ (или ⌃⇧, ⌃⌥, ⌥ не с буквой): иначе клавиша уйдёт в терминал'
    : 'Нужен Ctrl+Shift, Ctrl+Alt или Alt (без буквы): иначе клавиша уйдёт из терминала';
}

/**
 * Whether a stored override can be used here. A binding saved on another OS
 * (⌘T on Linux) is ignored and the action keeps this OS's default.
 */
function usable(a: ActionDef, chord: string, os: Os): boolean {
  return (
    chord === 'none' ||
    chord === a.chordOn(os) ||
    a.alsoOn(os).includes(chord) ||
    validateChord(chord, os) === null
  );
}

/** True when `overrides` rebinds (or unbinds) the action in a way this OS accepts. */
export function isRebound(a: ActionDef, overrides: Record<string, string>, os: Os = OS): boolean {
  const own = overrides[a.id];
  return own !== undefined && usable(a, own, os);
}

/** Every chord the action answers to under `overrides`; the first is the one to show. */
export function chordsOf(a: ActionDef, overrides: Record<string, string>, os: Os = OS): string[] {
  if (isRebound(a, overrides, os)) {
    const own = overrides[a.id]!;
    return own === 'none' ? [] : [own];
  }
  const chord = a.chordOn(os);
  return chord ? [chord, ...a.alsoOn(os)] : [...a.alsoOn(os)];
}

function buildIndex(overrides: Record<string, string>): Map<string, ActionDef> {
  const m = new Map<string, ActionDef>();
  for (const a of ACTIONS) {
    for (const chord of chordsOf(a, overrides)) if (!m.has(chord)) m.set(chord, a);
  }
  return m;
}

let custom: Record<string, string> = {};
let index: Map<string, ActionDef> | null = null;
let indexOs: Os = OS;

function currentIndex(): Map<string, ActionDef> {
  if (!index || indexOs !== OS) {
    index = buildIndex(custom);
    indexOs = OS;
  }
  return index;
}

let version = 0;
const listeners = new Set<() => void>();

/** Applies `settings.keybindings` (id → chord, `none` = unbound). */
export function setCustomBindings(map: Record<string, string> | undefined) {
  custom = { ...(map ?? {}) };
  index = null;
  version += 1;
  for (const f of listeners) f();
}

/** Calls `f` whenever the bindings change; returns the unsubscribe. */
export function subscribeBindings(f: () => void): () => void {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}

/** Re-renders the caller when bindings change (for components that show chords). */
export function useBindings(): number {
  return useSyncExternalStore(subscribeBindings, () => version);
}

/** The applied `settings.keybindings` (id → chord, `none` = unbound). */
export function currentBindings(): Readonly<Record<string, string>> {
  return custom;
}

/** The action with this id, if any. */
export function actionById(id: string): ActionDef | undefined {
  return BY_ID.get(id);
}

/** The chord currently bound to an action (custom or default), or null. */
export function chordFor(id: string): string | null {
  const a = BY_ID.get(id);
  return a ? (chordsOf(a, custom)[0] ?? null) : null;
}

/** `chordFor` written for people (`⇧⌘P`, `Ctrl+Shift+P`), or null when unbound. */
export function chordLabel(id: string): string | null {
  const c = chordFor(id);
  return c ? formatChord(c) : null;
}

/** Another action already using `chord` (under `overrides`, default: the applied ones). */
export function conflictFor(
  id: string,
  chord: string,
  overrides?: Record<string, string>,
): ActionDef | null {
  const owner = (overrides ? buildIndex(overrides) : currentIndex()).get(chord);
  return owner && owner.id !== id ? owner : null;
}

const NON_TEXT_INPUTS = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/** A text field other than the terminal's own (xterm types into a hidden textarea). */
function inTextField(target: EventTarget | null | undefined): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target.closest('.xterm')) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  return target instanceof HTMLElement && target.isContentEditable === true;
}

/** Chords that edit text: inside a text field the field keeps them. */
const TEXT_EDITING: Record<'mac' | 'pc', RegExp> = {
  mac: /^(Shift\+)?Meta\+(A|C|V|X|Z|Left|Right|Up|Down)$|^Alt\+(Shift\+)?(Left|Right|Up|Down)$|^(Alt|Meta)\+(Backspace|Delete)$/,
  pc: /^Ctrl\+(Shift\+)?(A|C|V|X|Z|Y|Left|Right|Home|End|Backspace|Delete)$/,
};

/** The action a key press runs, or null (the key goes to the terminal / field). */
export function appShortcutDef(e: Chord): ActionDef | null {
  const chord = chordOf(e);
  if (!chord) return null;
  const owner = currentIndex().get(chord);
  if (!owner) return null;
  if (
    inTextField(e.target) &&
    (owner.action.type === 'copy' ||
      owner.action.type === 'paste' ||
      TEXT_EDITING[isMac ? 'mac' : 'pc'].test(chord))
  )
    return null;
  return owner;
}

export function appShortcut(e: Chord): AppAction | null {
  return appShortcutDef(e)?.action ?? null;
}

function label(id: string): string {
  return chordLabel(id) ?? '—';
}

/** The modifiers of a chord family plus a word: `Alt+стрелки`, `⌥⌘ стрелки`, `⌘1…9`. */
function familyLabel(id: string, rest: string): string {
  const c = chordFor(id);
  if (!c) return '—';
  const full = formatChord(c);
  const key = formatChord(c.split('+').pop() ?? '');
  const mods = full.slice(0, full.length - key.length);
  return `${mods}${isMac && /^[^0-9]/.test(rest) ? ' ' : ''}${rest}`;
}

/** Shortcut text for menus and tooltips (follows custom bindings and the OS). */
export const SHORTCUT_LABELS = {
  get newTerminal() {
    return label('newTerminal');
  },
  get closePane() {
    return label('closePane');
  },
  get splitRight() {
    return label('split.right');
  },
  get splitDown() {
    return label('split.down');
  },
  get renameTab() {
    return label('renameTab');
  },
  get saveWorkspace() {
    return label('saveWorkspace');
  },
  get palette() {
    return label('palette');
  },
  get settings() {
    return label('settings');
  },
  get focusPane() {
    return familyLabel('focusPane.left', 'стрелки');
  },
  get resizePane() {
    return familyLabel('resizePane.left', 'стрелки');
  },
  get gotoTab() {
    return familyLabel('gotoTab.1', '2…9');
  },
  get home() {
    return label('home');
  },
  get closeTab() {
    return label('closeTab');
  },
  get focusFilter() {
    return label('focusFilter');
  },
  get openSftp() {
    return label('openSftp');
  },
  get search() {
    return label('search');
  },
  get connect() {
    return label('connect');
  },
};
