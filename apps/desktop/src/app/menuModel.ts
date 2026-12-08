import type { View } from '../stores/ui';
import type { Os } from './platform';
import { ACTIONS, chordsOf, type ActionDef } from './shortcuts';

/**
 * The application menu as data: one description per OS, built from the action
 * registry (`shortcuts.ts`) and the bindings in force, so the macOS menu bar,
 * the «≡» menu of Windows/Linux, the palette and tooltips name the same
 * commands with the same chords.
 *
 * Layout (Apple HIG «The menu bar», GNOME HIG «Menus»):
 * - macOS: Jafari Terminal · Файл · Правка · Вид · Сессия · Окно · Справка. The
 *   app menu holds About, Settings…, Services, Hide/Hide Others/Show All and
 *   Quit; Edit's text commands are the system's own items (`role`), so text
 *   fields keep native undo, cut/copy/paste and select all.
 * - Windows/Linux: no menu bar; the «≡» button shows the same submenus, then
 *   Настройки and Выход at the root (GNOME's primary menu).
 * Commands that cannot run now are disabled, not hidden.
 */

/** Items the OS implements itself (macOS predefined menu items). */
export type MenuRole =
  | 'about'
  | 'services'
  | 'hide'
  | 'hideOthers'
  | 'showAll'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'minimize'
  | 'zoom'
  | 'fullscreen'
  | 'bringAllToFront';

export interface ActionEntry {
  type: 'action';
  /** Registry id (`ACTIONS`). */
  id: string;
  label: string;
  /** The chord the action answers to first (stored form), or null when unbound. */
  chord: string | null;
  /** Shown when unbound: a chord the OS itself handles (Alt+F4 on Windows). */
  systemChord?: string;
  enabled: boolean;
  /** On/off commands carry a check mark; plain commands leave it undefined. */
  checked?: boolean;
}

export interface RoleEntry {
  type: 'role';
  role: MenuRole;
  label: string;
}

export interface SubmenuEntry {
  type: 'submenu';
  /** Stable key: `file`, `view`, `window.tabs`… */
  id: string;
  label: string;
  items: MenuEntry[];
  /** macOS: the Window menu (window list) / the Help menu (search field). */
  nsRole?: 'window' | 'help';
}

export interface SeparatorEntry {
  type: 'separator';
}

export type MenuEntry = ActionEntry | RoleEntry | SubmenuEntry | SeparatorEntry;

/** What decides which commands are available right now. */
export interface MenuContext {
  view: View;
  /** Open tabs. */
  tabs: number;
  /** The active pane has a terminal session. */
  session: boolean;
  /** The active session is being logged. */
  logging: boolean;
  /** The snippets pane is shown next to the terminal. */
  snippetsPane?: boolean;
  /** The main window shows its status bar (`layouts/statusBarStore.ts`). */
  statusBar?: boolean;
  /** The sidebar is shown, not collapsed (`layouts/sidebarStore.ts`). */
  sidebar?: boolean;
}

export const IDLE_CONTEXT: MenuContext = {
  view: 'terminals',
  tabs: 0,
  session: false,
  logging: false,
};

export const PRODUCT = 'Jafari Terminal';

/** Whether a registry action can run in `ctx` (mirrors `runAction`'s checks). */
export function isAvailable(id: string, ctx: MenuContext): boolean {
  const terminals = ctx.view === 'terminals';
  if (id.startsWith('gotoTab.')) return ctx.tabs >= Number(id.slice('gotoTab.'.length));
  switch (id) {
    case 'closePane':
    case 'closeTab':
    case 'split.right':
    case 'split.down':
      return terminals && ctx.tabs > 0;
    case 'renameTab':
    case 'saveWorkspace':
      return ctx.tabs > 0;
    case 'nextTab':
    case 'prevTab':
      return ctx.tabs > 1;
    case 'copy':
    case 'paste':
    case 'search':
    case 'toggleLogging':
    case 'broadcast':
      return ctx.session;
    default:
      return true;
  }
}

const sep: SeparatorEntry = { type: 'separator' };

/**
 * The menu for `os` with `overrides` (`settings.keybindings`) applied. Pure:
 * the same inputs give the same, JSON-serialisable description.
 */
