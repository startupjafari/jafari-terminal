/**
 * Russian strings of the «infra» redesign agent (merged into `ru`, the key type
 * source). Only this agent edits this file and `en-rd-infra.ts`; nobody edits
 * ru.ts / en.ts / index.ts during the redesign, so branches merge without conflicts.
 * Keys are flat and must not repeat a key of another catalog.
 */
export const ruRdInfra = {
  'servers.kpi.total': 'Серверы',
  'servers.kpi.totalHint': 'из них продакшен: {n}',
  'servers.kpi.healthy': 'Агент в порядке',
  'servers.kpi.healthyHint': 'из {n} с агентом',
  'servers.kpi.attention': 'Требуют внимания',
  'servers.kpi.attentionHint': 'агент отстал или с ошибкой',
  'servers.kpi.noAgent': 'Без агента',
  'servers.kpi.noAgentHint': 'настраиваются вручную',
  'servers.search': 'Поиск по имени, адресу, пользователю',
  'servers.col.access': 'Группа и пользователи ОС',
  'servers.moreProblems': 'ещё {n}',
  'servers.details.open': 'Подробности сервера {name}',
  'servers.details.edit': 'Изменить',
  'servers.details.server': 'Сервер',
  'servers.details.copyHost': 'Скопировать адрес',
  'servers.details.state': 'Состояние',
  'servers.details.krl': 'Список отзыва (KRL)',
  'servers.details.config': 'Конфигурация',
  'servers.details.version': 'Версия агента',
  'servers.details.hostCert': 'Сертификат хоста',
  'servers.details.hostCert.yes': 'Установлен',
  'servers.details.hostCert.no': 'Нет',
  'servers.details.problems': 'Проблемы агента',
  'servers.details.ofExpected': 'версия {applied} из {expected}',
};
