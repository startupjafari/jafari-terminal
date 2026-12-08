import { getCurrentWebview } from '@tauri-apps/api/webview';
import type { Theme, UiDensity } from '@jafari-terminal/shared-types';

import { startSystemAccent } from './accent';
import { resolveTheme, THEME_CACHE_KEY } from './theme';

/**
 * Appearance known before the settings arrive. Settings come over IPC after
 * the first render; until then <html> carries the last theme and density this
 * install used (localStorage), or the OS preference on a first start. A light
 * setup therefore does not open dark, and a comfortable one does not jump.
 */

const DENSITY_CACHE_KEY = 'jafari-terminal.uiDensity';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The theme choice applied last time; `system` when unknown. */
export function cachedTheme(): Theme {
  const v = read(THEME_CACHE_KEY);
  return v === 'dark' || v === 'light' || v === 'system' ? v : 'system';
}

/** The density applied last time; `compact` when unknown. */
export function cachedDensity(): UiDensity {
  return read(DENSITY_CACHE_KEY) === 'comfortable' ? 'comfortable' : 'compact';
}

/** Puts `data-density` on <html> (CSS tokens follow it) and remembers it. */
export function applyDensity(density: UiDensity, root: HTMLElement = document.documentElement) {
  root.dataset.density = density;
  try {
    localStorage.setItem(DENSITY_CACHE_KEY, density);
  } catch {
    // Storage unavailable: the next start opens compact until settings load.
  }
}

const SCALE_CACHE_KEY = 'jafari-terminal.uiScale';

/** The interface scales Внешний вид offers, percent (the core accepts 80–150). */
export const UI_SCALES = [90, 100, 110, 125] as const;

/** The scale applied last time; 100 when unknown or out of bounds. */
export function cachedScale(): number {
  const n = Number(read(SCALE_CACHE_KEY));
  return Number.isInteger(n) && n >= 80 && n <= 150 ? n : 100;
}

/** What this page zoomed to last (no repeated calls for the same value). */
let appliedScale: number | null = null;

/**
 * Zooms this window's page to `percent` (the WebView's own zoom: text, layout
 * and the terminal's cells scale together, as the browser's zoom does) and
 * remembers it for the next start. Outside Tauri (tests) only remembers.
 */
export function applyScale(percent: number) {
  try {
    localStorage.setItem(SCALE_CACHE_KEY, String(percent));
  } catch {
    // Storage unavailable: the next start opens at 100 % until settings load.
  }
  if (appliedScale === percent) return;
  appliedScale = percent;
  try {
    void getCurrentWebview()
      .setZoom(percent / 100)
      .catch(() => {});
  } catch {
    // No Tauri webview (tests, a plain browser).
  }
}

/** Tests only: forget the zoom applied. */
export function resetScaleForTesting() {
  appliedScale = null;
}

/**
 * Before the first render: theme and density from the cache or the OS, and
 * the system accent (app/accent.ts) — the cached one at once, then it follows
 * the setting and the OS for the life of the window. Every window's entry
 * (`main.tsx`) calls this, so every window follows the accent.
 */
export function applyInitialAppearance(root: HTMLElement = document.documentElement) {
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
  const theme = resolveTheme(cachedTheme(), prefersDark);
  root.dataset.theme = theme;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.density = cachedDensity();
  const scale = cachedScale();
  if (scale !== 100) applyScale(scale);
  startSystemAccent(root);
}
