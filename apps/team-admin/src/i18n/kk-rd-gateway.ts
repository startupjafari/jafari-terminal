/**
 * Kazakh strings for the keys of `ru-rd-gateway.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdGateway } from './ru-rd-gateway';

export const kkRdGateway: Record<keyof typeof ruRdGateway, string> = {
  'filterPanel.title': 'Фильтры',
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
