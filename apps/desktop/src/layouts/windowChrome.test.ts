import { act } from '@testing-library/react';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type { WindowControls } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { setOsForTesting, type Os } from '../app/platform';
import { buildMenuItems, type CtxCommand } from '../app/contextMenu';
import {
  installDeferredDrag,
  captionLabel,
  cornerButtonsWidth,
  DEFAULT_CONTROLS,
  dragRegion,
  isChromeInfo,
  isDragTarget,
  isWindowControls,
  MAC_TITLE_BAR_HEIGHT,
  resetWindowChromeForTesting,
  restartNeeded,
  startWindowChrome,
  titleBarHeight,
  titleBarPlan,
  TRAFFIC_LIGHTS_WIDTH,
  useWindowChrome,
  watchWindowFrame,
  WINDOW_CHROME_EVENT,
  windowChromeHint,
  windowMenu,
  type FrameSource,
} from './windowChrome';

const WIN: WindowControls = { start: [], end: ['minimize', 'maximize', 'close'] };
const GNOME: WindowControls = { start: [], end: ['close'] };
const LEFT: WindowControls = { start: ['close', 'minimize', 'maximize'], end: [] };
const WINDOWED = { maximized: false, fullscreen: false };

const plan = (
  os: Os,
  over: Partial<Parameters<typeof titleBarPlan>[0]> = {},
): ReturnType<typeof titleBarPlan> =>
  titleBarPlan({
    os,
    integrated: true,
    frame: WINDOWED,
    controls: DEFAULT_CONTROLS[os],
    ...over,
  });

describe('title bar plan', () => {
  it('the system title bar: nothing of ours', () => {
    for (const os of ['macos', 'windows', 'linux'] as const) {
      expect(plan(os, { integrated: false })).toEqual({
        shown: false,
        end: [],
        corner: null,
        drag: false,
        outline: false,
      });
    }
  });

  it('macOS: room for the traffic lights at the start of the sidebar header', () => {
    expect(plan('macos')).toEqual({
      shown: true,
      end: [],
      corner: { inset: TRAFFIC_LIGHTS_WIDTH, controls: [] },
      drag: true,
      outline: false,
    });
    // Full screen: the lights are gone, so is their room; nothing drags.
    expect(plan('macos', { frame: { maximized: false, fullscreen: true } })).toMatchObject({
      corner: null,
      drag: false,
    });
    // Whatever the shell said about buttons: the lights are the system's.
    expect(plan('macos', { controls: WIN }).end).toEqual([]);
  });

  it('Windows: minimize, maximize, close at the end; none in full screen', () => {
    expect(plan('windows', { controls: WIN })).toEqual({
      shown: true,
      end: ['minimize', 'maximize', 'close'],
      corner: null,
      drag: true,
      outline: false,
    });
    expect(
      plan('windows', { controls: WIN, frame: { maximized: false, fullscreen: true } }),
    ).toMatchObject({ end: [], drag: false });
  });

  it('Linux: the desktop layout on both sides; left buttons go to the window corner', () => {
    expect(plan('linux', { controls: GNOME })).toMatchObject({
      end: ['close'],
      corner: null,
      outline: true,
    });
    // close,minimize,maximize: — they head the sidebar, in the window's corner.
    expect(plan('linux', { controls: LEFT })).toMatchObject({
      end: [],
      corner: { inset: 0, controls: ['close', 'minimize', 'maximize'] },
    });
    // The outline is for a window with edges of its own.
    expect(plan('linux', { frame: { maximized: true, fullscreen: false } }).outline).toBe(false);
    expect(
      plan('linux', { controls: LEFT, frame: { maximized: false, fullscreen: true } }),
    ).toMatchObject({ end: [], corner: null, outline: false, drag: false });
  });

  it('buttons in the corner widen the sidebar; the traffic lights do not', () => {
    expect(cornerButtonsWidth(null)).toBe(0);
    expect(cornerButtonsWidth(plan('macos').corner)).toBe(0);
    expect(cornerButtonsWidth(plan('linux', { controls: LEFT }).corner)).toBe(3 * 32 + 4);
  });

  it('the row is 44 px on every OS (macOS: the lights are centred on it)', () => {
    expect(titleBarHeight()).toBe('var(--h-header)');
    expect(MAC_TITLE_BAR_HEIGHT).toBe(44);
  });
});

