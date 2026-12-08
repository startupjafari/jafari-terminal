import { create } from 'zustand';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { useUi } from '../../../stores/ui';

/**
 * Whether anyone can see the server tools (ТЗ §29 «приостановка
 * необязательного мониторинга неактивных вкладок»): the window is shown
 * (not hidden, not minimised) and it shows the terminals, not Домой or the
 * server list. A section is mounted only while it is the open one of the
 * active tab, so together with this nobody's poll runs for a view nobody
 * looks at.
 */
interface PageActivity {
  /** `document.hidden`: another app's full screen, a hidden window. */
  hidden: boolean;
  /** Minimised (WebKitGTK keeps `document.hidden` false for that). */
  minimized: boolean;
}

export const usePageActivity = create<PageActivity>(() => ({
  hidden: typeof document !== 'undefined' && document.hidden,
  minimized: false,
}));

/**
 * Whether the view counts: only in the main window, after
 * [`startPageActivity`] (components rendered on their own — tests, other
 * windows — have no app views around them).
 */
let followView = false;

/** The terminals view is in front and the window can be seen. */
export function pageActive(): boolean {
  const a = usePageActivity.getState();
  return !a.hidden && !a.minimized && (!followView || useUi.getState().view === 'terminals');
}

let started = false;

/**
 * The main window: follow the window and the app's view. Returns the stop
 * function (the view stops counting; the window listeners stay).
 */
export function startPageActivity(): () => void {
  watchPageActivity();
  followView = true;
  // Polls waiting for the terminals view re-check now.
  useUi.setState({});
  return () => {
    followView = false;
    useUi.setState({});
  };
}

async function checkMinimized() {
  try {
    const minimized = await getCurrentWindow().isMinimized();
    if (usePageActivity.getState().minimized !== minimized) usePageActivity.setState({ minimized });
  } catch {
    // Not in Tauri (tests): only `document.hidden` counts.
  }
}

/** Starts following the window (once per window; idempotent). */
export function watchPageActivity(): void {
  if (started || typeof document === 'undefined') return;
  started = true;
  const onVisibility = () => {
    usePageActivity.setState({ hidden: document.hidden });
    void checkMinimized();
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onVisibility);
  window.addEventListener('blur', onVisibility);
  try {
    // Minimise and restore come as resizes on every platform.
    getCurrentWindow()
      .onResized(() => void checkMinimized())
      .catch(() => {});
  } catch {
    // Not in Tauri.
  }
  void checkMinimized();
}

/**
 * Calls `onChange` whenever `pageActive()` flips; returns the unsubscribe.
 */
export function onPageActivity(onChange: (active: boolean) => void): () => void {
  watchPageActivity();
  let last = pageActive();
  const check = () => {
    const now = pageActive();
    if (now !== last) {
      last = now;
      onChange(now);
    }
  };
  const a = usePageActivity.subscribe(check);
  const b = useUi.subscribe(check);
  return () => {
    a();
    b();
  };
}
