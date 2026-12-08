import { createContext, useContext, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { WindowChrome, WindowControl, WindowControls } from '@jafari-terminal/shared-types';
import { create } from 'zustand';

import type { CtxItem } from '../app/contextMenu';
import { OS, type Os } from '../app/platform';
import { call } from '../ipc/api';
import { describeError } from '../ipc/errors';
import { toast } from '../stores/toasts';

/**
 * The integrated title bar (ADR-0019): the tab row is the main window's title
 * bar. What the shell decided (`src-tauri/src/chrome.rs`), what this window
 * is doing (maximized, full screen, focused), and where the row and the
 * window buttons go for each OS — kept here, out of the components, so the
 * decisions are plain functions with tests.
 */

/** The main windows switched title bars (Windows, Linux). Must match chrome.rs. */
export const WINDOW_CHROME_EVENT = 'jafari-terminal://window-chrome';
/** Set by the shell before the page runs, so the first frame has the right layout. */
const CHROME_GLOBAL = '__JAFARI_TERMINAL_WINDOW_CHROME__';
/**
 * The title row on macOS, px: `--h-header`, the same at every density (the
 * tokens bump only the smaller heights), so the traffic lights the shell
 * placed at build time stay centred on it. Must match `MAC_TITLE_BAR_HEIGHT`
 * in chrome.rs.
 */
export const MAC_TITLE_BAR_HEIGHT = 44;
/**
 * How far the traffic lights reach from the window's left edge, px (they span
 * ~14–68). The sidebar header's own 12 px padding follows them, so its logo
 * starts 12 px after the last light.
 */
export const TRAFFIC_LIGHTS_WIDTH = 68;
/**
 * Linux window buttons (CaptionButtons): a 32 px zone each around a 24 px
 * circle, the group 4 px from the window's edge. Must match its classes.
 */
export const ADWAITA_BUTTON_WIDTH = 32;
export const ADWAITA_EDGE = 4;
/** Last answer for the window buttons, so the next start draws them at once. */
const CONTROLS_CACHE_KEY = 'jafari-terminal.windowControls';
/** Resize events come in bursts (dragging an edge, animations): settle first. */
const RESIZE_SETTLE_MS = 120;

/** What `app_window_chrome` and the event carry. Must match `ChromeInfo` in chrome.rs. */
export interface WindowChromeInfo {
  /** The main windows' title bar now. */
  chrome: WindowChrome;
  /** A change of the setting applies at once (Windows, Linux) or on the next start (macOS). */
  live: boolean;
}

export function isChromeInfo(v: unknown): v is WindowChromeInfo {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (o.chrome === 'integrated' || o.chrome === 'native') && typeof o.live === 'boolean';
}

const CONTROL_NAMES: readonly WindowControl[] = ['minimize', 'maximize', 'close'];

export function isWindowControls(v: unknown): v is WindowControls {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const side = (s: unknown) =>
    Array.isArray(s) && s.every((x) => CONTROL_NAMES.includes(x as WindowControl));
  return side(o.start) && side(o.end);
}

/**
 * Until the shell answers: Windows has its fixed three, GNOME's default is
 * close only, macOS draws its own traffic lights.
 */
export const DEFAULT_CONTROLS: Record<Os, WindowControls> = {
  windows: { start: [], end: ['minimize', 'maximize', 'close'] },
  linux: { start: [], end: ['close'] },
  macos: { start: [], end: [] },
};

function initialInfo(): WindowChromeInfo | null {
  const v: unknown = (globalThis as Record<string, unknown>)[CHROME_GLOBAL];
  return isChromeInfo(v) ? { chrome: v.chrome, live: v.live } : null;
}

function cachedControls(): WindowControls | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(CONTROLS_CACHE_KEY) ?? 'null');
    return isWindowControls(v) ? v : null;
  } catch {
    return null;
  }
}

interface ChromeStore {
  /**
   * The main windows' title bar. `null` until known: an auxiliary window
   * before it asked, or a page outside the shell — those lay out for the
   * system title bar.
   */
  info: WindowChromeInfo | null;
  /** The buttons the integrated title bar draws (Windows, Linux). */
  controls: WindowControls;
}

export const useWindowChrome = create<ChromeStore>(() => ({
  info: initialInfo(),
  controls: (OS === 'linux' ? cachedControls() : null) ?? DEFAULT_CONTROLS[OS],
}));

