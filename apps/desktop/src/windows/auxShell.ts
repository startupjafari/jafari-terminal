import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Settings } from '@jafari-terminal/shared-types';

import { applyDensity, applyScale, cachedTheme } from '../app/appearance';
import { isMac } from '../app/platform';
import { applyTheme } from '../app/theme';
import { describeError } from '../ipc/errors';
import { startSettingsSync, useSettings } from '../stores/settings';
import { toast } from '../stores/toasts';

/**
 * ⌘W (macOS) / Ctrl+W closes an auxiliary window, as File → Close does for
 * the key window. Taken from the page (`preventDefault`), so on macOS it does
 * not reach the menu bar's «Закрыть панель» of the main window. A key a field
 * took first (the shortcut capture) is left alone. Returns the removal.
 */
export function installCloseKey(
  close: () => Promise<void> = () => getCurrentWindow().close(),
  target: Window = window,
): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.code !== 'KeyW' || e.altKey || e.shiftKey) return;
    const primary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!primary) return;
    e.preventDefault();
    close().catch((err: unknown) => toast.error(describeError(err)));
  };
  target.addEventListener('keydown', onKey);
  return () => target.removeEventListener('keydown', onKey);
}

/**
 * What every auxiliary window does, like the main window: loads the settings
 * and follows them (theme — «system» follows the OS live — and density on
 * <html>; `main.tsx` painted the cached ones before the first frame), stays
 * in step with saves from any window (`startSettingsSync`) and closes on
 * ⌘W / Ctrl+W. Returns the settings (null until loaded).
 */
export function useAuxWindowShell(): Settings | null {
  const settings = useSettings((s) => s.settings);
  const theme = settings?.theme ?? cachedTheme();
  const density = settings?.uiDensity;
  const scale = settings?.uiScale;

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    if (density) applyDensity(density);
  }, [density]);
  useEffect(() => {
    if (scale) applyScale(scale);
  }, [scale]);

  useEffect(() => {
    const fail = (e: unknown) => toast.error(describeError(e));
    useSettings.getState().load().catch(fail);
    const stopSync = startSettingsSync(fail);
    const stopKey = installCloseKey();
    return () => {
      stopSync();
      stopKey();
    };
  }, []);

  return settings;
}

/** Sets the window title; a refusal (tests, no window) changes nothing. */
export function setWindowTitle(title: string) {
  try {
    void getCurrentWindow()
      .setTitle(title)
      .catch(() => {});
  } catch {
    // No Tauri window (tests).
  }
}
