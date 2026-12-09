export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'jafari-team-admin.theme';

export function loadThemeChoice(): ThemeChoice {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // Storage unavailable: follow the OS.
  }
  return 'system';
}

export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): 'dark' | 'light' {
  if (choice === 'system') return prefersDark ? 'dark' : 'light';
  return choice;
}

/**
 * Applies the theme to <html> exactly as the desktop app does (app/theme.ts):
 * `data-theme` for the design-system tokens and the `.dark` class for the kit.
 * Follows the OS while «system» is selected. Returns the cleanup.
 */
export function applyTheme(choice: ThemeChoice, persist = false): () => void {
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, choice);
    } catch {
      // Not persisted.
    }
  }
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  const set = () => {
    const resolved = resolveTheme(choice, media?.matches ?? false);
    document.documentElement.dataset.theme = resolved;
    document.documentElement.classList.toggle('dark', resolved === 'dark');
  };
  set();
  if (choice !== 'system' || !media) return () => {};
  media.addEventListener('change', set);
  return () => media.removeEventListener('change', set);
}