/** This window has the integrated title bar now. */
export function useIntegratedChrome(): boolean {
  return useWindowChrome((s) => s.info?.chrome === 'integrated');
}

/** Tests only: back to "not known". */
export function resetWindowChromeForTesting(info: WindowChromeInfo | null = null) {
  useWindowChrome.setState({ info, controls: DEFAULT_CONTROLS[OS] });
}

function takeInfo(v: unknown) {
  if (isChromeInfo(v)) useWindowChrome.setState({ info: { chrome: v.chrome, live: v.live } });
}

function askInfo(): Promise<void> {
  return call<unknown>('app_window_chrome').then(takeInfo, () => {});
}

/** Asks the shell which buttons to draw (Linux: the desktop's button-layout). */
export function loadWindowControls(): Promise<void> {
  return call<unknown>('window_controls').then(
    (v) => {
      if (!isWindowControls(v)) return;
      useWindowChrome.setState({ controls: { start: [...v.start], end: [...v.end] } });
      try {
        localStorage.setItem(CONTROLS_CACHE_KEY, JSON.stringify(v));
      } catch {
        // Storage unavailable: the next start shows the default until asked.
      }
    },
    () => {},
  );
}

function listenChrome(): () => void {
  const unlisten = listen<unknown>(WINDOW_CHROME_EVENT, ({ payload }) => takeInfo(payload)).catch(
    () => null,
  );
  return () => {
    unlisten.then((f) => f?.()).catch(() => {});
  };
}

/**
 * A main window follows its title bar: the shell's answer (the page may
 * have been reloaded since the window was built), live switches, and on
 * Linux the desktop's button layout, asked again on focus (GNOME Tweaks may
 * have changed it meanwhile). Returns the stop function.
 */
export function startWindowChrome(): () => void {
  void askInfo();
  const stopListening = listenChrome();
  void loadWindowControls();
  const refresh = () => void loadWindowControls();
  if (OS === 'linux') window.addEventListener('focus', refresh);
  return () => {
    stopListening();
    window.removeEventListener('focus', refresh);
  };
}

/** The Settings window: the main windows' title bar, kept current. */
export function useChromeInfo(): WindowChromeInfo | null {
  const info = useWindowChrome((s) => s.info);
  useEffect(() => {
    void askInfo();
    return listenChrome();
  }, []);
  return info;
}

/** The setting differs from what the windows have, and only a restart changes them (macOS). */
export function restartNeeded(info: WindowChromeInfo | null, setting: WindowChrome): boolean {
  return !!info && !info.live && info.chrome !== setting;
}

// ---- the window's own state ---------------------------------------------------

export interface WindowFrame {
  maximized: boolean;
  fullscreen: boolean;
  /** The window is the active one (inactive: the buttons dim, as the system's do). */
  focused: boolean;
}

/** What `watchWindowFrame` reads; the current Tauri window by default. */
export interface FrameSource {
  isMaximized: () => Promise<boolean>;
  isFullscreen: () => Promise<boolean>;
  onResized: (handler: () => void) => Promise<() => void>;
  onFocusChanged: (handler: (focused: boolean) => void) => Promise<() => void>;
}

function currentFrameSource(): FrameSource | null {
  try {
    const w = getCurrentWindow();
    return {
      isMaximized: () => w.isMaximized(),
      isFullscreen: () => w.isFullscreen(),
      onResized: (handler) => w.onResized(() => handler()),
      onFocusChanged: (handler) => w.onFocusChanged(({ payload }) => handler(payload)),
    };
  } catch {
    // Outside the shell (a plain browser): nothing to follow.
    return null;
  }
}

/**
 * Follows maximize, full screen and focus: once now, then after each burst
 * of resize events (maximize, restore, full screen and the OS's own snapping
 * all resize the window) and on every focus change. Returns the stop function.
 */
export function watchWindowFrame(
  onChange: (patch: Partial<WindowFrame>) => void,
  source: FrameSource | null = currentFrameSource(),
): () => void {
  if (!source) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = () => {
    void Promise.all([source.isMaximized(), source.isFullscreen()]).then(
      ([maximized, fullscreen]) => {
        if (!stopped) onChange({ maximized: maximized === true, fullscreen: fullscreen === true });
      },
      () => {},
    );
  };
  read();
  const stops = [
    source.onResized(() => {
      clearTimeout(timer);
      timer = setTimeout(read, RESIZE_SETTLE_MS);
    }),
    source.onFocusChanged((focused) => {
      if (!stopped) onChange({ focused });
    }),
  ];
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const stop of stops) stop.then((f) => f()).catch(() => {});
  };
}

