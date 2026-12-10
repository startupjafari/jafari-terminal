/**
 * Kazakh strings for the keys of `ru-rd-entry.ts`. The record type keeps the two files
 * in step: a key missing here, or one the Russian file does not have, fails the build.
 */
import type { ruRdEntry } from './ru-rd-entry';

export const kkRdEntry: Record<keyof typeof ruRdEntry, string> = {
  'overview.tile.connected': 'Қазір қосылған',
  'overview.tile.members': 'Белсенді қатысушы',
  'overview.tile.servers': 'Серверлер',
  'overview.tile.gatewaySessions': 'Шлюз сеанстары',
  'overview.attention.title': 'Назар аударыңыз',
  'overview.attention.toDecideHint': 'Сіз шеше алатын қолжетімділік сұраулары',
  'overview.critical.short': 'Оқылмағандар — алдымен қараңыз',
  'overview.critical.none': 'Оқылмаған сыни хабарландырулар жоқ',
  'overview.critical.noneHint': 'Қалған хабарландырулар — «Хабарландырулар» бөлімінде.',
  'overview.lag.count': 'Серверлер: {n}',
  'overview.presence.count': 'Сеанстар: {n}',
  'overview.attention.subtitle': 'Әрекетті қажет ететін кезектер мен ақаулар',
  'overview.lag.short': 'Қайтарып алу тізімі қолданылмаған немесе агент үнсіз',
  'overview.lag.krlShort': 'KRL',
  'overview.lag.krlOf': 'Агент KRL: {agent}, кеңістік KRL: {space}',
  'overview.presence.short': 'Terminal қосымшаларының сигналдары бойынша SSH-сеанстар',
  'overview.events.who': 'Қатысушы және сервер',

  'presence.kpi.members': 'Желідегі қатысушылар',
  'presence.kpi.membersHint': 'SSH-сеансы ашық',
  'presence.kpi.sessions': 'Ашық сеанстар',
  'presence.kpi.sessionsHint': 'Terminal сигналдары бойынша',
  'presence.kpi.servers': 'Серверлер',
  'presence.kpi.serversHint': 'Сеанстары ашық',
  'presence.kpi.devices': 'Құрылғылар',
  'presence.kpi.devicesHint': 'Сеанстары белсенді',
  'presence.col.memberDevice': 'Қатысушы және құрылғы',
  'presence.col.serverUser': 'Сервер және ОЖ пайдаланушысы',
  'presence.search': 'Қатысушы, құрылғы немесе сервер',
  'presence.shown': 'Көрсетілген: {shown} / {total}',
  'presence.heartbeatAgo': 'сигнал: {time}',

  'notifications.filter.read': 'Оқылуы',
  'notifications.filter.all': 'Барлығы',
  'notifications.count': 'Оқылмаған: {unread} / {total}',

  'login.brand.product': 'Jafari Terminal Teams',
  'login.brand.subtitle':
    'Кеңістік әкімшісінің консолі: қатысушылар мен құрылғылар, серверлерге қолжетімділік, журнал.',
  'login.brand.point.certs': 'Серверлерге SSH-сертификаттар арқылы қолжетімділік',
  'login.brand.point.approvals': 'Қолжетімділік сұраулары және өзгерістерді растау',
  'login.brand.point.audit': 'Оқиғалар журналы және сеанс жазбалары',
  'login.lead': 'Кеңістіктегі есептік жазбаңызбен кіріңіз.',
  'login.step.newPassword': 'Бастапқы құпиясөзді ауыстыру',
  'login.step.totpEnroll': 'Аутентификаторды баптау',
  'login.step.totp': 'Кіруді растау',
};
