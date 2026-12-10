import type { ruRdGateway } from './ru-rd-gateway';

/** English strings of the «gateway» redesign agent: the same keys as `ru-rd-gateway.ts`. */
export const enRdGateway: Record<keyof typeof ruRdGateway, string> = {
  'filterPanel.title': 'Filters',
  'filterPanel.buttonActive': 'Filters, {n} set',
  'filterPanel.lead': 'The list updates as soon as you change a field.',
  'filterPanel.leadActive': '{n} filters set. The list updates at once.',
  'filterPanel.done': 'Done',
  'filterPanel.quick': 'Quick filter',
  'audit.col.who': 'Member and server',
  'gateways.kpi.total': 'Gateways',
  'gateways.kpi.totalHint': 'enrolled: {n}',
  'gateways.kpi.online': 'Reporting',
  'gateways.kpi.onlineHint': 'answered in the last 2 min',
  'gateways.kpi.attention': 'Need attention',
  'gateways.kpi.attentionHint': 'not reporting: {stale} · not set up: {setup}',
  'gateways.kpi.live': 'Live sessions',
  'gateways.kpi.liveHint': 'through gateways now',
  'gwSettings.panel.recording': 'Recording',
  'gwSettings.panel.recordingHint': 'What goes into a recording and how long it is kept',
  'gwSettings.panel.limits': 'Session limits',
  'gwSettings.panel.limitsHint': 'When the gateway ends a session by itself',
  'sessions.via': 'via {gateway}',
  'sessions.filter.liveOnly': 'Live only',
  'sessions.shown': 'Shown: {n}. That is all.',
  'sessions.shownMore': 'Shown: {n}. There are more.',
};
