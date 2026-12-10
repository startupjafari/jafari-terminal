/**
 * Kazakh strings for the keys of `ru-rd-gateway.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdGateway } from './ru-rd-gateway';

export const kkRdGateway: Record<keyof typeof ruRdGateway, string> = {
  'filterPanel.title': 'Сүзгілер',
  'filterPanel.buttonActive': 'Сүзгілер, қосулы: {n}',
  'filterPanel.lead': 'Өрісті өзгерткен бойда тізім жаңарады.',
  'filterPanel.leadActive': 'Қосулы сүзгілер: {n}. Тізім бірден жаңарады.',
  'filterPanel.done': 'Дайын',
  'filterPanel.quick': 'Жылдам сүзгі',
  'audit.col.who': 'Қатысушы және сервер',
  'gateways.kpi.total': 'Шлюздер',
  'gateways.kpi.totalHint': 'тіркелгені: {n}',
  'gateways.kpi.online': 'Байланыста',
  'gateways.kpi.onlineHint': 'соңғы 2 минутта жауап берді',
  'gateways.kpi.attention': 'Назар керек',
  'gateways.kpi.attentionHint': 'офлайн: {stale} · баптаусыз: {setup}',
  'gateways.kpi.live': 'Белсенді сеанстар',
  'gateways.kpi.liveHint': 'қазір шлюздер арқылы өтуде',
  'gwSettings.panel.recording': 'Жазба',
  'gwSettings.panel.recordingHint': 'Жазбаға не түседі және ол қанша сақталады',
  'gwSettings.panel.limits': 'Сеанс шектері',
  'gwSettings.panel.limitsHint': 'Шлюз сеансты қашан өзі жабады',
  'sessions.via': 'шлюз: {gateway}',
  'sessions.filter.liveOnly': 'Тек белсенділер',
  'sessions.shown': 'Көрсетілді: {n}. Бары осы.',
  'sessions.shownMore': 'Көрсетілді: {n}. Тағы бар.',
};
