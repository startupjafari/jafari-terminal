// Командный режим (Jafari Terminal Teams, Ф1–Ф3). Разворачивается в ru.ts одним блоком.

export const teamRu = {
  // ── names ──
  'team.title': 'Команда',
  'team.mode.personal': 'Без аккаунта',
  'team.mode.team': 'В команде',
  'team.role.owner': 'Владелец',
  'team.role.admin': 'Администратор',
  'team.role.auditor': 'Аудитор',
  'team.role.member': 'Участник',
  'team.device.pending': 'Ждёт подтверждения администратора',
  'team.device.active': 'Подтверждено',
  'team.device.disabled': 'Отключено администратором',

  // ── first start ──
  'team.firstRun.title': 'Как будете работать?',
  'team.firstRun.description': 'Выбор можно изменить в любой момент: Настройки → Аккаунт.',
  'team.firstRun.personal.title': 'Без аккаунта',
  'team.firstRun.personal.hint':
    'Серверы, ключи и настройки хранятся только на этом компьютере. Ничего никуда не отправляется.',
  'team.firstRun.team.title': 'Войти в команду',
  'team.firstRun.team.hint':
    'Серверы компании с её Team Server: доступ по коротким сертификатам. Личные серверы остаются на этом компьютере.',

  // ── sign-in ──
  'team.signIn.action': 'Войти в команду',
  'team.signIn.palette': 'Войти в команду…',
  'team.signIn.title': 'Вход в команду',
  'team.signIn.again': 'Войти снова',
  'team.signIn.address': 'Адрес Team Server',
  'team.signIn.addressHint':
    'Адрес сервера вашей компании, например team.example.com. Его даёт администратор.',
  'team.signIn.continue': 'Продолжить',
  'team.signIn.url.empty': 'Введите адрес Team Server.',
  'team.signIn.url.invalid': 'Адрес не похож на адрес сервера. Пример: https://team.example.com',
  'team.signIn.url.insecure':
    'Нужен адрес https://. Незащищённый http:// разрешён только для этого компьютера (localhost).',
  'team.signIn.space': 'Пространство',
  'team.signIn.code': 'Код для браузера',
  'team.signIn.codeHint':
    'Мы открыли браузер. Войдите там и введите этот код — так вы подтвердите, что вход начат именно в этом приложении. Сама страница код не показывает.',
  'team.signIn.copyCode': 'Скопировать код',
  'team.signIn.codeCopied': 'Код скопирован',
  'team.signIn.clipboardFailed': 'Нет доступа к буферу обмена',
  'team.signIn.browserFailed':
    'Браузер открыть не удалось. Скопируйте ссылку и откройте её в браузере сами.',
  'team.signIn.waiting': 'Ждём подтверждения в браузере…',
  'team.signIn.openBrowser': 'Открыть браузер ещё раз',
  'team.signIn.copyLink': 'Скопировать ссылку',
  'team.signIn.linkCopied': 'Ссылка скопирована',
  'team.signIn.retry': 'Попробовать снова',
  'team.signIn.close': 'Закрыть',
  'team.signIn.failed': 'Войти не удалось',
  'team.signIn.done': 'Вы вошли в пространство «{space}»',
  'team.signIn.pending.title': 'Устройство ждёт подтверждения администратора',
  'team.signIn.pending.hint':
    'Вход выполнен. К серверам команды можно будет подключаться, когда администратор пространства «{space}» подтвердит это устройство. Проверка идёт сама каждые 30 секунд.',
  'team.signIn.pending.check': 'Проверить',
  'team.signIn.pending.still': 'Устройство ещё не подтверждено',
  'team.signIn.disabled.title': 'Устройство отключено администратором',
  'team.signIn.disabled.hint':
    'Подключаться с него к серверам команды нельзя, сохранённый сертификат не используется. Обратитесь к администратору пространства.',
  'team.signIn.unavailable.title': 'Командный режим недоступен на этом компьютере',
  'team.signIn.unavailable.hint':
    'Ключ устройства хранится только в системном хранилище паролей (keychain). Здесь его нет или Jafari Terminal запущен в переносном режиме (Portable Mode). Личный режим работает как обычно.',
  'team.signIn.unavailable.reason': 'Причина: {reason}',

  // ── Settings → Аккаунт ──
  'team.account.pane': 'Аккаунт',
  'team.account.paneDescription':
    'Режим работы: без аккаунта или в команде вашей компании, устройство и сертификат',
  'team.account.mode': 'Режим работы',
  'team.account.mode.personalHint': 'Всё хранится на этом компьютере. Запросов к Team Server нет.',
  'team.account.mode.teamHint':
    'Серверы команды — по сертификатам пространства. Личные серверы и настройки остаются на этом компьютере.',
  'team.account.mode.teamOnlyHint':
    'Серверы команды — по сертификатам пространства. Личные серверы в этом пространстве запрещены.',
  'team.account.account': 'Командный аккаунт',
  'team.account.signedOutHint': 'Войдите в Team Server вашей компании, чтобы получить её серверы.',
  'team.account.sectionMode': 'Режим',
  'team.account.sectionModeHint': 'Один Jafari Terminal — без аккаунта или в команде',
  'team.account.sectionSpace': 'Пространство',
  'team.account.sectionSpaceHint': 'Кто вы в команде и с какого устройства',
  'team.account.sectionAccess': 'Доступ и синхронизация',
  'team.account.sectionAccessHint': 'Сертификат выдаётся на короткое время и обновляется сам',
  'team.account.sectionSignOut': 'Выход',
  'team.account.space': 'Пространство',
  'team.account.member': 'Участник',
  'team.account.role': 'Роль',
  'team.account.device': 'Устройство',
  'team.account.certificate': 'Сертификат',
  'team.account.certificate.valid': 'Действует до {time}. Обновляется автоматически.',
  'team.account.certificate.expired':
    'Истёк {time}. Новый будет получен, когда Team Server станет доступен.',
  'team.account.certificate.none': 'Ещё не выдан.',
  'team.account.renew': 'Обновить сейчас',
  'team.account.renewed': 'Сертификат обновлён',
  'team.account.sync': 'Синхронизация',
  'team.account.sync.at': 'Последняя: {time}.',
  'team.account.sync.never': 'Ещё не выполнялась.',
  'team.account.sync.offline': 'Team Server сейчас недоступен.',
  'team.account.sync.pendingEvents': 'Событий ждёт отправки в журнал пространства: {count}.',
  'team.account.syncNow': 'Синхронизировать',
  'team.account.synced': 'Синхронизация выполнена',
  'team.account.lastError': 'Последняя ошибка',
  'team.account.needsSignIn.title': 'Сессия закончилась',
  'team.account.needsSignIn.hint':
    'Войдите снова, чтобы видеть серверы команды и подключаться к ним. Устройство подтверждать заново не придётся.',
  'team.account.signOut': 'Выйти из команды',
  'team.account.signOutHint':
    'Доступ к серверам команды с этого компьютера прекратится. Личные серверы и настройки останутся.',
  'team.account.signOut.title': 'Выйти из команды «{space}»?',
  'team.account.signOut.erased': 'Будет удалено с этого компьютера:',
  'team.account.signOut.erased.access': 'доступ к пространству (сессия и сертификат)',
  'team.account.signOut.erased.key': 'ключ устройства',
  'team.account.signOut.erased.cache': 'сохранённый список серверов команды',
  'team.account.signOut.sessions': 'Открытые командные сессии будут закрыты: {count}.',
  'team.account.signOut.kept': 'Останется:',
  'team.account.signOut.kept.personal': 'личные серверы, группы и туннели',
  'team.account.signOut.kept.settings': 'настройки приложения',
  'team.account.signedOut': 'Вы вышли из команды',

  // ── «Команда» ──
  'team.servers.title': 'Серверы команды',
  'team.servers.readOnly': 'Список ведёт администратор пространства — здесь его изменить нельзя.',
  'team.servers.search': 'Поиск по серверам команды',
  'team.servers.searchPlaceholder': 'Имя, адрес или группа',
  'team.servers.refresh': 'Обновить',
  'team.servers.refreshed': 'Список серверов команды обновлён',
  'team.servers.loading': 'Загружаем серверы команды…',
  'team.servers.empty.title': 'Доступных серверов нет',
  'team.servers.empty.hint':
    'Администратор пространства ещё не дал вам доступ ни к одному серверу.',
  'team.servers.error.title': 'Не удалось получить серверы команды',
  'team.servers.offline': 'Team Server недоступен — показан сохранённый список от {time}.',
  'team.servers.offlineNoTime': 'Team Server недоступен — показан сохранённый список.',
  'team.servers.noGroup': 'Без группы',
  'team.servers.count': 'Серверов: {count}',
  'team.servers.connect': 'Подключить',
  'team.servers.connectAs': 'Подключить как…',
  'team.servers.copyHost': 'Копировать адрес',
  'team.servers.hostCopied': 'Адрес скопирован',
  'team.servers.actions': 'Действия',
  'team.servers.details': 'Сведения',
  'team.servers.noUsers': 'На этом сервере вам не разрешён ни один пользователь ОС.',
  'team.servers.users': 'Пользователи ОС',
  'team.servers.row': '{name}, {host}',
  'team.pickUser.title': 'Подключиться к «{server}»',
  'team.pickUser.label': 'Пользователь ОС',
  'team.pickUser.hint': 'Выбор запоминается для этого сервера на этом компьютере.',
  'team.pickUser.connect': 'Подключиться',
  'team.details.title': 'Сервер команды «{server}»',
  'team.details.address': 'Адрес',
  'team.details.environment': 'Окружение',
  'team.details.group': 'Группа',
  'team.details.notes': 'Заметки',
  'team.details.tunnels':
    'Сохранённые туннели для серверов команды пока недоступны: они привязаны к личным серверам.',
  'team.details.source': 'Сервер из каталога пространства «{space}». Изменить его здесь нельзя.',

  // ── indicator ──
  'team.indicator.label': 'Команда «{space}»: {status}',
  'team.health.ok': 'подключено',
  'team.health.syncing': 'проверяется',
  'team.health.expiring': 'сертификат скоро истечёт',
  'team.health.certExpired': 'сертификат истёк',
  'team.health.needsSignIn': 'нужен вход',
  'team.health.offline': 'офлайн',
  'team.health.pending': 'устройство ждёт подтверждения',
  'team.health.disabled': 'устройство отключено',

  // ── personal servers forbidden ──
  'team.personal.forbidden':
    'В пространстве «{space}» личные серверы запрещены. Они не удалены и снова станут доступны после выхода из команды.',
  'team.personal.forbiddenShort': 'Личные серверы запрещены пространством команды',

  // ── sessions ──
  'team.session.title': '{server} · {user}',
  'team.session.unknownServer': 'Сервер команды',
  'team.host.untrusted':
    'Сервер не подтверждён удостоверяющим центром команды. Подключение заблокировано.',
  'team.host.untrustedHint':
    'Доверить этот сервер вручную нельзя. Сообщите администратору пространства.',
  'team.host.reason': 'Причина: {reason}',
  'team.host.reason.noCertificate': 'сервер предъявил ключ без сертификата',
  'team.host.reason.notHostCertificate': 'предъявленный сертификат не является сертификатом хоста',
  'team.host.reason.unknownAuthority':
    'сертификат подписан не удостоверяющим центром этого пространства',
  'team.host.reason.expired': 'сертификат сервера истёк или ещё не действует',
  'team.host.reason.wrongHost': 'сертификат выдан другому серверу',
  'team.host.reason.badSignature': 'подпись сертификата неверна',
  'team.host.reason.unknown': 'сервер не прошёл проверку',

  // ── errors (by code) ──
  'team.error.keychain_unavailable':
    'Командный режим недоступен: на этом компьютере нет системного хранилища паролей (или включён переносной режим).',
  'team.error.invalid_url': 'Адрес Team Server не распознан.',
  'team.error.insecure_url':
    'Нужен адрес https://. Незащищённый http:// разрешён только для этого компьютера.',
  'team.error.api_version':
    'Team Server работает на другой версии протокола. Обновите Jafari Terminal или попросите администратора обновить сервер.',
  'team.error.unreachable': 'Team Server недоступен. Проверьте адрес и подключение к сети.',
  'team.error.tls': 'Не удалось установить защищённое соединение с Team Server (ошибка TLS).',
  'team.error.server_error': 'Team Server ответил ошибкой. Повторите позже.',
  'team.error.rate_limited': 'Слишком много запросов к Team Server. Повторите немного позже.',
  'team.error.protocol':
    'Team Server ответил не так, как ожидалось. Возможно, версии не совпадают.',
  'team.error.already_signed_in':
    'Вы уже в команде. Чтобы войти в другое пространство, сначала выйдите из текущего.',
  'team.error.login_not_started': 'Вход не начат. Начните заново.',
  'team.error.login_denied': 'Вход отклонён в браузере.',
  'team.error.login_expired': 'Вход не был подтверждён вовремя. Начните заново.',
  'team.error.login_cancelled': 'Вход отменён.',
  'team.error.browser_unavailable': 'Браузер открыть не удалось.',
  'team.error.not_signed_in': 'Вы не в команде. Войдите: Настройки → Аккаунт.',
  'team.error.signed_out': 'Сессия в команде закончилась. Войдите снова.',
  'team.error.device_pending': 'Устройство ждёт подтверждения администратора.',
  'team.error.device_disabled': 'Устройство отключено администратором пространства.',
  'team.error.device_key_missing':
    'Ключ устройства пропал из системного хранилища. Выйдите из команды и войдите снова.',
  'team.error.no_access': 'У вас нет доступа ни к одному серверу команды.',
  'team.error.proof_rejected':
    'Team Server не принял подпись устройства. Повторите; если не поможет — выйдите из команды и войдите снова.',
  'team.error.forbidden': 'Team Server запретил это действие.',
  'team.error.certificate_expired':
    'Сертификат истёк, а Team Server недоступен — получить новый сейчас нельзя. Подключение заработает, когда сервер команды снова будет на связи.',
  'team.error.certificate_unavailable':
    'Сертификата ещё нет, а Team Server недоступен — подключиться сейчас нельзя.',
  'team.error.server_not_found':
    'Сервера нет в каталоге команды: доступ снят или список устарел. Обновите список.',
  'team.error.os_user_not_allowed': 'Этот пользователь ОС вам на сервере не разрешён.',
  'team.error.no_host_ca':
    'Пространство не опубликовало удостоверяющий центр хостов — серверы нечем проверить. Сообщите администратору.',
  'team.error.not_found': 'Team Server не нашёл запрошенное.',
  'team.error.invalid': 'Team Server отклонил запрос как некорректный.',
  'team.error.conflict': 'Team Server сообщил о конфликте. Обновите данные и повторите.',
  'team.error.credential_invalid':
    'Сертификат или ключ устройства непригодны. Обновите сертификат (Настройки → Аккаунт); если не поможет — выйдите из команды и войдите снова.',
  'team.error.auth_failed':
    'Сервер не принял сертификат команды: доступ для этого пользователя ОС не настроен или отозван. Сообщите администратору.',

  // ── Ф2: header of «Команда» ──
  'team.tabs': 'Разделы команды',
  'team.tab.servers': 'Серверы',
  'team.tab.access': 'Доступ по запросу',
  'team.tab.approvals': 'Ожидают решения',
  'team.grants.badge': 'Разрешений: {count} · до {time}',
  'team.grants.hint':
    'Действующие разрешения по запросу: {count}. Ближайшее заканчивается {time}; тогда сертификат обновится сам, без доступа по разрешению.',

  // ── Ф2: «Управление командой» ──
  'team.admin.open': 'Управление командой',
  'team.admin.hint':
    'Веб-админка пространства откроется в браузере сразу с входом. Экранов администратора в приложении нет.',
  'team.admin.opened': 'Админка открыта в браузере',
  'team.admin.signIn.handoff_disabled':
    'Владелец пространства выключил вход в админку из приложения — в браузере открыта страница входа. Войдите там.',
  'team.admin.signIn.forbidden':
    'У вашей роли нет доступа к админке — в браузере открыта её страница входа.',
  'team.admin.signIn.signed_out':
    'Сессия в команде закончилась — в браузере открыта страница входа админки.',
  'team.admin.signIn.handoff_unsupported':
    'Team Server не умеет открывать админку с входом из приложения — войдите в браузере.',
  'team.admin.signIn.other': 'В браузере открыта страница входа админки. Войдите там.',
  'team.admin.browserFailed':
    'Браузер открыть не удалось. Откройте адрес Team Server в браузере сами: {url}',
  'team.account.admin': 'Управление командой',
  'team.account.adminHint':
    'Участники, устройства, политики и журнал — в веб-админке. Она откроется в браузере сразу с входом: пропуск одноразовый и действует 30 секунд.',

  // ── Ф2: access on request ──
  'team.access.request.title': 'Запросить доступ',
  'team.access.request.description': 'На время, после одобрения',
  'team.access.target': 'Что нужно',
  'team.access.targetPlaceholder': 'Окружение или группа серверов',
  'team.access.target.env': 'Окружение «{name}»',
  'team.access.target.group': 'Группа «{name}»',
  'team.access.targetHint': 'Политики пространства, по которым вы можете попросить доступ.',
  'team.access.duration': 'На сколько',
  'team.access.durationHint': 'Не больше {max} — так задано политикой.',
  'team.access.reason': 'Зачем',
  'team.access.reasonPlaceholder': 'Номер задачи или инцидента и что нужно сделать',
  'team.access.reasonCount': '{count} из {max}',
  'team.access.submit': 'Отправить запрос',
  'team.access.sent': 'Запрос отправлен — ждём решения',
  'team.access.honest':
    'После одобрения ничего делать не нужно: сертификат обновится сам примерно за 30 секунд, и серверы появятся в списке. Одобряющий может прекратить доступ раньше срока — тогда сертификаты с ним больше не выдаются, а приложение примерно за 30 секунд заменит свой на сертификат без него.',
  'team.access.error.target': 'Выберите окружение или группу.',
  'team.access.error.durationMin': 'Не меньше 5 минут.',
  'team.access.error.durationMax': 'Не больше {max}.',
  'team.access.error.reasonEmpty': 'Напишите, зачем нужен доступ.',
  'team.access.error.reasonLong': 'Не больше {max} символов.',
  'team.access.error.noPolicy':
    'Ни одна политика больше не позволяет запросить это. Список обновлён — выберите снова.',
  'team.access.error.rejected':
    'Team Server отклонил запрос: срок должен быть от 5 минут до предела политики.',
  'team.access.offer.empty.title': 'Запросить нечего',
  'team.access.offer.empty.hint':
    'Нет политик, по которым можно попросить доступ. Если он нужен, обратитесь к администратору пространства.',
  'team.access.offer.error': 'Не удалось узнать, что можно запросить',
  'team.access.unsupported.title': 'Доступ по запросу недоступен',
  'team.access.unsupported.hint': 'Team Server вашей компании этого пока не умеет.',
  'team.access.mine.title': 'Мои запросы',
  'team.access.mine.empty.title': 'Запросов нет',
  'team.access.mine.empty.hint': 'Здесь появятся ваши запросы доступа и решения по ним.',
  'team.access.mine.error': 'Не удалось получить ваши запросы',
  'team.access.count': 'Запросов: {count}',
  'team.access.cancel': 'Отозвать',
  'team.access.cancelled': 'Запрос отозван',
  'team.access.status.pending': 'Ждёт решения',
  'team.access.status.active': 'Действует',
  'team.access.status.ended': 'Закончился',
  'team.access.status.denied': 'Отклонён',
  'team.access.status.cancelled': 'Отозван',
  'team.access.status.expired': 'Истёк без решения',
  'team.access.status.revoked': 'Прекращён досрочно',
  'team.access.left': 'ещё {time}',
  'team.access.leftLessMinute': 'меньше минуты',
  'team.access.until': 'до {time}',
  'team.access.endedAt': 'закончился {time}',
  'team.access.pendingUntil': 'без решения истечёт {time}',
  'team.access.reasonLine': 'Причина: {reason}',
  'team.access.commentLine': 'Комментарий {who}: {comment}',
  'team.access.revokedLine': 'Доступ прекращён раньше срока ({who}).',
  'team.access.row': '{target}, {duration}: {status}',
  'team.dur.min': '{n} мин',
  'team.dur.h': '{n} ч',
  'team.dur.hmin': '{h} ч {m} мин',
  'team.dur.d': '{n} дн',
  'team.dur.dh': '{d} дн {h} ч',

  // ── Ф2: approvals ──
  'team.inbox.title': 'Ожидают моего решения',
  'team.inbox.description': 'Запросы доступа, которые можете решить вы',
  'team.inbox.empty.title': 'Решать нечего',
  'team.inbox.empty.hint':
    'Когда кто-то попросит доступ по политике, где вы одобряющий, запрос появится здесь.',
  'team.inbox.error': 'Не удалось получить запросы на решение',
  'team.inbox.count': 'Ждут решения: {count}',
  'team.inbox.approve': 'Одобрить',
  'team.inbox.deny': 'Отклонить',
  'team.inbox.row': '{who}: {target} на {duration}',
  'team.inbox.asked': 'Запрошено {time}',
  'team.inbox.yours': 'Это ваш запрос — его решает другой одобряющий.',
  'team.inbox.dialog.approve': 'Одобрить запрос {who}?',
  'team.inbox.dialog.deny': 'Отклонить запрос {who}?',
  'team.inbox.dialog.who': 'Кто',
  'team.inbox.dialog.policy': 'Политика',
  'team.inbox.dialog.approveNote':
    'Доступ начнётся сразу и закончится через {duration}. Прекратить его раньше срока можно в списке «Действующие разрешения» или в веб-админке («Управление командой»).',
  'team.inbox.comment': 'Комментарий',
  'team.inbox.commentHint.approve': 'Необязательно. Автор запроса его увидит.',
  'team.inbox.commentHint.deny': 'Объясните автору, почему, — он увидит комментарий.',
  'team.inbox.commentLong': 'Не больше {max} символов.',
  'team.inbox.approved': 'Запрос одобрен: доступ у {who} появится примерно через 30 секунд',
  'team.inbox.denied': 'Запрос отклонён',
  'team.inbox.forbidden':
    'Team Server не дал решить этот запрос: свой запрос решить нельзя, а чужой решают только администраторы и одобряющие его политики.',
  'team.inbox.conflict': 'Запрос уже решён другим одобряющим или отозван автором. Список обновлён.',

  // ── Ф2: device binding ──
  'team.account.mismatch.hint':
    'Сессия была привязана к другому ключу этого устройства — например, ключ пропал из системного хранилища паролей и создан заново. Войдите снова на этом устройстве.',
  'team.account.disabled.title': 'Это устройство отключено администратором',
  'team.account.disabled.hint':
    'Подключаться с него к серверам команды нельзя, сохранённый сертификат не используется. Если администратор включит устройство снова, доступ вернётся после синхронизации.',
  'team.account.certificate.disabled': 'Не выдаётся: устройство отключено администратором.',
  'team.indicator.awaiting': 'ждут вашего решения: {count}',
  'team.indicator.grants': 'разрешений по запросу: {count}, ближайшее до {time}',
  'team.error.device_mismatch':
    'Сессия привязана к другому ключу этого устройства. Войдите снова на этом устройстве.',
  'team.error.access_unsupported': 'Team Server не поддерживает доступ по запросу.',
  'team.error.handoff_disabled': 'Вход в админку из приложения выключен владельцем пространства.',
  'team.error.handoff_unsupported': 'Team Server не поддерживает вход в админку из приложения.',

  // ── Ф3: servers behind the gateway ──
  'team.gateway.access.gateway': 'Через шлюз',
  'team.gateway.access.both': 'Напрямую или через шлюз',
  'team.gateway.recorded': 'Сессии записываются',
  'team.gateway.recorded.only': 'Сессии на этом сервере идут через шлюз команды и записываются.',
  'team.gateway.recorded.both':
    'Сессии через шлюз записываются. Обычное подключение идёт напрямую, без записи.',
  'team.gateway.connect': 'Через шлюз',
  'team.gateway.connectRecorded': 'Через шлюз (с записью)',
  'team.gateway.connectHint':
    'Подключиться через шлюз команды. «Подключить» ведёт к этому серверу напрямую.',
  'team.gateway.onlyHint': 'К этому серверу подключение идёт только через шлюз команды.',
  'team.gateway.details': 'Подключение',
  'team.gateway.details.direct': 'Напрямую.',
  'team.gateway.details.gateway': 'Только через шлюз команды.',
  'team.gateway.details.both':
    'Напрямую или через шлюз команды: «Подключить» идёт напрямую, «Через шлюз» — через шлюз.',
  'team.gateway.session.via': 'через шлюз «{gateway}»',
  'team.gateway.session.viaUnnamed': 'через шлюз команды',
  'team.gateway.session.recorded': 'Сессия записывается',
  'team.gateway.session.recordedShort': 'сессия записывается',
  'team.gateway.session.recordedWhat': 'шлюз сохраняет всё, что выводит терминал',
  'team.gateway.session.recordedHint':
    'Шлюз команды записывает вывод этой сессии — всё, что появляется в терминале, включая показанные на экране секреты. Запись хранит пространство; её могут смотреть владелец, администраторы и аудиторы. Записывается ли ещё и ввод с клавиатуры, решает владелец пространства — приложению это не сообщается.',
  'team.gateway.session.noFiles': 'передача файлов выключена',
  'team.gateway.noFiles.title': 'Файлы через шлюз недоступны',
  'team.error.gateway_only':
    'К этому серверу можно подключиться только через шлюз команды — напрямую нельзя.',
  'team.error.gateway_unavailable':
    'Через шлюз сейчас не пройти: у сервера нет шлюза, маршрут ещё не получен или ни один шлюз не на связи. Обновите список серверов; если не поможет — сообщите администратору.',
  'team.error.sftp_not_allowed':
    'Передача файлов через шлюз для этого сервера не разрешена администратором пространства. Терминал работает как обычно.',
  'team.error.gateway_ticket_unavailable':
    'Для подключения через шлюз нужен одноразовый билет от Team Server, а получить его не удалось: Team Server недоступен или отказал. Проверьте связь и подключитесь снова; если не поможет — сообщите администратору.',
  'team.error.gateway_ticket_refused':
    'Шлюз пустил сертификат, но Team Server не принял билет подключения (истёк, уже использован или выдан на другое подключение). Подключитесь снова — приложение возьмёт новый билет; если повторится — сообщите администратору.',
  'team.error.end_grant_unsupported':
    'Team Server вашей компании пока не умеет завершать разрешения из приложения. Это можно сделать в веб-админке («Управление командой»).',

  // ── Ф3: grants in force (approvers) ──
  'team.granted.title': 'Действующие разрешения',
  'team.granted.description': 'Чужие разрешения, которые вы можете завершить досрочно',
  'team.granted.empty.title': 'Действующих разрешений нет',
  'team.granted.empty.hint':
    'Когда запрос доступа одобрен, разрешение появляется здесь и остаётся, пока действует.',
  'team.granted.error': 'Не удалось получить действующие разрешения',
  'team.granted.count': 'Действует: {count}',
  'team.granted.row': '{who}: {target}, до {time}',
  'team.granted.end': 'Завершить досрочно',
  'team.granted.by': 'Одобрил(а) {who}',
  'team.granted.ended': 'Разрешение {who} завершено досрочно',
  'team.granted.forbidden':
    'Team Server не дал завершить это разрешение: своё завершить нельзя, а чужое завершают только администраторы и одобряющие его политики.',
  'team.granted.conflict': 'Разрешение уже не действует. Список обновлён.',
  'team.granted.unsupported.title': 'Завершить разрешение отсюда нельзя',
  'team.granted.unsupported.hint':
    'Team Server вашей компании этого пока не умеет. Прекратить доступ раньше срока можно в веб-админке («Управление командой»).',
  'team.granted.dialog.title': 'Завершить разрешение {who} досрочно?',
  'team.granted.dialog.until': 'Действует до',
  'team.granted.dialog.note':
    'Новые сертификаты с этим доступом перестанут выдаваться сразу, а приложение участника примерно за 30 секунд заменит свой сертификат. Уже выданный сертификат при этом не отзывается: если доступ нужно оборвать мгновенно, отзовите сертификат или устройство в веб-админке.',
  'team.granted.commentHint': 'Необязательно. Участник его увидит.',

  // ── Ф3: «Подготовить сервер» ──
  'team.prepare.action': 'Подготовить сервер',
  'team.prepare.menu': 'Подготовить сервер для команды…',
  'team.prepare.hint':
    'Сервер без агента начнёт принимать сертификаты команды. Для владельца и администратора.',
  'team.prepare.title': 'Подготовить сервер',
  'team.prepare.stage': 'Шаг {n} из {total}: {name}',
  'team.prepare.stage.pick': 'сервер и сессия',
  'team.prepare.stage.plan': 'план',
  'team.prepare.stage.confirm': 'права и подтверждение',
  'team.prepare.stage.run': 'выполнение',
  'team.prepare.intro':
    'Сервер без агента, на который вы уже входите по SSH своим личным профилем, начнёт принимать сертификаты команды. Приложение запишет на него настройки доверия, перезагрузит sshd и проверит результат пробным входом с командным сертификатом. Если проверка не пройдёт, прежние файлы вернутся сами.',
  'team.prepare.needs': 'Что нужно',
  'team.prepare.needs.openssh': 'OpenSSH 8.2 или новее на сервере.',
  'team.prepare.needs.root': 'Права root: вход под root или sudo.',
  'team.prepare.needs.noAgent':
    'На сервере нет агента команды: сервер с агентом тот настраивает сам.',
  'team.prepare.needs.session':
    'Открытая вкладка с этим сервером по личному профилю. Через сессию командного сервера подготовка не идёт.',
  'team.prepare.server': 'Сервер команды',
  'team.prepare.serverPlaceholder': 'Выберите сервер из каталога',
  'team.prepare.serverHint':
    'Запись сервера в каталоге пространства: на её адрес выпускается сертификат хоста.',
  'team.prepare.noServers':
    'В вашем каталоге нет серверов. Сначала добавьте сервер в веб-админке и дайте себе к нему доступ.',
  'team.prepare.session': 'Личная сессия',
  'team.prepare.sessionPlaceholder': 'Выберите открытую SSH-сессию',
  'team.prepare.sessionHint':
    'Через неё выполняются команды подготовки. Это должен быть тот же сервер.',
  'team.prepare.noSessions':
    'Нет подключённых SSH-сессий личных профилей. Подключитесь к серверу своим личным профилем и откройте это окно снова.',
  'team.prepare.showPlan': 'Показать план',
  'team.prepare.next': 'Далее',
  'team.prepare.back': 'Назад',
  'team.prepare.replan': 'Обновить план',
  'team.prepare.unknown': 'не удалось определить',
  'team.prepare.plan.server': 'Сервер',
  'team.prepare.plan.address': 'Адрес в каталоге',
  'team.prepare.plan.access': 'Подключение',
  'team.prepare.plan.openssh': 'OpenSSH',
  'team.prepare.plan.hostKey': 'Ключ хоста (ed25519)',
  'team.prepare.plan.verify': 'Пробный вход',
  'team.prepare.plan.verifyAs': 'с командным сертификатом под пользователем {user}',
  'team.prepare.plan.verifyNone': 'невозможен: нет пользователя ОС для проверки',
  'team.prepare.plan.rollback': 'Откат',
  'team.prepare.plan.rollbackIn':
    'сам, через {secs} с, если пробный вход не прошёл или связь пропала',
  'team.prepare.blockers': 'Подготовить нельзя',
  'team.prepare.warnings': 'Обратите внимание',
  'team.prepare.issue.no_sshd': 'На сервере не найден sshd.',
  'team.prepare.issue.openssh_unknown': 'Не удалось определить версию OpenSSH.',
  'team.prepare.issue.openssh_too_old':
    'OpenSSH на сервере старше 8.2 — нужна версия 8.2 или новее.',
  'team.prepare.issue.no_include':
    'В sshd_config нет строки «Include /etc/ssh/sshd_config.d/*.conf». Приложение sshd_config не правит — добавьте строку сами и обновите план.',
  'team.prepare.issue.no_dropin_dir': 'На сервере нет каталога /etc/ssh/sshd_config.d.',
  'team.prepare.issue.no_host_key': 'У сервера нет ключа хоста ed25519.',
  'team.prepare.issue.agent_present':
    'На сервере работает агент команды — он настраивает сервер сам, подготовка не нужна.',
  'team.prepare.issue.missing_tool': 'На сервере не хватает нужной программы.',
  'team.prepare.issue.no_principals':
    'Ни одна политика пространства не даёт доступа к этому серверу — впускать некого. Сначала настройте политику.',
  'team.prepare.issue.no_access':
    'У вас самих нет доступа к этому серверу в каталоге — пробный вход невозможен. Дайте себе доступ политикой.',
  'team.prepare.issue.already_prepared':
    'Файлы команды на сервере уже есть: подготовка обновит их все. Прежние хранятся до успешного пробного входа.',
  'team.prepare.issue.address_differs':
    'Сессия подключена к другому адресу, чем записан в каталоге. Сертификат хоста и пробный вход — на адрес каталога: убедитесь, что это тот же сервер.',
  'team.prepare.issue.gateway_only':
    'Сервер доступен только через шлюз: пробный вход пойдёт через шлюз.',
  'team.prepare.files': 'Файлы, которые будут записаны',
  'team.prepare.filesNone': 'Файлов нет.',
  'team.prepare.fileMode': 'права {mode}',
  'team.prepare.commands': 'Шаги по порядку',
  'team.prepare.sudo.title': 'Права root',
  'team.prepare.sudo.hint':
    'Шаги выполняются под root. Если вы вошли не под root, выберите sudo. Пароль sudo передаётся серверу только на ввод команды, не сохраняется и не пишется в журнал.',
  'team.prepare.sudo.missing': 'Введите пароль sudo и нажмите Enter.',
  'team.prepare.confirm.what':
    'На сервере «{server}» будут записаны файлы ({count}) и перезагружен sshd. Ваша текущая SSH-сессия при этом не обрывается; пароли и authorized_keys не меняются.',
  'team.prepare.confirm.safety':
    'Перед изменением текущие файлы сохраняются. Если пробный вход с командным сертификатом не пройдёт или связь пропадёт, сервер сам вернёт их через {secs} с.',
  'team.prepare.confirm.check':
    'Я посмотрел(а) план и хочу изменить настройки SSH на сервере «{server}»',
  'team.prepare.sessionLost':
    'Личная сессия больше не подключена. Переподключитесь и начните заново.',
  'team.prepare.apply': 'Применить',
  'team.prepare.steps': 'Ход подготовки',
  'team.prepare.step.check': 'Проверка сервера',
  'team.prepare.step.certificate': 'Сертификат хоста от Team Server',
  'team.prepare.step.apply': 'Запись файлов и перезагрузка sshd',
  'team.prepare.step.verify': 'Пробный вход с командным сертификатом',
  'team.prepare.step.confirm': 'Подтверждение изменений',
  'team.prepare.step.rollback': 'Возврат прежних файлов',
  'team.prepare.stepState.pending': 'ждёт',
  'team.prepare.stepState.running': 'идёт…',
  'team.prepare.stepState.done': 'готово',
  'team.prepare.stepState.failed': 'не удалось',
  'team.prepare.stepState.byServer': 'сервер сделает сам',
  'team.prepare.run.wait': 'Применяется…',
  'team.prepare.run.note':
    'Остановить подготовку отсюда нельзя. Если что-то пойдёт не так, прежние файлы вернутся: сразу или, если связь пропадёт, сами через {secs} с.',
  'team.prepare.leave.text':
    'Подготовка ещё идёт, и остановить её нельзя. Если скрыть окно, она продолжится, а итог придёт уведомлением. Если пробный вход не пройдёт или связь с сервером пропадёт, сервер сам вернёт прежние файлы не позже чем через {secs} с.',
  'team.prepare.leave.hide': 'Скрыть окно',
  'team.prepare.leave.stay': 'Остаться',
  'team.prepare.done.title': 'Сервер «{server}» принимает сертификаты команды',
  'team.prepare.done.verified':
    'Проверено пробным входом с командным сертификатом под пользователем {user}; сервер подтвердил себя сертификатом хоста пространства.',
  'team.prepare.done.verifiedGateway':
    'Проверено пробным входом с командным сертификатом под пользователем {user} через шлюз «{gateway}».',
  'team.prepare.done.hostCert':
    'Сертификат хоста № {serial} действует до {time} — повторите подготовку до этого срока. Версия списка отзыва: {krl}.',
  'team.prepare.fail.apply':
    'Сервер не принял новые настройки: sshd отклонил конфигурацию, файлы не записались или настройки перекрыты в sshd_config.',
  'team.prepare.fail.verify': 'Пробный вход с командным сертификатом не удался.',
  'team.prepare.fail.confirm': 'Не удалось подтвердить изменения на сервере.',
  'team.prepare.fail.output': 'Ответ сервера:',
  'team.prepare.state.rolledBack':
    'Изменение отменено: прежние файлы уже на месте, сервер работает как до подготовки.',
  'team.prepare.state.rollbackPending':
    'Связь с сервером пропала. Сервер сам вернёт прежние файлы не позже чем через {secs} с; до этого не запускайте подготовку снова.',
  'team.prepare.state.unchanged': 'На сервере ничего не изменено.',
  'team.prepare.state.unknown':
    'Подготовка не подтверждена. Если файлы успели записаться, сервер сам вернёт прежние не позже чем через {secs} с. Перед повтором обновите план.',
  'team.prepare.toast.done': 'Сервер «{server}» подготовлен: принимает сертификаты команды',
  'team.prepare.toast.failed': 'Подготовить сервер «{server}» не удалось.',
  'team.prepare.finish': 'Готово',
  'team.prepare.close': 'Закрыть',
  'team.prepare.toSudo': 'К выбору прав',
  'team.prepare.toPlan': 'К плану',
  'team.error.prepare_not_confirmed': 'Подготовка не подтверждена — отметьте подтверждение.',
  'team.error.prepare_needs_personal_session':
    'Подготовка запущена из сессии командного сервера. Нужна сессия личного профиля: сессия, которая сама зависит от этих файлов, не должна их заменять.',
  'team.error.prepare_agent_present':
    'У этого сервера есть агент команды — он готовит сервер сам, ручная подготовка не нужна.',
  'team.error.prepare_unsupported':
    'Этого сервера нет в пространстве, или Team Server вашей компании ещё не умеет готовить серверы.',
  'team.error.prepare_probe_failed':
    'Сервер не ответил на проверки: похоже, на нём не обычная POSIX-оболочка.',
  'team.error.prepare_blocked': 'Подготовить сервер нельзя: в плане есть препятствия.',
  'team.error.prepare_bad_material':
    'Team Server прислал данные, которые приложение не станет писать на сервер (имя пользователя, метка, ключ или список отзыва не прошли проверку). Сообщите администратору Team Server.',
  'team.error.prepare_needs_root': 'Нужны права root: выберите sudo.',
  'team.error.prepare_busy':
    'На сервере ещё ждёт пробного входа другая подготовка. Повторите через несколько минут.',
  'team.error.prepare_no_snapshot': 'Не удалось сохранить текущие файлы сервера.',
  'team.error.prepare_failed': 'Сервер не принял файлы.',
  'team.error.prepare_rolled_back': 'Подготовка не прошла, изменение отменено.',
  'team.error.prepare_verify_failed':
    'Пробный вход не уложился в 30 секунд, или команда после входа не выполнилась.',
};
