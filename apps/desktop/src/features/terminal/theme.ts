import type { ITheme } from '@xterm/xterm';

/**
 * Terminal palettes matching the app tokens: the background is `--terminal-bg`
 * (index.css, = `background` #0F1117 in the dark theme), the cursor and the
 * selection use `primary` (#3B82F6), the ANSI hues are the palette's own families
 * (blue/emerald/amber/red, the lighter steps for text on dark). Every colour that
 * is text keeps ≥ 3.9:1 on the background (ANSI black is a background colour);
 * `TERMINAL_MIN_CONTRAST` still lifts anything a program pairs badly.
 */
export const TERMINAL_THEMES: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#0f1117',
    foreground: '#e4e8ef',
    cursor: '#3b82f6',
    cursorAccent: '#0f1117',
    selectionBackground: 'rgba(59, 130, 246, 0.35)',
    selectionInactiveBackground: 'rgba(148, 163, 184, 0.22)',
    black: '#202735',
    red: '#f87171',
    green: '#34d399',
    yellow: '#fbbf24',
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: '#22d3ee',
    white: '#cbd5e1',
    // Dim text (prompts' hints, autosuggestions): 4:1 instead of 2.5:1.
    brightBlack: '#64748b',
    brightRed: '#fca5a5',
    brightGreen: '#6ee7b7',
    brightYellow: '#fde68a',
    brightBlue: '#93c5fd',
    brightMagenta: '#d8b4fe',
    brightCyan: '#67e8f9',
    brightWhite: '#f8fafc',
  },
  light: {
    background: '#fafbfd',
    foreground: '#1c2230',
    cursor: '#2563eb',
    cursorAccent: '#fafbfd',
    selectionBackground: 'rgba(37, 99, 235, 0.2)',
    selectionInactiveBackground: 'rgba(100, 116, 139, 0.18)',
    black: '#0b1a33',
    red: '#dc2626',
    // emerald-700: 5.4:1 on the light canvas (emerald-600 was 3.6:1).
    green: '#047857',
    yellow: '#b45309',
    blue: '#1d4ed8',
    magenta: '#9333ea',
    cyan: '#0e7490',
    white: '#cbd5e1',
    brightBlack: '#64748b',
    brightRed: '#ef4444',
    brightGreen: '#10b981',
    brightYellow: '#d97706',
    brightBlue: '#2563eb',
    brightMagenta: '#a855f7',
    brightCyan: '#0891b2',
    brightWhite: '#ffffff',
  },
};

/**
 * Floor for the contrast of text against its background (WCAG ratio). The
 * palettes keep their colours; xterm only adjusts text that would be near
 * invisible — `white`/`brightWhite` (also bold white, drawn bright) on the
 * light background, `black` on the dark one. Block and box-drawing glyphs
 * (half-block images, powerline) are left as they are.
 */
export const TERMINAL_MIN_CONTRAST = 3;

/** Line height of terminal text (a multiple of the font size). */
export const TERMINAL_LINE_HEIGHT = 1.3;

export const DEFAULT_FONT_STACK =
  "'JetBrains Mono', 'Cascadia Mono', 'SF Mono', 'Ubuntu Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace";
