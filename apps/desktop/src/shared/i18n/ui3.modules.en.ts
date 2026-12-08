// UI refactor v3, Modules agent. Spread into en.ts as one block.

import type { ui3ModulesRu } from './ui3.modules.ru';

export const ui3ModulesEn: Record<keyof typeof ui3ModulesRu, string> = {
  'ui3.modules.common.clearFilter': 'Clear filter',
  'ui3.modules.servers.noMatch': 'No servers match «{query}»',
  'ui3.modules.servers.favoritesEmpty': 'No favourites yet',
  'ui3.modules.servers.favoritesEmptyHint': 'Star a server: context menu → «Add to favourites».',
  'ui3.modules.servers.groupEmpty': 'This group has no servers',
  'ui3.modules.servers.groupEmptyHint': 'Drag a server here in the sidebar, or add a new one.',
  'ui3.modules.servers.addServer': 'Add server',
  'ui3.modules.auto.col.runbook': 'Runbook',
  'ui3.modules.auto.col.status': 'State',
  'ui3.modules.auto.col.servers': 'Servers',
  'ui3.modules.auto.col.started': 'Started',
  'ui3.modules.auto.col.duration': 'Duration',
  'ui3.modules.auto.col.result': 'OK / failed',
  'ui3.modules.auto.col.steps': 'Steps',
  'ui3.modules.auto.neverRun': 'Never run',
  'ui3.modules.auto.resizeList': 'Runbook list width',
  'ui3.modules.auto.resizeRuns': 'Runs table height',
  'ui3.modules.auto.runbooksToolbar': 'Runbooks: search',
  'ui3.modules.auto.runsToolbar': 'Run history: search',
  'ui3.modules.auto.filterRunbooks': 'Filter runbooks',
  'ui3.modules.auto.filterRuns': 'Filter runs',
  'ui3.modules.auto.runbookToolbar': 'Actions of runbook «{name}»',
  'ui3.modules.auto.noRunbooksHereHint':
    'Create a runbook on the Automation page, or save a module action as a step.',
  'ui3.modules.tunnels.add': 'Add tunnel',
  'ui3.modules.tunnels.actions': 'Actions of tunnel «{name}»',
  'ui3.modules.tunnels.failed': 'The tunnel stopped with an error',
  'ui3.modules.k8s.toolbar': 'Cluster: context, namespace, sudo',
  'ui3.modules.k8s.listToolbar': '{kind}: search and refresh',
};
