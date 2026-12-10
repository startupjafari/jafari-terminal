/**
 * Russian strings of the «approvals» redesign agent (merged into `ru`, the key type
 * source). Only this agent edits this file and `en-rd-approvals.ts`; nobody edits
 * ru.ts / en.ts / index.ts during the redesign, so branches merge without conflicts.
 * Keys are flat and must not repeat a key of another catalog.
 */
export const ruRdApprovals = {
  'settings.space.description': 'Название пространства и срок сессии участников.',
  'settings.devices.title': 'Устройства и серверы',
  'settings.devices.description': 'Что участники делают без администратора.',
  'settings.oidc.off': 'Вход через SSO выключен',
  'settings.oidc.offHint': 'Включите OIDC, чтобы указать провайдера и параметры клиента.',
  'settings.siem.off': 'Экспорт журнала выключен',
  'settings.siem.offHint': 'Включите экспорт, чтобы указать приёмник syslog или webhook.',
  'security.webhook.off': 'Webhook выключен',
  'changes.count': 'Изменений: {n}',
};
