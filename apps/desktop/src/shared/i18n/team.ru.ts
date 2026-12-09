// Командный режим (Jafari Terminal Teams, Ф1). Разворачивается в ru.ts одним блоком.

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
  'team.signIn.code': 'Код подтверждения',
  'team.signIn.codeHint':
    'Мы открыли браузер. Убедитесь, что там показан тот же код, и подтвердите вход.',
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
    'С этого устройства подключаться к серверам команды нельзя. Обратитесь к администратору пространства.',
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
};