describe('title bar helpers', () => {
  afterEach(() => setOsForTesting(null));

  it('checks what the shell sends', () => {
    expect(isChromeInfo({ chrome: 'integrated', live: true })).toBe(true);
    expect(isChromeInfo({ chrome: 'native', live: false })).toBe(true);
    for (const bad of [null, [], {}, { chrome: 'fancy', live: true }, { chrome: 'native' }])
      expect(isChromeInfo(bad)).toBe(false);
    expect(isWindowControls({ start: [], end: ['close'] })).toBe(true);
    expect(isWindowControls({ start: ['menu'], end: [] })).toBe(false);
    expect(isWindowControls({ start: [] })).toBe(false);
    expect(isWindowControls([])).toBe(false);
  });

  it('a restart is needed only where windows cannot switch live', () => {
    const mac = { chrome: 'integrated', live: false } as const;
    expect(restartNeeded(mac, 'native')).toBe(true);
    expect(restartNeeded(mac, 'integrated')).toBe(false);
    expect(restartNeeded({ chrome: 'integrated', live: true }, 'native')).toBe(false);
    expect(restartNeeded(null, 'native')).toBe(false);
    expect(windowChromeHint('macos')).toContain('после перезапуска');
    expect(windowChromeHint('windows')).toContain('Windows');
  });

  it('names the buttons as the system does', () => {
    expect(captionLabel('minimize', 'windows', false)).toBe('Свернуть');
    expect(captionLabel('maximize', 'windows', false)).toBe('Развернуть');
    expect(captionLabel('maximize', 'windows', true)).toBe('Свернуть в окно');
    expect(captionLabel('maximize', 'linux', true)).toBe('Восстановить');
    expect(captionLabel('close', 'linux', false)).toBe('Закрыть');
  });

  it('drag regions are plain attributes Tauri reads', () => {
    expect(dragRegion(true)).toEqual({ 'data-tauri-drag-region': 'true' });
    expect(dragRegion(false)).toEqual({});
    const el = document.createElement('div');
    expect(isDragTarget(el)).toBe(false);
    el.setAttribute('data-tauri-drag-region', 'true');
    expect(isDragTarget(el)).toBe(true);
    expect(isDragTarget(null)).toBe(false);
  });

  it('the window menu minimizes, maximizes or restores, and closes through the window API', async () => {
    mockWindows('main');
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      return null;
    });
    const labels = (items: ReturnType<typeof windowMenu>) =>
      buildMenuItems(items).map((n) => ('text' in n ? n.text : '---'));
    expect(labels(windowMenu(false))).toEqual(['Свернуть', 'Развернуть', '---', 'Закрыть']);
    expect(labels(windowMenu(true))).toEqual(['Свернуть', 'Восстановить', '---', 'Закрыть']);
    for (const item of windowMenu(false)) {
      if (item && item !== 'separator' && 'action' in item) await (item as CtxCommand).action();
    }
    expect(calls).toEqual([
      'plugin:window|minimize',
      'plugin:window|toggle_maximize',
      'plugin:window|close',
    ]);
  });
});

describe('following the shell', () => {
  beforeEach(() => {
    localStorage.clear();
    resetWindowChromeForTesting();
  });
  afterEach(() => resetWindowChromeForTesting());

  it('takes the answer, live switches and the button layout (cached for the next start)', async () => {
    mockIPC(
      (cmd) => {
        if (cmd === 'app_window_chrome') return { chrome: 'integrated', live: true };
        if (cmd === 'window_controls') return { start: ['close'], end: ['maximize'] };
        return null;
      },
      { shouldMockEvents: true },
    );
    const stop = startWindowChrome();
    await vi.waitFor(() =>
      expect(useWindowChrome.getState()).toEqual({
        info: { chrome: 'integrated', live: true },
        controls: { start: ['close'], end: ['maximize'] },
      }),
    );
    expect(JSON.parse(localStorage.getItem('jafari-terminal.windowControls')!)).toEqual({
      start: ['close'],
      end: ['maximize'],
    });
    await act(() => emit(WINDOW_CHROME_EVENT, { chrome: 'native', live: true }));
    expect(useWindowChrome.getState().info).toEqual({ chrome: 'native', live: true });
    // Junk is ignored.
    await act(() => emit(WINDOW_CHROME_EVENT, { chrome: 'sideways' }));
    expect(useWindowChrome.getState().info).toEqual({ chrome: 'native', live: true });
    stop();
  });

  it('a page reads its title bar before the first frame', async () => {
    vi.resetModules();
    (globalThis as Record<string, unknown>).__JAFARI_TERMINAL_WINDOW_CHROME__ = {
      chrome: 'integrated',
      live: false,
    };
    try {
      const fresh = await import('./windowChrome');
      expect(fresh.useWindowChrome.getState().info).toEqual({ chrome: 'integrated', live: false });
    } finally {
      delete (globalThis as Record<string, unknown>).__JAFARI_TERMINAL_WINDOW_CHROME__;
      vi.resetModules();
    }
  });
});

