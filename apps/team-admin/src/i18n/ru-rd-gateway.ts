/**
 * Russian strings of the «gateway» redesign agent (merged into `ru`, the key type
 * source). Only this agent edits this file and `en-rd-gateway.ts`; nobody edits
 * ru.ts / en.ts / index.ts during the redesign, so branches merge without conflicts.
 * Keys are flat and must not repeat a key of another catalog.
 */
export const ruRdGateway = {
  'filterPanel.title': 'Фильтры',
  'filterPanel.buttonActive': 'Фильтры, включено: {n}',
  'filterPanel.lead': 'Список обновляется сразу, как только меняете поле.',
  'filterPanel.leadActive': 'Включено фильтров: {n}. Список обновляется сразу.',
  'filterPanel.done': 'Готово',
  'filterPanel.quick': 'Быстрый отбор',
  'audit.col.who': 'Участник и сервер',
  'gateways.kpi.total': 'Шлюзы',
  'gateways.kpi.totalHint': 'подключено: {n}',
  'gateways.kpi.online': 'На связи',
  'gateways.kpi.onlineHint': 'ответ за последние 2 мин',
  'gateways.kpi.attention': 'Требуют внимания',
  'gateways.kpi.attentionHint': 'нет связи: {stale} · не готовы: {setup}',
  'gateways.kpi.live': 'Живые сессии',
  'gateways.kpi.liveHint': 'идут через шлюзы сейчас',
  'gwSettings.panel.recording': 'Запись',
  'gwSettings.panel.recordingHint': 'Что попадает в запись и сколько она хранится',
  'gwSettings.panel.limits': 'Пределы сессии',
  'gwSettings.panel.limitsHint': 'Когда шлюз сам закрывает сессию',
  'sessions.via': 'через {gateway}',
  'sessions.filter.liveOnly': 'Только идущие',
  'sessions.shown': 'Показано: {n}. Это все.',
  'sessions.shownMore': 'Показано: {n}. Есть ещё.',
};
