// UI refactor v3, Layout agent (spec §5–§9): window shell, sidebar, tabs,
// connection navigation, status bar. Spread into en.ts as one block.

import type { ui3LayoutRu } from './ui3.layout.ru';

export const ui3LayoutEn: Record<keyof typeof ui3LayoutRu, string> = {
  'ui3.layout.sidebar.search': 'Search',
  'ui3.layout.sidebar.searchLabel': 'Search servers, groups and tunnels',
  'ui3.layout.tabs.scrollStart': 'Scroll tabs left',
  'ui3.layout.tabs.scrollEnd': 'Scroll tabs right',
  'ui3.layout.tabs.all': 'All tabs ({count})',
  'ui3.layout.tabs.current': 'shown',
  'ui3.layout.nav.open': 'open',
  'ui3.layout.nav.hidden': 'Hidden from the bar',
  'ui3.layout.nav.openSection': 'Open',
  'ui3.layout.nav.pin': 'Pin to the bar',
  'ui3.layout.nav.unpin': 'Unpin',
  'ui3.layout.nav.hide': 'Hide from the bar',
  'ui3.layout.nav.pinned': 'Pinned to the bar',
  'ui3.layout.nav.pinLabel': 'Pin',
  'ui3.layout.section.crashed': 'The «{name}» section ran into an error',
  'ui3.layout.section.crashedHint':
    'The terminal, the connection and the other sections keep working. Details are in the app log.',
  'ui3.layout.section.reopen': 'Reopen the section',
};
