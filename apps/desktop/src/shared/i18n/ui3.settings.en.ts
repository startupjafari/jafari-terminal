// Settings window strings added by the UI refactor v3 (ТЗ §33), spread into en.ts.

import type { ui3SettingsRu } from './ui3.settings.ru';

export const ui3SettingsEn: Record<keyof typeof ui3SettingsRu, string> = {
  'settings.search.label': 'Search settings',
  'settings.search.placeholder': 'Search settings',
  'settings.search.clear': 'Clear search',
  'settings.search.results': 'Settings found',
  'settings.search.empty': 'Nothing found for “{q}”',
  'settings.search.emptyHint':
    'Names and descriptions of settings are searched — try another word, such as “font” or “password”',
  'settings.save.saving': 'Saving…',
  'settings.save.saved': 'Saved',
  'settings.save.failed': 'Setting not saved',
  'settings.problem.open': 'Show the error',
  'settings.problem.details': 'Details',
  'settings.problem.code': 'Error code: {code}',
  'settings.problem.retry': 'Retry',
  'settings.problem.copy': 'Copy',
  'settings.problem.copied': 'Copied',
  'settings.problem.dismiss': 'Dismiss',
  'settings.logs.loadFailed': 'Could not list the session logs',
  'settings.logs.deleteFailed': 'Could not delete the log',
  'settings.logs.retry': 'Retry',
  'settings.knownHosts.loadFailed': 'Could not load the trusted keys',
  'settings.knownHosts.deleteFailed': 'Could not delete the key',
  'settings.secrets.loadFailed': 'Could not read the state of the password stores',
  'settings.secrets.lockFailed': 'Could not lock the vault',
  'settings.preview.terminal': 'Preview',
  'settings.preview.terminalNote':
    'A sample, not a real session: the terminal’s font, size, cursor and palette in the current theme',
  // ── wave C: button hierarchy ──
  'settings.hotkeys.unbind': 'Remove shortcut: {action}',
};