/** The window's state while `enabled` (the integrated title bar is shown). */
export function useWindowFrame(enabled: boolean, source?: FrameSource | null): WindowFrame {
  const [frame, setFrame] = useState<WindowFrame>(() => ({
    maximized: false,
    fullscreen: false,
    focused: typeof document.hasFocus === 'function' ? document.hasFocus() : true,
  }));
  useEffect(() => {
    if (!enabled) return;
    return watchWindowFrame(
      (patch) => setFrame((f) => ({ ...f, ...patch })),
      source === undefined ? currentFrameSource() : source,
    );
  }, [enabled, source]);
  return frame;
}

// ---- where things go ----------------------------------------------------------

export interface TitleBarPlan {
  /**
   * The title row is ours (the integrated title bar): the tab row above the
   * main column, beside the sidebar. Otherwise the system draws it.
   */
  shown: boolean;
  /** The app's window buttons at the row's end, in order. */
  end: WindowControl[];
  /**
   * What sits at the window's top-left corner, over the start of the sidebar
   * header (which is as tall as the row): room for macOS's traffic lights, or
   * the buttons a Linux desktop puts on the left.
   */
  corner: { inset: number; controls: WindowControl[] } | null;
  /** Empty parts drag the window and a double click maximizes (not in full screen). */
  drag: boolean;
  /** Linux: a 1 px outline, since an undecorated GTK window has no border or shadow. */
  outline: boolean;
}

const NO_TITLE_BAR: TitleBarPlan = {
  shown: false,
  end: [],
  corner: null,
  drag: false,
  outline: false,
};

/**
 * The title row for this window. macOS keeps its traffic lights (they hide
 * in full screen, and so does the room for them); Windows puts its three
 * buttons at the end; Linux follows the desktop's layout on both sides. In
 * full screen the app draws no buttons: the system ones are gone too.
 */
export function titleBarPlan(opts: {
  os: Os;
  integrated: boolean;
  frame: Pick<WindowFrame, 'maximized' | 'fullscreen'>;
  controls: WindowControls;
}): TitleBarPlan {
  const { os, integrated, frame, controls } = opts;
  if (!integrated) return NO_TITLE_BAR;
  const full = frame.fullscreen;
  const lights = os === 'macos' && !full;
  const start = os === 'linux' && !full ? controls.start : [];
  return {
    shown: true,
    end: os === 'macos' || full ? [] : controls.end,
    corner:
      lights || start.length > 0
        ? { inset: lights ? TRAFFIC_LIGHTS_WIDTH : 0, controls: start }
        : null,
    drag: !full,
    outline: os === 'linux' && !frame.maximized && !full,
  };
}

/**
 * px the window buttons in the corner take from the sidebar header (Linux
 * buttons on the left). The sidebar's minimum width grows by it, so the
 * app's name beside them never truncates; the traffic lights' room is
 * not added: the app's name in the header gives way to them (truncates).
 */
export function cornerButtonsWidth(corner: TitleBarPlan['corner']): number {
  const n = corner?.controls.length ?? 0;
  return n > 0 ? n * ADWAITA_BUTTON_WIDTH + ADWAITA_EDGE : 0;
}

/**
 * The title row's height: `--h-header` (44 px) on every OS — the tab row, and
 * the sidebar header beside it, so their bottom edges are one line.
 */
export function titleBarHeight(): string {
  return 'var(--h-header)';
}

// ---- drag regions -------------------------------------------------------------

const DRAG_ATTR = 'data-tauri-drag-region';

/**
 * Props that make an element a drag region of Tauri's own script: a press on
 * the element itself (not its children) drags the window, a double click
 * maximizes it (macOS: zooms). Buttons and tabs inside are never one.
 */
export function dragRegion(on: boolean): { 'data-tauri-drag-region'?: 'true' } {
  return on ? { [DRAG_ATTR]: 'true' } : {};
}

/**
 * Whether the title bar around a component drags the window now (provided by
 * `TitleBar`; false outside one and in full screen) — for content such as
 * the tab strip, whose empty parts are title space too.
 */
export const TitleBarDrag = createContext(false);

export function useTitleBarDrag(): boolean {
  return useContext(TitleBarDrag);
}

/** The event hit an empty part of the title bar. */
export function isDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.getAttribute(DRAG_ATTR) === 'true';
}

