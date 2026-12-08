import { useSyncExternalStore } from 'react';

import { currentTheme } from '../../app/theme';

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

/**
 * The theme the window shows now (`data-theme` on <html>: «Как в системе»
 * already resolved), following every change — the setting, or the OS while
 * «system» is chosen. For previews drawn in the theme's own colours.
 * An external store: a change made before the subscription (the settings
 * applied in a layout effect on the first load) is not missed.
 */
export function useResolvedTheme(): 'dark' | 'light' {
  return useSyncExternalStore(subscribe, currentTheme);
}
