// ── st3a: Docker + Log Viewer ──
import { st3aRu } from './st3a';
// ── end st3a ──
// ── st3b: services, processes, storage, archives ──
import { systemRu } from './system.ru';
// ── end st3b ──
// ── st5: sysadmin strings (ADR-0027) ──
import { sysadminRu } from './sysadmin';
// ── end st5 ──

/**
 * Russian strings of the Server Workspace (the source catalog: every other
 * locale must have exactly these keys — `en.ts` is type-checked against it).
 * The rest of the app still has Russian text inline; new modules use `t()`.
 */
// ── st4a: net/http ──
import { netRu } from './net';
// ── end st4a ──
// ── st6a: kubernetes ──
import { k8sRu } from './k8s';
// ── end st6a ──

export const ru = {
  // ── st4a: net/http ──
  ...netRu,
  // ── end st4a ──
// ── st4b: certificates, firewall, tunnels ──
import { certsRu } from './ru.certs';
import { firewallRu } from './ru.firewall';
import { sudoRu } from './ru.sudo';
import { tunnelsRu } from './ru.tunnels';
// ── end st4b ──

export const ru = {
  // ── st4b ──
  ...sudoRu,
  ...certsRu,
  ...firewallRu,
  ...tunnelsRu,
  // ── end st4b ──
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

  'section.files': 'Файлы',
  'section.editor': 'Редактор',
  'mode.hybrid': 'Гибридный режим',
  'mode.hybridHint': 'Терминал и раздел сервера рядом',
  'hybrid.side': 'Раздел рядом с терминалом',
  'hybrid.resize': 'Ширина боковой колонки',
  'files.opening': 'Открытие SFTP…',
  'files.openFailed': 'Не удалось открыть SFTP',
  'files.lost': 'SFTP-соединение потеряно.',
  'files.reopen': 'Переоткрыть',
  'files.compare': 'Сравнить и синхронизировать папки',
  'files.downloadTo': 'Скачивание в',
  'files.chooseDownload': 'Выбрать папку для скачивания',
  'editor.files': 'Открытые файлы',
  'editor.unsaved': 'Есть несохранённые изменения',
  'editor.close': 'Закрыть',
  'editor.empty': 'Нет открытых файлов',
  'editor.emptyHint':
    'Откройте файл из раздела «Файлы» (F4 или двойной щелчок) или по полному пути на сервере.',
  'editor.toFiles': 'Перейти к файлам',
  'editor.openPath': 'Путь к файлу на сервере',
  'editor.open': 'Открыть',
  'live.title': 'Нагрузка',
  'live.failed': 'Не удалось обновить',
  'live.interval': 'Обновлять каждые',
  'live.cpu': 'CPU',
  'live.ram': 'Память',
  'live.swap': 'Swap',
  'live.noSwap': 'нет',
  'live.memory': 'Память и swap',
  'live.load': 'Load 1 мин',
  'live.ofCpus': 'из {n} CPU',
  'live.diskIo': 'Диски: чтение и запись',
  'live.network': 'Сеть',
  'live.read': '↓ чтение',
  'live.write': '↑ запись',
  'live.rx': '↓ приём',
  'live.tx': '↑ отдача',
  'live.processes': 'Процессы',
  'live.running': '{n} выполняются',
  'live.uptime': 'Работает',
  'live.showChart': 'Показать график',
  'live.cores': 'Ядра: {n}',
  'live.core': 'Ядро',
  'live.disks': 'Файловые системы',
  'live.loading': 'Загрузка…',
  'live.noMounts': 'Файловые системы не найдены',
  'live.topProcesses': 'Самые занятые процессы',
  'live.noProcesses': 'Список процессов недоступен (нет ps)',
  'live.user': 'Пользователь',
  'live.elapsed': 'Время',
  'live.command': 'Команда',
  'live.inventory': 'Пользователи, службы, контейнеры',
  'live.users': 'В системе',
  'live.noUsers': 'Нет активных входов (или who недоступен)',
  'live.services': 'Службы systemd',
  'live.noSystemd': 'systemd не используется',
  'live.servicesCount': '{running} работают из {total}',
  'live.failedServices': 'С ошибкой: {n}',
  'live.containers': 'Контейнеры Docker',
  'live.noDocker': 'Docker недоступен',
  'live.containersCount': '{running} работают из {total}',
  'live.diskTile': 'Диски',
  'files.bookmarks': 'Закладки',
  'files.noBookmarks': 'Закладок пока нет',
  'files.bookmark': 'Добавить папку в закладки',
  'files.unbookmark': 'Убрать папку из закладок',
  // ── st3a: Docker + Log Viewer ──
  ...st3aRu,
  // ── end st3a ──
  // ── st3b: services, processes, storage, archives ──
  ...systemRu,
  // ── end st3b ──
  // ── st5: sysadmin strings ──
  ...sysadminRu,
  // ── end st5 ──
  // ── st6a: kubernetes ──
  ...k8sRu,
  // ── end st6a ──
} as const;

export type MessageKey = keyof typeof ru;
