import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useToasts } from '../stores/toasts';
import {
  chooseMenuItem,
  describeItems,
  lastMenu,
  menuLabels,
  resetMenus,
  shownMenus,
} from '../test/nativeMenu';
import {
  buildMenuItems,
  contextMenuHandlers,
  isContextMenuKey,
  menuText,
  notePointerDown,
  notePointerUp,
  showContextMenu,
  usePageMenu,
  type CtxItem,
} from './contextMenu';
import { setOsForTesting } from './platform';

vi.mock('@tauri-apps/api/menu', () => import('../test/nativeMenu'));

const noop = () => {};

describe('buildMenuItems', () => {
  it('skips hidden entries and tidies separators', () => {
    const items: CtxItem[] = [
      'separator',
      { label: 'Открыть', action: noop },
      false,
      'separator',
      null,
      'separator',
      { label: 'Удалить', action: noop },
      undefined,
      'separator',
    ];
    expect(describeItems(buildMenuItems(items))).toEqual(['Открыть', '---', 'Удалить']);
  });

  it('disables, checks and nests one level; empty submenus disappear', () => {
    const items: CtxItem[] = [
      { label: 'Копировать', action: noop, enabled: false },
      { label: 'Вставить', action: noop },
      'separator',
      {
        label: 'Цвет',
        items: [
          { label: 'Без цвета', action: noop, checked: false },
          { label: 'Красный', action: noop, checked: true },
        ],
      },
      { label: 'Пусто', items: [false, 'separator'] },
    ];
    expect(describeItems(buildMenuItems(items))).toEqual([
      'Копировать (off)',
      'Вставить',
      '---',
      'Цвет ▸',
      '  ☐ Без цвета',
      '  ✓ Красный',
    ]);
    // Plain commands carry no `checked` (that would make them check items).
    expect(buildMenuItems([{ label: 'A', action: noop }])[0]).not.toHaveProperty('checked');
  });

  it('keeps ampersands in user text literal', () => {
    expect(menuText('R&D & Ops')).toBe('R&&D && Ops');
    const [item] = buildMenuItems([{ label: 'Во вкладку «R&D»', action: noop }]);
    expect(item).toMatchObject({ text: 'Во вкладку «R&&D»' });
  });

  it('runs the action when chosen and reports failures as a toast', async () => {
    useToasts.setState({ toasts: [] });
    const ok = vi.fn();
    const [good, bad] = buildMenuItems([
      { label: 'Да', action: ok },
      {
        label: 'Сбой',
        action: () => Promise.reject({ code: 'io', message: 'диск недоступен' }),
      },
    ]) as { action: (id: string) => void }[];
    good!.action('x');
    bad!.action('y');
    await vi.waitFor(() => expect(ok).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(useToasts.getState().toasts).toHaveLength(1));
    expect(useToasts.getState().toasts[0]?.kind).toBe('error');
  });
});

describe('showContextMenu', () => {
  beforeEach(resetMenus);

  it('pops the native menu up at the point, closing the previous one', async () => {
    await showContextMenu([{ label: 'Первое', action: noop }], { x: 10, y: 20 });
    const first = lastMenu();
    expect(first?.at).toEqual({ x: 10, y: 20 });
    await showContextMenu([{ label: 'Второе', action: noop }]);
    expect(menuLabels()).toEqual(['Второе']);
    expect(lastMenu()?.at).toBeNull();
    expect(first?.closed).toBe(true);
  });

  it('shows nothing when every item is hidden', async () => {
    await showContextMenu([false, 'separator', null]);
    expect(shownMenus).toHaveLength(0);
  });
});

describe('opening', () => {
  beforeEach(resetMenus);

  it('recognises Shift+F10 and the Menu key only', () => {
    const k = (key: string, mods: Partial<KeyboardEvent> = {}) => ({
      key,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      ...mods,
    });
    expect(isContextMenuKey(k('ContextMenu'))).toBe(true);
    expect(isContextMenuKey(k('F10', { shiftKey: true }))).toBe(true);
    expect(isContextMenuKey(k('F10'))).toBe(false);
    expect(isContextMenuKey(k('F10', { shiftKey: true, ctrlKey: true }))).toBe(false);
  });

  it('right click: prevents the WebView menu and opens at the pointer', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(100_000);
    const run = vi.fn();
    const h = contextMenuHandlers(() => [{ label: 'Изменить', action: run }]);
    const e = {
      clientX: 5,
      clientY: 7,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    h.onContextMenu(e as never);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(e.stopPropagation).toHaveBeenCalled();
    await vi.waitFor(() => expect(menuLabels()).toEqual(['Изменить']));
    expect(lastMenu()?.at).toEqual({ x: 5, y: 7 });
    chooseMenuItem('Изменить');
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
  });

  it('Shift+F10 opens below the element; the WebView echo that follows is ignored', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(200_000);
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ left: 40, bottom: 60, top: 30, right: 90 }) as DOMRect;
    const build = vi.fn(() => [{ label: 'Удалить', action: noop }]);
    const h = contextMenuHandlers(build);
    const key = {
      key: 'F10',
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      currentTarget: el,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    h.onKeyDown(key as never);
    expect(key.preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(shownMenus).toHaveLength(1));
    expect(lastMenu()?.at).toEqual({ x: 40, y: 60 });

    const echo = { clientX: 0, clientY: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    now.mockReturnValue(200_100);
    h.onContextMenu(echo as never);
    expect(echo.preventDefault).toHaveBeenCalled();
    expect(build).toHaveBeenCalledTimes(1);
    // Only one echo is swallowed: a real right click right after still opens.
    now.mockReturnValue(200_200);
    h.onContextMenu(echo as never);
    expect(build).toHaveBeenCalledTimes(2);

    // Other keys pass through untouched.
    const other = { ...key, key: 'Enter', shiftKey: false, preventDefault: vi.fn() };
    h.onKeyDown(other as never);
    expect(other.preventDefault).not.toHaveBeenCalled();
  });
});

describe('page menus (Windows, Linux)', () => {
  const items: CtxItem[] = [{ label: 'Открыть', action: noop }];

  beforeEach(() => {
    setOsForTesting('windows');
    usePageMenu.setState({ menu: null });
    notePointerUp();
  });
  afterEach(() => setOsForTesting(null));

  it('opens at once after a click', async () => {
    await showContextMenu(items, { x: 10, y: 20 });
    expect(usePageMenu.getState().menu?.at).toEqual({ x: 10, y: 20 });
  });

  it('opened while the right button is held, it waits for the release', async () => {
    // WebKitGTK fires contextmenu on the press: the release must not pick an item.
    notePointerDown({ clientX: 10, clientY: 20, button: 2 });
    await showContextMenu(items, { x: 10, y: 20 });
    expect(usePageMenu.getState().menu).toBeNull();
    notePointerUp();
    expect(usePageMenu.getState().menu?.items).toBe(items);
  });

  it('a new press drops a menu still waiting for its release', async () => {
    notePointerDown({ clientX: 10, clientY: 20, button: 2 });
    await showContextMenu(items, { x: 10, y: 20 });
    notePointerDown({ clientX: 30, clientY: 40, button: 0 });
    notePointerUp();
    expect(usePageMenu.getState().menu).toBeNull();
  });
});
