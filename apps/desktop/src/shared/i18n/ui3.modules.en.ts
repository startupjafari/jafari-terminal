// UI refactor v3, Modules agent. Spread into en.ts as one block.

import type { ui3ModulesRu } from './ui3.modules.ru';

export const ui3ModulesEn: Record<keyof typeof ui3ModulesRu, string> = {
  'ui3.modules.common.clearFilter': 'Clear filter',
  'ui3.modules.servers.noMatch': 'No servers match «{query}»',
  'ui3.modules.servers.favoritesEmpty': 'No favourites yet',
  'ui3.modules.servers.favoritesEmptyHint':
    'Star a server: context menu → «Add to favourites».',
  'ui3.modules.servers.groupEmpty': 'This group has no servers',
  'ui3.modules.servers.groupEmptyHint': 'Drag a server here in the sidebar, or add a new one.',
  'ui3.modules.servers.addServer': 'Add server',
};
