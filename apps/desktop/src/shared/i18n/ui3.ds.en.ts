import type { ui3DsRu } from './ui3.ds.ru';

/** English strings of the shared UI primitives (same keys as `ui3.ds.ru.ts`). */
export const ui3DsEn: Record<keyof typeof ui3DsRu, string> = {
  'ui.search.placeholder': 'Search',
  'ui.search.clear': 'Clear search',
  'ui.toolbar.more': 'More actions',
  'ui.status.ok': 'OK',
  'ui.status.warning': 'Warning',
  'ui.status.error': 'Error',
  'ui.status.unknown': 'No data',
  'ui.status.connecting': 'Connecting…',
  'ui.status.stopped': 'Stopped',
  'ui.value.unknown': 'no data',
  'ui.error.title': 'Could not load the data',
  'ui.error.details': 'Technical details',
  'ui.error.retry': 'Retry',
  'ui.loading': 'Loading…',
  'ui.split.resize': 'Pane divider: arrow keys resize, double-click resets',
  'ui.table.empty': 'No data',
  'ui.table.resetWidths': 'Reset column widths',
  'ui.table.resizeHint': 'Drag to resize; double-click to fit the content',
  'ui.table.groupToggle': 'Collapse or expand the group',
};
