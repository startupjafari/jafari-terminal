/**
 * Russian strings of the «entry» redesign agent (merged into `ru`, the key type
 * source). Only this agent edits this file and `en-rd-entry.ts`; nobody edits
 * ru.ts / en.ts / index.ts during the redesign, so branches merge without conflicts.
 * Keys are flat and must not repeat a key of another catalog.
 */
export const ruRdEntry = {
  'overview.tile.connected': 'Сейчас подключены',
  'overview.tile.members': 'Активные участники',
  'overview.tile.servers': 'Серверы',
  'overview.tile.gatewaySessions': 'Сессии через шлюз',
  'overview.attention.title': 'Требует внимания',
  'overview.attention.toDecideHint': 'Запросы доступа, которые можете решить вы',
  'overview.critical.short': 'Непрочитанные — посмотрите первыми',
  'overview.critical.none': 'Непрочитанных критических уведомлений нет',
  'overview.critical.noneHint': 'Остальные уведомления — в разделе уведомлений.',
  'overview.lag.count': 'Серверов: {n}',
  'overview.presence.count': 'Сессий: {n}',
  'overview.attention.subtitle': 'Очереди и сбои, по которым нужно действие',
  'overview.lag.short': 'Список отзыва не применён или агент молчит',
  'overview.lag.krlShort': 'KRL',
  'overview.lag.krlOf': 'KRL агента {agent}, пространства {space}',
  'overview.presence.short': 'SSH-сессии по сигналам приложений Terminal',
  'overview.events.who': 'Участник и сервер',

  'presence.kpi.members': 'Участники на связи',
  'presence.kpi.membersHint': 'С открытой SSH-сессией',
  'presence.kpi.sessions': 'Открытые сессии',
  'presence.kpi.sessionsHint': 'По сигналам Terminal',
  'presence.kpi.servers': 'Серверы',
  'presence.kpi.serversHint': 'С открытыми сессиями',
  'presence.kpi.devices': 'Устройства',
  'presence.kpi.devicesHint': 'С активными сессиями',
  'presence.col.memberDevice': 'Участник и устройство',
  'presence.col.serverUser': 'Сервер и пользователь ОС',
  'presence.search': 'Участник, устройство или сервер',
  'presence.shown': 'Показано {shown} из {total}',
  'presence.heartbeatAgo': 'сигнал {time}',

  'notifications.filter.read': 'Прочитанность',
  'notifications.filter.all': 'Все',
  'notifications.count': 'Не прочитано: {unread} из {total}',

  'login.brand.product': 'Jafari Terminal Teams',
  'login.brand.subtitle':
    'Консоль администратора пространства: участники и устройства, доступ к серверам, журнал.',
  'login.brand.point.certs': 'Доступ к серверам по SSH-сертификатам',
  'login.brand.point.approvals': 'Запросы доступа и подтверждение изменений',
  'login.brand.point.audit': 'Журнал событий и записи сессий',
  'login.lead': 'Войдите своей учётной записью в пространстве.',
  'login.step.newPassword': 'Смена начального пароля',
  'login.step.totpEnroll': 'Настройка аутентификатора',
  'login.step.totp': 'Подтверждение входа',
  'login.mock.firstSignInShort': 'первый вход',
  'login.mock.passwords':
    'Пароль: demo (у erlan начальный: welcome-erlan). Код аутентификатора для всех: 123456',
};
