/**
 * Kazakh strings for the keys of `ru-rd-approvals.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdApprovals } from './ru-rd-approvals';

export const kkRdApprovals: Record<keyof typeof ruRdApprovals, string> = {
  'settings.space.description': 'Кеңістік атауы және қатысушылар сеансының мерзімі.',
  'settings.devices.title': 'Құрылғылар мен серверлер',
  'settings.devices.description': 'Қатысушылар әкімшісіз не істей алады.',
  'settings.oidc.off': 'SSO арқылы кіру өшірулі',
  'settings.oidc.offHint': 'Провайдер мен клиент параметрлерін көрсету үшін OIDC қосыңыз.',
  'settings.siem.off': 'Журнал экспорты өшірулі',
  'settings.siem.offHint': 'syslog немесе webhook қабылдағышын көрсету үшін экспортты қосыңыз.',
  'security.webhook.off': 'Webhook өшірулі',
  'changes.count': 'Өзгерістер: {n}',
  'breakGlass.serialNo': 'сериялық № {serial}',
  'breakGlass.kpi.valid': 'Әрекетте',
  'breakGlass.kpi.validHint': 'серверлер қабылдайды',
  'breakGlass.kpi.used': 'Пайдаланылған',
  'breakGlass.kpi.usedHint': 'әр кіру журналда',
  'breakGlass.kpi.expired': 'Мерзімі өткен',
  'breakGlass.kpi.expiredHint': 'жарамдылық мерзімі бітті',
  'breakGlass.kpi.revoked': 'Кері қайтарылған',
  'breakGlass.kpi.revokedHint': 'серверлер қабылдамайды',
  'breakGlass.search': 'Белгі, себеп немесе сериялық нөмір',
  'breakGlass.details.action': 'Сертификат туралы мәлімет: {label}',
  'breakGlass.details.description':
    'Сертификаттың өзін сервер сақтамайды: мұнда тек ол туралы мәлімет бар.',
  'breakGlass.details.copyKeyId': 'Кілт идентификаторын көшіру',
  'breakGlass.details.keyId': 'Кілт идентификаторы',
  'breakGlass.details.copyFingerprint': 'Кілттің саусақ ізін көшіру',
};
