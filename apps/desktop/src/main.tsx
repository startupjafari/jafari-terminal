import './boot';
import { StrictMode, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { applyInitialAppearance } from './app/appearance';
import { windowRole, type WindowRole } from './app/auxWindows';
import { applyPlatformAttributes, OS } from './app/platform';
import { ContextMenuHost } from './components/ContextMenuHost';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installDeferredDrag, windowActions } from './layouts/windowChrome';
import './styles/index.css';

// Before the first frame: CSS keyed on `data-os`, `data-theme` and
// `data-density` must not flicker. The theme and density come from the last
// run (or the OS on a first start) until the settings arrive over IPC. The
// same for every window: they share one WebView storage, so one cache.
applyPlatformAttributes();
applyInitialAppearance();
// Linux: the window drags only once the pointer moves (layouts/windowChrome.ts).
if (OS === 'linux') installDeferredDrag(window, windowActions);

/** This window's label (`main`, `settings`, `diagnostics`); `main` outside Tauri. */
function currentLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return 'main';
  }
}

/**
 * One bundle for every window; the label picks the root. Each root is its own
 * chunk, so Settings does not load the terminal (and the main window's stores
 * do not start) in a window that never shows it.
 */
const ROOTS: Record<WindowRole, () => Promise<ComponentType>> = {
  main: () => import('./app/App').then((m) => m.App),
  settings: () => import('./windows/SettingsWindow').then((m) => m.SettingsWindow),
  diagnostics: () => import('./windows/DiagnosticsWindow').then((m) => m.DiagnosticsWindow),
};

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

void ROOTS[windowRole(currentLabel())]().then((Root) =>
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary>
        <Root />
        {/* Windows: context menus drawn in the page (app/contextMenu.ts). */}
        <ContextMenuHost />
      </ErrorBoundary>
    </StrictMode>,
  ),
);