// ---- window commands ----------------------------------------------------------

/** Pointer travel, px, before a press on a drag region becomes a window drag (Linux). */
export const DRAG_THRESHOLD = 4;

/**
 * Linux: a press on a drag region drags the window only once the pointer has
 * moved `DRAG_THRESHOLD` px with the button held; a double click maximizes.
 *
 * Why: Tauri's own drag script calls `start_dragging` on the press itself. Under
 * WSLg (Wayland, RDP) a move started by a click that never moves — or by the
 * first press of a double click, the second one maximizing the window — could
 * stay grabbed by the compositor: the window got no hover any more, Windows
 * showed its snap bar at the top (2026-12). Runs in the window's capture phase,
 * before Tauri's `document` listener, and keeps the press from reaching it.
 * Returns the removal (tests).
 */
export function installDeferredDrag(
  win: Window,
  actions: { startDragging: () => unknown; toggleMaximize: () => unknown },
): () => void {
  let pressed: { x: number; y: number } | null = null;
  const down = (e: MouseEvent) => {
    if (e.button !== 0 || (e.detail !== 1 && e.detail !== 2) || !isDragTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    pressed = null;
    if (e.detail === 2) void actions.toggleMaximize();
    else pressed = { x: e.screenX, y: e.screenY };
  };
  const move = (e: MouseEvent) => {
    if (!pressed) return;
    if ((e.buttons & 1) === 0) {
      pressed = null;
      return;
    }
    if (Math.hypot(e.screenX - pressed.x, e.screenY - pressed.y) < DRAG_THRESHOLD) return;
    pressed = null;
    void actions.startDragging();
  };
  const reset = () => {
    pressed = null;
  };
  win.addEventListener('mousedown', down, true);
  win.addEventListener('mousemove', move, true);
  win.addEventListener('mouseup', reset, true);
  win.addEventListener('blur', reset);
  return () => {
    win.removeEventListener('mousedown', down, true);
    win.removeEventListener('mousemove', move, true);
    win.removeEventListener('mouseup', reset, true);
    win.removeEventListener('blur', reset);
  };
}

async function windowCall(f: (w: ReturnType<typeof getCurrentWindow>) => Promise<unknown>) {
  try {
    await f(getCurrentWindow());
  } catch (e) {
    toast.error(describeError(e));
  }
}

/** What the window buttons and the title bar's menu do. Close asks about live sessions first. */
export const windowActions = {
  minimize: () => windowCall((w) => w.minimize()),
  toggleMaximize: () => windowCall((w) => w.toggleMaximize()),
  startDragging: () => windowCall((w) => w.startDragging()),
  close: () => windowCall((w) => w.close()),
};

/** A button's name, as the system's own: Windows says «Свернуть в окно», GNOME «Восстановить». */
export function captionLabel(control: WindowControl, os: Os, maximized: boolean): string {
  switch (control) {
    case 'minimize':
      return 'Свернуть';
    case 'maximize':
      if (!maximized) return 'Развернуть';
      return os === 'windows' ? 'Свернуть в окно' : 'Восстановить';
    case 'close':
      return 'Закрыть';
  }
}

/**
 * Right click on an empty part of the title bar on Windows and Linux: what
 * the system's window menu would offer there. macOS has no such menu.
 */
export function windowMenu(maximized: boolean): CtxItem[] {
  return [
    { label: 'Свернуть', action: windowActions.minimize },
    { label: maximized ? 'Восстановить' : 'Развернуть', action: windowActions.toggleMaximize },
    'separator',
    { label: 'Закрыть', action: windowActions.close },
  ];
}

// ---- the setting --------------------------------------------------------------

/** Shown under «Заголовок окна» while the choice waits for a restart (macOS). */
export const WINDOW_CHROME_RESTART = 'Изменение вступит в силу после перезапуска';

/** The setting's hint: what the two choices mean on this OS. */
export function windowChromeHint(os: Os): string {
  switch (os) {
    case 'macos':
      return 'Встроенный — вкладки в строке заголовка, рядом с кнопками окна. Меняется после перезапуска';
    case 'windows':
      return 'Встроенный — вкладки и кнопки окна в одной строке; системный — заголовок Windows над вкладками';
    case 'linux':
      return 'Встроенный — вкладки и кнопки окна в одной строке, кнопки — по настройке среды; системный — заголовок рисует система';
  }
}
