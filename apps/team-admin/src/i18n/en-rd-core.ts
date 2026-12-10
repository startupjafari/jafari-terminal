import type { ruRdCore } from './ru-rd-core';

/** English strings of the redesigned kit, shell and shared components. */
export const enRdCore: Record<keyof typeof ruRdCore, string> = {
  // ── kit ──
  'ui.breadcrumb': 'Breadcrumb',
  'ui.table.empty': 'empty',
  'ui.table.rows': 'Rows: {n}',
  'ui.table.page': 'page {page} of {pages}',
  'ui.table.perPage': 'Per page',
  'ui.table.prev': 'Previous page',
  'ui.table.next': 'Next page',
  'ui.table.goToPage': 'Page {page}',

  // ── shell ──
  'shell.product': 'Jafari Terminal Teams',
  'shell.menu.open': 'Open the sections menu',
  'shell.sidebar.collapse': 'Collapse the sidebar',
  'shell.sidebar.expand': 'Expand the sidebar',
  'shell.userMenu': 'Account menu: {name}',

  // ── server groups (reference screen) ──
  'groups.kpi.groups': 'Groups',
  'groups.kpi.groupsHint': 'grp-… principals',
  'groups.kpi.servers': 'Servers in groups',
  'groups.kpi.serversHint': 'of {n} in the space',
  'groups.kpi.ungrouped': 'Servers without a group',
  'groups.kpi.ungroupedHint': 'access by environment only',
  'groups.kpi.policies': 'Policies with groups',
  'groups.kpi.policiesHint': 'of {n} policies',
  'groups.search': 'Search by name or principal',
  'groups.count': 'Shown {shown} of {total}',
  'groups.copyPrincipal': 'Copy principal {principal}',
};
