/**
 * Russian strings of the Server Workspace (the source catalog: every other
 * locale must have exactly these keys — `en.ts` is type-checked against it).
 * The rest of the app still has Russian text inline; new modules use `t()`.
 */
export const ru = {
  'section.terminal': 'Терминал',
  'section.overview': 'Обзор',
  'section.more': 'Ещё',
  'section.customize': 'Настроить разделы…',
  'section.unavailable': 'Недоступно',
  'section.list': 'Разделы сервера',

  'mode.label': 'Режим',
  'mode.classic': 'Классический терминал',
  'mode.visual': 'Визуальный режим',
  'mode.classicHint': 'Только терминал, без панели разделов',
  'mode.visualHint': 'Терминал и графические инструменты сервера',

  'customize.title': 'Разделы сервера',
  'customize.description':
    'Порядок и видимость разделов на панели сервера. Скрытые разделы остаются в меню «Ещё».',
  'customize.up': 'Выше',
  'customize.down': 'Ниже',
  'customize.visible': 'Показывать на панели',
  'customize.reset': 'Сбросить',
  'customize.done': 'Готово',
  'customize.terminalFixed': 'Терминал всегда на панели',

  'env.none': 'Без окружения',
  'env.production': 'Production',
  'env.staging': 'Staging',
  'env.development': 'Development',
  'env.test': 'Test',
  'env.short.production': 'PROD',
  'env.short.staging': 'STAGE',
  'env.short.development': 'DEV',
  'env.short.test': 'TEST',
  'env.field': 'Окружение',
  'env.fieldHint': 'Метка на вкладке. Действия на Production всегда требуют подтверждения.',

  'caps.detecting': 'Определяем возможности сервера…',
  'caps.failed': 'Не удалось определить возможности сервера',
  'caps.retry': 'Повторить',
  'caps.refresh': 'Обновить',
  'caps.detectedAt': 'Проверено {time} · {ms} мс',
  'caps.notConnected': 'Сервер не подключён',
  'caps.notConnectedHint': 'Инструменты сервера работают поверх SSH-подключения этой вкладки.',

  'reason.notPosix':
    'Оболочка сервера не POSIX (например, Windows OpenSSH): инструменты сервера недоступны',
  'reason.detecting': 'Возможности сервера ещё определяются',
  'reason.failed': 'Возможности сервера не определены',

  'overview.system': 'Система',
  'overview.access': 'Доступ',
  'overview.services': 'Управление',
  'overview.tools': 'Инструменты на сервере',
  'overview.hostname': 'Имя хоста',
  'overview.os': 'ОС',
  'overview.kernel': 'Ядро',
  'overview.arch': 'Архитектура',
  'overview.cpus': 'Процессоры',
  'overview.user': 'Пользователь',
  'overview.groups': 'Группы',
  'overview.sudo': 'sudo',
  'overview.shell': 'Оболочка',
  'overview.init': 'Система инициализации',
  'overview.packages': 'Пакетный менеджер',
  'overview.sftp': 'SFTP',
  'overview.docker': 'Docker',
  'overview.kubectl': 'Kubernetes (kubectl)',
  'overview.git': 'Git',
  'overview.openssl': 'OpenSSL',
  'overview.yes': 'доступен',
  'overview.no': 'нет',
  'overview.unknown': 'не определено',
  'overview.operations': 'Операции на сервере',
  'overview.noOperations': 'Пока ничего не выполнялось',
  'overview.metricsNote':
    'Графики нагрузки, процессы и диски появятся в разделе «Обзор» на следующем этапе; сейчас текущие показатели — в строке состояния.',

  'sudo.root': 'уже root',
  'sudo.passwordless': 'без пароля',
  'sudo.password': 'с паролем',
  'sudo.unavailable': 'не установлен',

  'docker.daemon': 'демон {version}',
  'docker.permission': 'нет прав на сокет (пользователь не в группе docker)',
  'docker.daemon_down': 'демон не запущен',
  'docker.unknown': 'демон не ответил',
  'docker.absent': 'не установлен',

  'init.systemd': 'systemd',
  'init.openrc': 'OpenRC',
  'init.sysvinit': 'SysV init',
  'init.runit': 'runit',
  'init.s6': 's6',
  'init.launchd': 'launchd',
  'init.unknown': 'не определена (контейнер или нестандартная)',

  'ops.title': 'Операции',
  'ops.cancel': 'Остановить',
  'ops.cancelled': 'Остановлено',
  'ops.queued': 'В очереди',
  'ops.running': 'Выполняется',
  'ops.succeeded': 'Готово',
  'ops.failed': 'Ошибка',
  'ops.activeCount': 'Операции: {count}',
  'ops.activeTitle': 'Фоновые операции на серверах — открыть',
  'ops.tabBusy': 'Идут фоновые операции',

  'confirm.title': 'Подтвердите действие',
  'confirm.titleProduction': 'Действие на Production',
  'confirm.targets': 'Серверы',
  'confirm.command': 'Будет выполнено',
  'confirm.sudo': 'с правами root (sudo)',
  'confirm.productionWarning':
    'Это production-сервер. Убедитесь, что действие согласовано и не прервёт работу пользователей.',
  'confirm.destructive': 'Действие необратимо.',
  'confirm.run': 'Выполнить',
  'confirm.cancel': 'Отмена',
  'confirm.typeName': 'Введите имя сервера «{name}», чтобы продолжить',

  'sidebar.collapse': 'Свернуть боковую панель',
  'sidebar.expand': 'Показать боковую панель',
} as const;

export type MessageKey = keyof typeof ru;
