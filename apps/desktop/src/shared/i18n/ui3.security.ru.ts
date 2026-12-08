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
} as const;