export function buildMenuModel(
  os: Os,
  overrides: Readonly<Record<string, string>>,
  ctx: MenuContext,
): MenuEntry[] {
  const mac = os === 'macos';
  const byId = new Map<string, ActionDef>(ACTIONS.map((a) => [a.id, a]));

  const act = (
    id: string,
    label?: string,
    extra: Partial<Pick<ActionEntry, 'checked' | 'systemChord'>> = {},
  ): ActionEntry => {
    const a = byId.get(id);
    if (!a) throw new Error(`menu: unknown action ${id}`);
    return {
      type: 'action',
      id,
      label: label ?? a.label,
      chord: chordsOf(a, overrides, os)[0] ?? null,
      enabled: isAvailable(id, ctx),
      ...extra,
    };
  };
  const role = (r: MenuRole, label: string): RoleEntry => ({ type: 'role', role: r, label });
  const sub = (
    id: string,
    label: string,
    items: MenuEntry[],
    nsRole?: SubmenuEntry['nsRole'],
  ): SubmenuEntry => ({ type: 'submenu', id, label, items, ...(nsRole ? { nsRole } : {}) });

  const app = sub('app', PRODUCT, [
    role('about', `О программе ${PRODUCT}`),
    sep,
    act('settings', 'Настройки…'),
    sep,
    role('services', 'Службы'),
    sep,
    role('hide', `Скрыть ${PRODUCT}`),
    role('hideOthers', 'Скрыть остальные'),
    role('showAll', 'Показать все'),
    sep,
    act('quit', `Завершить ${PRODUCT}`),
  ]);

  const file = sub('file', 'Файл', [
    act('newWindow', 'Новое окно'),
    act('newTerminal', 'Новый терминал'),
    act('connect', 'Новое подключение…'),
    act('openSftp', 'SFTP к текущему серверу'),
    sub('file.new', 'Создать', [
      act('create.server', 'Сервер…'),
      act('create.tunnel', 'Туннель…'),
      act('create.snippet', 'Сниппет…'),
      act('create.group', 'Группу серверов…'),
    ]),
    sep,
    act('saveWorkspace', 'Сохранить workspace…'),
    act('openWorkspace', 'Открыть workspace…'),
    sep,
    act('closeTab', 'Закрыть вкладку'),
    act('closePane', 'Закрыть панель'),
    act('closeWindow', 'Закрыть окно'),
  ]);

  const edit = sub(
    'edit',
    'Правка',
    mac
      ? [
          role('undo', 'Отменить'),
          role('redo', 'Повторить'),
          sep,
          role('cut', 'Вырезать'),
          role('copy', 'Копировать'),
          role('paste', 'Вставить'),
          role('selectAll', 'Выделить всё'),
          sep,
          act('search', 'Найти…'),
        ]
      : // Text fields have their own keys and context menu; these act on the terminal.
        [act('copy', 'Копировать'), act('paste', 'Вставить'), sep, act('search', 'Найти…')],
  );

  const view = sub('view', 'Вид', [
    act('palette', 'Палитра команд'),
    sep,
    act('home', 'Домой'),
    act('debugGrid', 'Отладочная сетка 4 px'),
    act('toggleInspector', 'Скрыть/показать инспектор'),
    act('toggleSnippetsPane', 'Панель сниппетов', { checked: ctx.snippetsPane === true }),
    act('toggleStatusBar', 'Строка состояния', { checked: ctx.statusBar === true }),
    act('toggleSidebar', 'Боковая панель', { checked: ctx.sidebar !== false }),
    sep,
    act('nav.terminals', 'Терминалы'),
    act('nav.servers', 'Серверы'),
    act('nav.tunnels', 'Туннели'),
    act('history', 'История подключений'),
    sep,
    act('split.right', 'Разделить вправо'),
    act('split.down', 'Разделить вниз'),
    sep,
    act('fontZoomIn', 'Увеличить шрифт'),
    act('fontZoomOut', 'Уменьшить шрифт'),
    act('fontZoomReset', 'Сбросить шрифт'),
    sep,
    // macOS: the system's item (native animation, its own Full Screen state).
    mac ? role('fullscreen', 'На весь экран') : act('toggleFullscreen', 'На весь экран'),
  ]);

  const session = sub('session', 'Сессия', [
    act('renameTab', 'Переименовать вкладку'),
    act('snippetPicker', 'Сниппеты…'),
    act('broadcast', 'Broadcast…'),
    act('toggleLogging', 'Запись журнала', { checked: ctx.session && ctx.logging }),
  ]);

  // Tab 1 is Домой; `gotoTab.N` is the N-th session tab, shown as tab N+1.
  const tabs = sub('window.tabs', 'Перейти на вкладку', [
    act('home', 'Вкладка 1 — Домой'),
    ...Array.from({ length: 8 }, (_, i) => act(`gotoTab.${i + 1}`, `Вкладка ${i + 2}`)),
  ]);
  const window = sub(
    'window',
    'Окно',
    mac
      ? [
          role('minimize', 'Свернуть'),
          role('zoom', 'Изменить масштаб'),
          sep,
          act('nextTab', 'Следующая вкладка'),
          act('prevTab', 'Предыдущая вкладка'),
          tabs,
          sep,
          role('bringAllToFront', 'Все окна — на передний план'),
        ]
      : [
          act('minimize', 'Свернуть'),
          sep,
          act('nextTab', 'Следующая вкладка'),
          act('prevTab', 'Предыдущая вкладка'),
          tabs,
        ],
    'window',
  );

  const help = sub(
    'help',
    'Справка',
    [
      act('showShortcuts', 'Сочетания клавиш'),
      // Its own window (`openAuxWindow`).
      act('diagnostics', 'Диагностика…'),
      ...(mac ? [] : [sep, act('about', 'О программе')]),
    ],
    'help',
  );

  if (mac) return [app, file, edit, view, session, window, help];
  return [
    file,
    edit,
    view,
    session,
    window,
    help,
    sep,
    act('settings', 'Настройки'),
    // Windows closes a window with Alt+F4 itself; Linux has Ctrl+Shift+Q.
    act('quit', 'Выход', os === 'windows' ? { systemChord: 'Alt+F4' } : {}),
  ];
}

/** Every action entry of a model, depth first (tests, the native builder). */
export function actionEntries(entries: readonly MenuEntry[]): ActionEntry[] {
  return entries.flatMap((e) =>
    e.type === 'action' ? [e] : e.type === 'submenu' ? actionEntries(e.items) : [],
  );
}
