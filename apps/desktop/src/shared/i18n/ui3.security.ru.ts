// UI-рефакторинг v3, агент Security. Разворачивается в ru.ts одним блоком.

export const ui3SecurityRu = {
  // ── Пользователи и группы (§31) ──
  'ui3.security.users.needRoot':
    'Изменение учётных записей и групп требует прав root: войдите под root или включите sudo в панели раздела.',
  'ui3.security.users.col.kind': 'Тип',
  'ui3.security.users.kind.system': 'системный',
  'ui3.security.users.kind.regular': 'обычный',
  'ui3.security.users.kind.systemMany': 'Системные',
  'ui3.security.users.kind.regularMany': 'Обычные',
  'ui3.security.users.kind.all': 'Все',
  'ui3.security.users.kindFilter': 'Какие учётные записи показать',
  'ui3.security.users.kindHint': 'Системные — UID ниже {min} (UID_MIN из /etc/login.defs)',
  'ui3.security.users.pickTitle': 'Выберите пользователя',
  'ui3.security.users.pickHint': 'Здесь появятся его данные, группы и ключи SSH.',
  'ui3.security.users.adminTitle': 'Административные группы',
  'ui3.security.users.inGroup': 'Входит в группу {group}',
  'ui3.security.users.uidZero': 'UID 0 — это учётная запись суперпользователя',
  'ui3.security.users.adminNote':
    'Это факт членства, а не вывод о правах: что на деле разрешено, задают /etc/sudoers и /etc/sudoers.d.',
  'ui3.security.users.deleteNote':
    'Учётная запись {name} будет удалена на сервере. Файлы пользователя вне домашнего каталога останутся.',
  'ui3.security.users.removeHomeWarn':
    'Домашний каталог и почтовый ящик будут удалены без возможности восстановления.',
  'ui3.security.groups.admin': 'Административная группа',
  'ui3.security.groups.kind.regular': 'Обычные',
  'ui3.security.groups.kind.system': 'Системные',
  'ui3.security.groups.pickTitle': 'Выберите группу',
  'ui3.security.groups.pickHint': 'Здесь появятся её участники.',
  'ui3.security.groups.adminNote':
    'Участникам группы {group} sudo обычно разрешён, но фактические права задаёт /etc/sudoers.',
  'ui3.security.sessions.active': 'в системе',
  'ui3.security.sessions.ended': 'завершён',
  'ui3.security.perms.recursiveWarn':
    'Рекурсивно: изменение затронет {path} и всё содержимое каталога. Отменить его нельзя.',
  'ui3.security.perms.setidWarn':
    'setuid/setgid: программа будет выполняться с правами владельца или группы файла.',
  'ui3.security.perms.worldWritableWarn':
    'Запись для «Остальных»: изменять файл сможет любой пользователь сервера.',
  // ── Планировщик (§32) ──
  'ui3.security.sched.col.when': 'Когда',
  'ui3.security.sched.col.raw': 'Выражение',
  'ui3.security.sched.col.result': 'Результат',
  'ui3.security.sched.result.success': 'успешно',
  'ui3.security.sched.result.never': 'Ещё не запускался',
  'ui3.security.sched.last.cron': 'cron не записывает время и результат запусков',
  'ui3.security.sched.next.disabled': 'Задача отключена — запусков не будет',
  'ui3.security.sched.next.atBoot': 'Запускается при загрузке сервера (@reboot)',
  'ui3.security.sched.next.atBootShort': 'при загрузке',
  'ui3.security.sched.next.noCron': 'Демон cron не найден — время запуска не определить',
  'ui3.security.sched.next.inactive': 'Таймер не активен — systemd не планирует запуск',
  'ui3.security.sched.next.unknown': 'Следующий запуск не удаётся определить достоверно',
  'ui3.security.timer.minutely': 'каждую минуту',
  'ui3.security.timer.hourly': 'каждый час',
  'ui3.security.timer.daily': 'каждый день в 00:00',
  'ui3.security.timer.weekly': 'каждый понедельник в 00:00',
  'ui3.security.timer.monthly': '1-го числа каждого месяца в 00:00',
  'ui3.security.timer.quarterly': 'раз в квартал',
  'ui3.security.timer.semiannually': 'раз в полгода',
  'ui3.security.timer.yearly': '1 января в 00:00',
  'ui3.security.timer.onBoot': 'через {d} после загрузки',
  'ui3.security.timer.onStartup': 'через {d} после запуска systemd',
  'ui3.security.timer.onActive': 'через {d} после включения таймера',
  'ui3.security.timer.onUnitActive': 'каждые {d} после последнего запуска',
  'ui3.security.timer.onUnitInactive': 'через {d} после завершения прошлого запуска',
  // ── Межсетевой экран (§30) ──
  'ui3.security.fw.on': 'включён',
  'ui3.security.fw.rulesBar': 'Правила',
  'ui3.security.fw.filter': 'Фильтр правил',
  'ui3.security.fw.effectFilter': 'Какие правила показать',
  'ui3.security.fw.effect.all': 'Все',
  'ui3.security.fw.effect.allow': 'Разрешающие',
  'ui3.security.fw.effect.block': 'Запрещающие',
  'ui3.security.fw.col.description': 'Что делает',
  'ui3.security.fw.details': 'Правило',
  'ui3.security.fw.pickTitle': 'Выберите правило',
  'ui3.security.fw.pickHint': 'Здесь появится его описание, поля и исходный текст.',
  'ui3.security.fw.family': 'Семейство',
  'ui3.security.fw.familyBoth': 'IPv4 и IPv6',
  'ui3.security.fw.actionDetail': 'Подробности действия',
  'ui3.security.fw.notEditable':
    'Редактор не умеет выразить это правило — его можно только удалить или изменить в терминале.',
  'ui3.security.fw.verb.allow': 'Разрешить',
  'ui3.security.fw.verb.deny': 'Отбросить',
  'ui3.security.fw.verb.reject': 'Отклонить с ответом',
  'ui3.security.fw.verb.limit': 'Ограничить частоту:',
  'ui3.security.fw.verb.log': 'Записать в журнал:',
  'ui3.security.fw.verb.jump': 'Передать в {detail}:',
  'ui3.security.fw.verb.nat': 'Преобразовать адрес (NAT):',
  'ui3.security.fw.verb.other': 'Действие {detail}:',
  'ui3.security.fw.noun.in': 'входящие',
  'ui3.security.fw.noun.out': 'исходящие',
  'ui3.security.fw.noun.forward': 'транзитные',
  'ui3.security.fw.noun.other': 'пакеты',
  'ui3.security.fw.toPort': 'на порт {ports}',
  'ui3.security.fw.toPorts': 'на порты {ports}',
  'ui3.security.fw.from': 'с {source}',
  'ui3.security.fw.fromAnywhere': 'с любого адреса',
  'ui3.security.fw.toAddr': 'к {destination}',
  'ui3.security.fw.via': 'через {iface}',
  'ui3.security.fw.establishedOnly': '(только уже установленные соединения)',
  'ui3.security.fw.ssh.allows': 'Правило пропускает ваше текущее SSH-подключение.',
  'ui3.security.fw.ssh.limits': 'Правило ограничивает частоту подключений к вашему SSH-порту.',
  'ui3.security.fw.ssh.blocks': 'Правило закрывает ваш SSH-порт для вашего адреса.',
  'ui3.security.fw.ssh.maybe': 'Совпадение по адресу не проверить здесь точно.',
  'ui3.security.fw.sshRisk': 'Риск для SSH-доступа',
  'ui3.security.fw.preview': 'Правило',
  'ui3.security.fw.checkFailed': 'Не удалось проверить изменение',
  'ui3.security.fw.rollbackNote':
    'После применения у вас будет {n} с, чтобы подтвердить изменение; без подтверждения сервер сам вернёт прежние правила.',
  'ui3.security.fw.warn.title': 'Вы можете потерять SSH-доступ к серверу',
  'ui3.security.fw.warn.blocks':
    'Это правило закрывает порт {port} для адреса {client} — с него вы сейчас подключены. Сервер проверит изменение и откажет, если новое подключение станет невозможным.',
  'ui3.security.fw.warn.deletesAllow':
    'Удаляется правило, которое пропускает ваше SSH-подключение (с {client} на порт {port}). Без него доступ может закрыться.',
  'ui3.security.fw.warn.enableNoSsh':
    'Входящие по умолчанию запрещены, а правила для SSH-порта {port} нет: после включения ufw подключение с {client} может закрыться.',
  // ── Сертификаты (§29) ──
  'ui3.security.certs.period': 'Срок действия',
  'ui3.security.certs.elapsed': 'прошло {pct} % срока · {left}',
  'ui3.security.certs.daysAgo': '{n} дн. назад',
  'ui3.security.certs.copySha256': 'Копировать отпечаток SHA-256',
  'ui3.security.certs.copied': 'Скопировано',
  'ui3.security.certs.copyFailed': 'Не удалось скопировать',
  'ui3.security.certs.verification': 'Проверка',
  'ui3.security.certs.notVerified': 'не проверялся — запустите «Проверку цепочки»',
  'ui3.security.certs.chainOk': 'цепочка доверия проверена',
  'ui3.security.certs.chainFailed': 'цепочка не прошла проверку — причина у другого сертификата',
  'ui3.security.certs.decodeErrors': 'Не разобрано блоков: {n}',
  'ui3.security.certs.decodeErrorsHint':
    'Часть файла не похожа на сертификат или повреждена. Остальные сертификаты показаны.',
  'ui3.security.certs.opFailed': 'Операция не выполнена',
  'ui3.security.certs.storeFailed': 'Хранилище не открылось',
  'ui3.security.certs.envFailed': 'Не удалось определить окружение',
  'ui3.security.certs.systemStore':
    'Это системное хранилище доверенных сертификатов: изменение повлияет на все программы сервера.',
  'ui3.security.certs.v.noIssuer':
    'Не найден сертификат издателя: сервер не знает, кем выпущен этот сертификат.',
  'ui3.security.certs.v.notYetValid':
    'Сертификат ещё не начал действовать (или часы сервера спешат).',
  'ui3.security.certs.v.expired': 'Срок действия сертификата истёк.',
  'ui3.security.certs.v.selfSigned':
    'Сертификат самоподписанный: его никто не заверял, поэтому доверять ему автоматически нельзя.',
  'ui3.security.certs.v.selfSignedChain':
    'Цепочка заканчивается корневым сертификатом, которого нет среди доверенных на сервере.',
  'ui3.security.certs.v.noLocalIssuer':
    'Нет промежуточного или корневого сертификата: цепочку не удаётся довести до доверенного центра. Часто сервер не отдаёт промежуточный сертификат.',
  'ui3.security.certs.v.leafOnly':
    'Передан только конечный сертификат без цепочки — проверить его подпись нечем.',
  'ui3.security.certs.v.revoked': 'Сертификат отозван выпустившим его центром.',
  'ui3.security.certs.v.invalidCa':
    'Сертификат в цепочке не имеет права выпускать другие сертификаты.',
  'ui3.security.certs.v.purpose': 'Сертификат не предназначен для такого использования.',
  'ui3.security.certs.v.hostname':
    'Имя в сертификате не совпадает с адресом, к которому подключались.',
  'ui3.security.certs.v.other': 'Проверка доверия не пройдена. Подробности — ниже.',
  'ui3.security.tls.failed': 'Проверка TLS не выполнена',
  'ui3.security.tls.failedHint':
    'Сервер не смог выполнить проверку. Текст ошибки — в подробностях.',
  'ui3.security.tls.untrustedTitle': 'Сертификат не прошёл проверку доверия на сервере',
  'ui3.security.tls.trustedByServer': 'доверие подтверждено хранилищем сервера',
  'ui3.security.tls.why.dns':
    'Сервер не смог узнать IP-адрес по имени {target}: проверьте имя и настройки DNS на сервере.',
  'ui3.security.tls.why.refused':
    'Хост ответил, но на этом порту никто не принимает подключения: служба не запущена или порт другой.',
  'ui3.security.tls.why.unreachable':
    'До хоста не удалось достучаться: нет маршрута, его закрывает межсетевой экран или истекло время ожидания.',
  'ui3.security.tls.why.handshake':
    'Соединение открылось, но TLS не договорился: на порту не TLS, нет общих протоколов и шифров или нужен другой SNI.',
  'ui3.security.tls.why.noTool': 'На сервере нет OpenSSL — проверку TLS отсюда выполнить нечем.',
  'ui3.security.tls.why.hostname':
    'Сертификат выдан на другие имена, не на {host}. Клиенты откажутся подключаться, если не отключить проверку — делать этого не нужно.',
} as const;
