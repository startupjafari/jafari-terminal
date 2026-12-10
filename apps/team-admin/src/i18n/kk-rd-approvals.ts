/**
 * Kazakh strings for the keys of `ru-rd-approvals.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdApprovals } from './ru-rd-approvals';

export const kkRdApprovals: Record<keyof typeof ruRdApprovals, string> = {
  'settings.space.description': 'Название пространства и срок сессии участников.',
  'settings.devices.title': 'Устройства и серверы',
  'settings.devices.description': 'Что участники делают без администратора.',
  'settings.oidc.off': 'Вход через SSO выключен',
  'settings.oidc.offHint': 'Включите OIDC, чтобы указать провайдера и параметры клиента.',
  'settings.siem.off': 'Экспорт журнала выключен',
  'settings.siem.offHint': 'Включите экспорт, чтобы указать приёмник syslog или webhook.',
  'security.webhook.off': 'Webhook выключен',
  'changes.count': 'Изменений: {n}',
  'breakGlass.serialNo': 'серийный № {serial}',
  'breakGlass.kpi.valid': 'Действуют',
  'breakGlass.kpi.validHint': 'серверы их принимают',
  'breakGlass.kpi.used': 'Использовались',
  'breakGlass.kpi.usedHint': 'каждый вход — в журнале',
  'breakGlass.kpi.expired': 'Истекли',
  'breakGlass.kpi.expiredHint': 'срок действия вышел',
  'breakGlass.kpi.revoked': 'Отозваны',
  'breakGlass.kpi.revokedHint': 'серверы их не принимают',
  'breakGlass.details.action': 'Сведения о сертификате {label}',
  'breakGlass.details.description': 'Сам сертификат сервер не хранит: здесь только сведения о нём.',
  'breakGlass.details.keyId': 'Идентификатор ключа',
  'breakGlass.details.copyKeyId': 'Скопировать идентификатор ключа',
  'breakGlass.details.copyFingerprint': 'Скопировать отпечаток ключа',
};