describe('the window frame', () => {
  afterEach(() => vi.useRealTimers());

  /** A window whose state the test sets; events are fired by hand. */
  function fakeWindow() {
    const state = { maximized: false, fullscreen: false };
    const handlers = { resized: [] as (() => void)[], focus: [] as ((f: boolean) => void)[] };
    let unlistened = 0;
    const source: FrameSource = {
      isMaximized: async () => state.maximized,
      isFullscreen: async () => state.fullscreen,
      onResized: async (h) => {
        handlers.resized.push(h);
        return () => unlistened++;
      },
      onFocusChanged: async (h) => {
        handlers.focus.push(h);
        return () => unlistened++;
      },
    };
    return { state, handlers, source, unlistened: () => unlistened };
  }

  it('reads maximize and full screen once a burst of resizes settles, and follows focus', async () => {
    vi.useFakeTimers();
    const w = fakeWindow();
    const seen: unknown[] = [];
    const stop = watchWindowFrame((p) => seen.push(p), w.source);
    await vi.runAllTimersAsync();
    expect(seen).toEqual([{ maximized: false, fullscreen: false }]);

    w.state.maximized = true;
    w.handlers.resized.forEach((h) => h());
    w.handlers.resized.forEach((h) => h());
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen).toEqual([
      { maximized: false, fullscreen: false },
      { maximized: true, fullscreen: false },
    ]);

    w.handlers.focus.forEach((h) => h(false));
    expect(seen.at(-1)).toEqual({ focused: false });

    stop();
    await vi.runAllTimersAsync();
    expect(w.unlistened()).toBe(2);
    // Nothing after stop.
    w.handlers.focus.forEach((h) => h(true));
    expect(seen.at(-1)).toEqual({ focused: false });
  });

  it('outside the shell there is nothing to follow', () => {
    const stop = watchWindowFrame(() => {
      throw new Error('called');
    }, null);
    stop();
  });
});

describe('installDeferredDrag (Linux)', () => {
  const press = (target: Element, init: MouseEventInit) =>
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...init }));
  const moveTo = (x: number, y: number, buttons = 1) =>
    window.dispatchEvent(new MouseEvent('mousemove', { screenX: x, screenY: y, buttons }));

  let region: HTMLElement;
  let button: HTMLElement;
  let actions: {
    startDragging: Mock<() => void>;
    toggleMaximize: Mock<() => void>;
  };
  let tauriScript: Mock<(e: MouseEvent) => void>;
  let remove: () => void;

  beforeEach(() => {
    region = document.createElement('div');
    region.setAttribute('data-tauri-drag-region', 'true');
    button = document.createElement('button');
    region.append(button);
    document.body.append(region);
    actions = { startDragging: vi.fn<() => void>(), toggleMaximize: vi.fn<() => void>() };
    // Stands for Tauri's drag script: a document listener.
    tauriScript = vi.fn<(e: MouseEvent) => void>();
    document.addEventListener('mousedown', tauriScript);
    remove = installDeferredDrag(window, actions);
  });
  afterEach(() => {
    remove();
    document.removeEventListener('mousedown', tauriScript);
    region.remove();
  });

  it('a click without movement never starts a window drag', () => {
    press(region, { button: 0, detail: 1, screenX: 100, screenY: 10 });
    moveTo(102, 11);
    window.dispatchEvent(new MouseEvent('mouseup'));
    moveTo(150, 40, 0);
    expect(actions.startDragging).not.toHaveBeenCalled();
    // Tauri's script never sees the press (it would drag at once).
    expect(tauriScript).not.toHaveBeenCalled();
  });

  it('dragging past the threshold with the button held moves the window, once', () => {
    press(region, { button: 0, detail: 1, screenX: 100, screenY: 10 });
    moveTo(104, 10);
    moveTo(130, 20);
    expect(actions.startDragging).toHaveBeenCalledTimes(1);
  });

  it('a double click maximizes without a drag', () => {
    press(region, { button: 0, detail: 1, screenX: 100, screenY: 10 });
    window.dispatchEvent(new MouseEvent('mouseup'));
    press(region, { button: 0, detail: 2, screenX: 100, screenY: 10 });
    moveTo(140, 10);
    expect(actions.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(actions.startDragging).not.toHaveBeenCalled();
  });

  it('buttons inside the title bar and other mouse buttons are left alone', () => {
    press(button, { button: 0, detail: 1, screenX: 100, screenY: 10 });
    press(region, { button: 2, detail: 1, screenX: 100, screenY: 10 });
    moveTo(160, 10);
    expect(actions.startDragging).not.toHaveBeenCalled();
    expect(tauriScript).toHaveBeenCalledTimes(2);
  });
});
