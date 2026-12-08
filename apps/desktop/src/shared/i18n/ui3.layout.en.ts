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
};
