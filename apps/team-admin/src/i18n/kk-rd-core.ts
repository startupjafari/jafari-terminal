/**
 * Kazakh strings for the keys of `ru-rd-core.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdCore } from './ru-rd-core';

export const kkRdCore: Record<keyof typeof ruRdCore, string> = {
  // ── kit ──
  'ui.breadcrumb': 'Путь к странице',
  'ui.table.empty': 'пусто',
  'ui.table.rows': 'Строк: {n}',
  'ui.table.page': 'страница {page} из {pages}',
  'ui.table.perPage': 'На странице',
  'ui.table.prev': 'Предыдущая страница',
  'ui.table.next': 'Следующая страница',
  'ui.table.goToPage': 'Страница {page}',

  // ── shell ──
  'shell.product': 'Jafari Terminal Teams',
  'shell.menu.open': 'Открыть меню разделов',
  'shell.sidebar.collapse': 'Свернуть меню',
  'shell.sidebar.expand': 'Развернуть меню',
  'shell.userMenu': 'Меню учётной записи: {name}',

  // ── server groups (reference screen) ──
  'groups.kpi.groups': 'Группы',
  'groups.kpi.groupsHint': 'метки grp-…',
  'groups.kpi.servers': 'Серверы в группах',
  'groups.kpi.serversHint': 'из {n} в пространстве',
  'groups.kpi.ungrouped': 'Серверы без группы',
  'groups.kpi.ungroupedHint': 'доступ только по окружению',
  'groups.kpi.policies': 'Политики с группами',
  'groups.kpi.policiesHint': 'из {n} политик',
  'groups.search': 'Поиск по названию или метке',
  'groups.count': 'Показано {shown} из {total}',
  'groups.copyPrincipal': 'Скопировать метку {principal}',
};
