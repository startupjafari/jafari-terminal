/**
 * Kazakh strings for the keys of `ru-rd-core.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdCore } from './ru-rd-core';

export const kkRdCore: Record<keyof typeof ruRdCore, string> = {
  // ── kit ──
  'ui.breadcrumb': 'Бет жолы',
  'ui.table.empty': 'бос',
  'ui.table.rows': 'Жолдар: {n}',
  'ui.table.page': 'бет {page} / {pages}',
  'ui.table.perPage': 'Бетте',
  'ui.table.prev': 'Алдыңғы бет',
  'ui.table.next': 'Келесі бет',
  'ui.table.goToPage': 'Бет {page}',

  // ── shell ──
  'shell.product': 'Jafari Terminal Teams',
  'shell.menu.open': 'Бөлімдер мәзірін ашу',
  'shell.sidebar.collapse': 'Мәзірді жию',
  'shell.sidebar.expand': 'Мәзірді жаю',
  'shell.userMenu': 'Есептік жазба мәзірі: {name}',

  // ── server groups (reference screen) ──
  'groups.kpi.groups': 'Топтар',
  'groups.kpi.groupsHint': 'grp-<атау> белгісі',
  'groups.kpi.servers': 'Топтардағы серверлер',
  'groups.kpi.serversHint': 'кеңістікте барлығы {n}',
  'groups.kpi.ungrouped': 'Топсыз серверлер',
  'groups.kpi.ungroupedHint': 'орта бойынша қолжетімділік',
  'groups.kpi.policies': 'Топтары бар саясаттар',
  'groups.kpi.policiesHint': 'барлығы {n} саясат',
  'groups.search': 'Атауы не белгісі бойынша іздеу',
  'groups.count': 'Көрсетілген: {shown} / {total}',
  'groups.copyPrincipal': 'Белгіні көшіру: {principal}',
};
