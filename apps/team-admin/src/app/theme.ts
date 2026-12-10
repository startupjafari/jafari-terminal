export type ThemeChoice = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'jafari-team-admin.theme';

/**
 * The saved theme. Two choices only, light and dark: with nothing saved (or the
 * «system» value an older build stored) the first visit takes the OS preference,
 * and from the first switch on the choice is the person's own.
 */
export function loadThemeChoice(): ThemeChoice {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Storage unavailable: take the OS preference.
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Applies the theme to <html> exactly as the desktop app does (app/theme.ts):
 * `data-theme` for the design-system tokens and the `.dark` class for the kit.
 */
export function applyTheme(choice: ThemeChoice, persist = false) {
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, choice);
    } catch {
      // Not persisted.
    }
  }
  document.documentElement.dataset.theme = choice;
  document.documentElement.classList.toggle('dark', choice === 'dark');
}
