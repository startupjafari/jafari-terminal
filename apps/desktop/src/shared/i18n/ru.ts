// ── teams ──
import { teamRu } from './team.ru';
// ── end teams ──
// ── ui4-ds ──
import { ui4DsRu } from './ui4.ds.ru';
// ── end ui4-ds ──
// ── ui4-overview ──
import { ui4OverviewRu } from './ui4.overview.ru';
// ── end ui4-overview ──
// ── ui4-files ──
import { ui4FilesRu } from './ui4.files.ru';
// ── end ui4-files ──
// ── ui4-docker ──
import { ui4DockerRu } from './ui4.docker.ru';
// ── end ui4-docker ──
// ── ui4-logs ──
import { ui4LogsRu } from './ui4.logs.ru';
// ── end ui4-logs ──
// ── ui4-net ──
import { ui4NetRu } from './ui4.net.ru';
// ── end ui4-net ──
// ── ui4-admin ──
import { ui4AdminRu } from './ui4.admin.ru';
// ── end ui4-admin ──
// ── ui4-states ──
import { ui4StatesRu } from './ui4.states.ru';
// ── end ui4-states ──
// ── ui3-ds ──
import { ui3DsRu } from './ui3.ds.ru';
// ── end ui3-ds ──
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
// ── s7d: performance, workspace modes ──
import { perfRu } from './perf';
// ── end s7d ──
// ── s7b: smart visualization ──
import { smartvizRu } from './smartviz';
// ── end s7b ──
// ── s7a: links ──
import { linksRu } from './links';
// ── end s7a ──

// ── s7c: automation ──
import { automationRu } from './automation.ru';
// ── end s7c ──
// ── st4b: certificates, firewall, tunnels ──
import { certsRu } from './ru.certs';
import { firewallRu } from './ru.firewall';
import { sudoRu } from './ru.sudo';
import { tunnelsRu } from './ru.tunnels';
// ── end st4b ──
// ── ui3-layout ──
import { ui3LayoutRu } from './ui3.layout.ru';
// ── end ui3-layout ──

// ── ui3-settings ──
import { ui3SettingsRu } from './ui3.settings.ru';
// ── end ui3-settings ──
// ── ui3-monitoring ──
import { ui3MonitoringRu } from './ui3.monitoring.ru';
// ── end ui3-monitoring ──
// ── ui3-terminal ──
import { ui3TerminalRu } from './ui3.terminal.ru';
// ── end ui3-terminal ──
// ── ui3-docker ──
import { ui3DockerRu } from './ui3.docker.ru';
// ── end ui3-docker ──
// ── ui3-system ──
import { ui3SystemRu } from './ui3.system.ru';
// ── end ui3-system ──
// ── ui3-net ──
import { ui3NetRu } from './ui3.net.ru';
// ── end ui3-net ──
// ── ui3-security ──
import { ui3SecurityRu } from './ui3.security.ru';
// ── end ui3-security ──
// ── ui3-modules ──
import { ui3ModulesRu } from './ui3.modules.ru';
// ── end ui3-modules ──

export const ru = {
  // ── st4a: net/http ──
  ...netRu,
  // ── end st4a ──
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
  // ── s7d: performance, workspace modes ──
  ...perfRu,
  // ── end s7d ──
  // ── s7b: smart visualization ──
  ...smartvizRu,
  // ── end s7b ──
  // ── s7c: automation ──
  ...automationRu,
  // ── end s7c ──
  // ── st6b: git/db ──
  'section.git': 'Git',
  'section.db': 'Базы данных',
  'reason.noGit': 'На сервере нет git',
  'reason.noDbClient':
    'На сервере нет клиентов БД (psql, mysql, mariadb, sqlite3, redis-cli, mongosh)',
  'git.repository': 'Репозиторий',
  'git.chooseRepo': 'Выберите репозиторий',
  'git.added': 'добавлен вручную',
  'git.missing': 'не найден',
  'git.search': 'Искать репозитории снова',
  'git.forget': 'Убрать из списка',
  'git.addPlaceholder': '/srv/app — путь к репозиторию',
  'git.addPath': 'Путь к репозиторию',
  'git.add': 'Добавить',
  'git.addAbsolute': 'Укажите абсолютный путь на сервере (начинается с /)',
  'git.searchTruncated':
    'Поиск остановлен по лимиту времени или количества: показаны не все репозитории. Добавьте нужный путь вручную.',
  'git.searching': 'Ищем Git-репозитории…',
  'git.noRepos': 'Git-репозитории не найдены',
  'git.noReposHint':
    'Поиск идёт в домашней папке, /srv, /var/www, /opt, /home и /var/lib/git (до 5 уровней). Добавьте путь вручную, если репозиторий в другом месте.',
  'git.openFailed': 'Не удалось открыть репозиторий',
  'git.loading': 'Загрузка…',
  'git.detached': 'Отсоединённый HEAD {oid}',
  'git.noUpstream': 'У ветки нет upstream',
  'git.tabs': 'Разделы репозитория',
  'git.tab.changes': 'Изменения',
  'git.tab.history': 'История',
  'git.tab.branches': 'Ветки',
  'git.tab.stash': 'Stash',
  'git.tab.remotes': 'Remote',
  'git.tab.ci': 'CI/CD',
  'git.stage': 'В индекс',
  'git.unstage': 'Из индекса',
  'git.discard': 'Отменить изменения',
  'git.clean': 'Удалить новые файлы',
  'git.selectAll': 'Выбрать все',
  'git.changesTruncated': 'Изменений слишком много: показаны первые {n}',
  'git.clean.none': 'Нет изменений — рабочая копия чистая',
  'git.message': 'Сообщение коммита',
  'git.messagePlaceholder': 'Сообщение коммита (первая строка — заголовок)',
  'git.amend': 'Исправить последний коммит (amend)',
  'git.stagedCount': 'В индексе: {n}',
  'git.commit': 'Коммит',
  'git.showStaged': 'Показать версию в индексе',
  'git.col.status': 'Статус',
  'git.col.path': 'Файл',
  'git.col.subject': 'Сообщение',
  'git.col.author': 'Автор',
  'git.col.date': 'Дата',
  'git.col.commit': 'Коммит',
  'git.col.branch': 'Ветка',
  'git.col.upstream': 'Upstream',
  'git.col.remote': 'Имя',
  'git.allBranches': 'Все ветки',
  'git.commitsShown': 'Коммитов: {n}',
  'git.noCommits': 'Коммитов пока нет',
  'git.loadMore': 'Загрузить ещё',
  'git.current': 'Текущая',
  'git.remote': 'remote',
  'git.gone': 'удалена на remote',
  'git.checkout': 'Переключиться',
  'git.deleteBranch': 'Удалить ветку',
  'git.newBranch': 'Имя новой ветки',
  'git.switchToIt': 'Переключиться на неё',
  'git.create': 'Создать',
  'git.noBranches': 'Веток нет',
  'git.stashMessage': 'Сообщение stash (необязательно)',
  'git.stashUntracked': 'С новыми файлами',
  'git.stashPush': 'Спрятать изменения',
  'git.noStash': 'Stash пуст',
  'git.stashApply': 'Применить',
  'git.stashPop': 'Применить и удалить',
  'git.stashDrop': 'Удалить stash',
  'git.noRemotes': 'Remote не настроены',
  'git.remotesHint':
    'Логины и пароли в адресах скрыты. Pull работает только как fast-forward: слияний без вашего ведома не будет.',
  'git.ciFiles': 'Конфигурации CI/CD в репозитории',
  'git.noCiFiles': 'Файлов CI/CD не найдено',
  'git.openInEditor': 'Открыть в редакторе',
  'git.diff': 'Изменения',
  'git.diffEmpty': 'Нет различий',
  'git.diffTruncated': 'Diff слишком большой: показана только его часть',
  'git.binary': 'Двоичный файл',
  'git.showAllLines': 'Показать все строки ({n})',
  'git.pushed': 'Push выполнен',
  'git.fetched': 'Fetch выполнен',
  'git.pulled': 'Pull выполнен',
  'git.committed': 'Коммит создан',
  'git.staged': 'Добавлено в индекс',
  'git.unstaged': 'Убрано из индекса',
  'git.discarded': 'Изменения отменены',
  'git.cleaned': 'Новые файлы удалены',
  'git.checkedOut': 'Ветка переключена',
  'git.branchCreated': 'Ветка создана',
  'git.branchDeleted': 'Ветка удалена',
  'git.stashed': 'Изменения спрятаны',
  'git.stashApplied': 'Stash применён',
  'git.stashDropped': 'Stash удалён',
  'git.err.notInstalled': 'На сервере нет git.',
  'git.err.dubiousOwnership':
    'Git отказывается работать с репозиторием чужого владельца (safe.directory). Откройте его от имени владельца.',
  'git.err.notRepository': 'Это не Git-репозиторий.',
  'git.err.noSuchPath': 'Папка не найдена.',
  'git.err.permissionDenied': 'Недостаточно прав.',
  'git.err.failedExit': 'git завершился с ошибкой (код {code})',
  'git.state.clean': 'Чисто',
  'git.state.merge': 'Идёт слияние',
  'git.state.rebase': 'Идёт rebase',
  'git.state.cherryPick': 'Идёт cherry-pick',
  'git.state.revert': 'Идёт revert',
  'git.state.bisect': 'Идёт bisect',
  'git.kind.modified': 'Изменён',
  'git.kind.added': 'Добавлен',
  'git.kind.deleted': 'Удалён',
  'git.kind.renamed': 'Переименован',
  'git.kind.copied': 'Скопирован',
  'git.kind.typeChanged': 'Изменён тип',
  'git.kind.untracked': 'Новый (не отслеживается)',
  'git.kind.ignored': 'Игнорируется',
  'git.kind.conflicted': 'Конфликт',
  'git.ci.gitlabCi': 'GitLab CI',
  'git.ci.githubActions': 'GitHub Actions',
  'git.ci.jenkins': 'Jenkins',
  'git.ci.drone': 'Drone',
  'git.ci.circleCi': 'CircleCI',
  'git.ci.bitbucket': 'Bitbucket Pipelines',
  'git.ci.azurePipelines': 'Azure Pipelines',
  'git.ci.travis': 'Travis CI',
  'git.ci.woodpecker': 'Woodpecker',
  'ci.setup': 'Подключение к CI/CD',
  'ci.setupHint':
    'Сборки, задания и журналы берутся из официального API провайдера. Запрос выполняет curl на сервере — CI во внутренней сети тоже доступен. Токен хранится в хранилище секретов и передаётся curl через stdin.',
  'ci.provider': 'Провайдер',
  'ci.baseUrl': 'Адрес API',
  'ci.project': 'Проект',
  'ci.token': 'Токен доступа',
  'ci.baseUrlHint.github': 'https://api.github.com или адрес GitHub Enterprise (…/api/v3)',
  'ci.baseUrlHint.gitlab': 'Адрес GitLab, например https://gitlab.example.com',
  'ci.baseUrlHint.jenkins': 'Адрес Jenkins, например https://ci.example.com',
  'ci.projectHint.github': 'владелец/репозиторий',
  'ci.projectHint.gitlab': 'Путь проекта: группа/подгруппа/проект',
  'ci.projectHint.jenkins': 'Путь задания: папка/задание',
  'ci.tokenHint.github':
    'Fine-grained или classic токен с доступом Actions: read. Без токена — только публичные репозитории, журналы недоступны.',
  'ci.tokenHint.gitlab': 'Personal или project access token с правом read_api',
  'ci.tokenHint.jenkins': 'пользователь:API-токен',
  'ci.tokenKeep': 'Оставьте пустым, чтобы не менять сохранённый токен',
  'ci.save': 'Сохранить',
  'ci.saved': 'Настройки CI/CD сохранены',
  'ci.edit': 'Изменить настройки CI/CD',
  'ci.remove': 'Отключить CI/CD',
  'ci.noToken': 'без токена',
  'ci.pipelines': 'Сборки',
  'ci.noPipelines': 'Сборок нет',
  'ci.jobs': 'Задания',
  'ci.noJobs': 'Заданий и этапов нет',
  'ci.log': 'Журнал',
  'ci.consoleLog': 'Журнал сборки',
  'ci.logTruncated': 'Показан конец журнала (последние 2 МБ)',
  'ci.col.status': 'Статус',
  'ci.col.name': 'Название',
  'ci.col.ref': 'Ветка',
  'ci.col.started': 'Начало',
  'ci.col.duration': 'Длительность',
  'ci.err.noCurl': 'На сервере нет curl — запросы к API CI идут через него.',
  'ci.err.unauthorized': 'Доступ запрещён: проверьте токен и его права.',
  'ci.err.notFound': 'Не найдено: проверьте адрес и путь проекта (или у токена нет доступа).',
  'ci.err.unreachable': 'CI-сервер недоступен с сервера.',
  'ci.err.http': 'CI-сервер вернул ошибку.',
  'ci.err.badAnswer': 'Непонятный ответ CI-сервера.',
  'ci.status.success': 'Успешно',
  'ci.status.failed': 'Ошибка',
  'ci.status.running': 'Выполняется',
  'ci.status.pending': 'В очереди',
  'ci.status.canceled': 'Отменено',
  'ci.status.skipped': 'Пропущено',
  'ci.status.manual': 'Ждёт действия',
  'ci.status.unknown': 'Неизвестно',
  'db.connections': 'Подключения',
  'db.newConnection': 'Новое подключение',
  'db.editConnection': 'Изменить подключение',
  'db.connectionHint':
    'Клиент базы данных запускается на сервере через SSH: адрес и порт — такие, как их видит сервер (обычно 127.0.0.1).',
  'db.engine': 'СУБД',
  'db.name': 'Название',
  'db.host': 'Хост',
  'db.hostHint': 'Адрес, имя или путь к сокету',
  'db.port': 'Порт',
  'db.portBad': '1–65535',
  'db.user': 'Пользователь',
  'db.password': 'Пароль',
  'db.passwordHint':
    'Хранится в хранилище секретов (Keychain / Credential Manager / Secret Service или хранилище приложения)',
  'db.passwordKeep': 'Пароль сохранён. Оставьте пустым, чтобы не менять',
  'db.forgetPassword': 'Забыть сохранённый пароль',
  'db.readOnly': 'Только чтение',
  'db.readOnlyHint':
    'Запросы, изменяющие данные, запрещены. Для новых подключений на Production включено по умолчанию.',
  'db.writableHint':
    'Изменяющие запросы разрешены — каждый требует подтверждения и пишется в журнал действий.',
  'db.save': 'Сохранить',
  'db.saved': 'Подключение сохранено',
  'db.delete': 'Удалить',
  'db.deleteTitle': 'Удалить подключение «{name}»?',
  'db.deleteMessage': 'Сохранённый пароль и история запросов тоже будут удалены.',
  'db.clientMissing': 'Клиент {tool} не найден на сервере',
  'db.database.postgres': 'База данных',
  'db.database.mysql': 'База данных',
  'db.database.mariadb': 'База данных',
  'db.database.sqlite': 'Путь к файлу базы на сервере',
  'db.database.redis': 'Номер базы (0–15)',
  'db.database.mongo': 'База данных (по умолчанию test)',
  'db.noConnections': 'Подключений пока нет',
  'db.noConnectionsHint':
    'Добавьте базу данных этого сервера: PostgreSQL, MySQL, MariaDB, Redis, MongoDB или SQLite.',
  'db.ro': 'только чтение',
  'db.rw': 'запись разрешена',
  'db.test': 'Проверить подключение',
  'db.tabs': 'Разделы базы данных',
  'db.tab.structure': 'Структура',
  'db.tab.query': 'SQL',
  'db.tab.commands': 'Команды',
  'db.tab.keys': 'Ключи',
  'db.tab.collections': 'Коллекции',
  'db.tab.activity': 'Активность',
  'db.tab.clients': 'Клиенты',
  'db.tab.diagnostics': 'Диагностика',
  'db.filterTables': 'Фильтр таблиц',
  'db.objectsTruncated': 'Объектов больше 5000: показаны первые',
  'db.noObjects': 'Нет таблиц',
  'db.data': 'Данные',
  'db.columns': 'Столбцы',
  'db.indexes': 'Индексы',
  'db.noIndexes': 'Индексов нет',
  'db.col.name': 'Имя',
  'db.col.schema': 'Схема',
  'db.col.kind': 'Тип',
  'db.col.rows': 'Строк',
  'db.col.size': 'Размер',
  'db.col.type': 'Тип',
  'db.col.default': 'По умолчанию',
  'db.col.collection': 'Коллекция',
  'db.col.database': 'База',
  'db.col.documents': 'Документов',
  'db.yes': 'да',
  'db.no': 'нет',
  'db.kind.table': 'таблица',
  'db.kind.view': 'представление',
  'db.kind.materializedView': 'мат. представление',
  'db.kind.foreignTable': 'внешняя таблица',
  'db.kind.collection': 'коллекция',
  'db.kind.keyspace': 'база',
  'db.prevPage': 'Предыдущая страница',
  'db.nextPage': 'Следующая страница',
  'db.rowsRange': 'Строки {from}–{to}',
  'db.run': 'Выполнить',
  'db.maxRows': 'Не больше строк',
  'db.sqlPlaceholder':
    'SELECT … — несколько запросов через «;». Изменяющие запросы требуют подтверждения.',
  'db.redisPlaceholder': 'Одна команда на строку: GET key, HGETALL user:1, SCAN 0 MATCH a*',
  'db.readOnlyNotice': 'Подключение только для чтения: сервер выполнит запросы в read-only режиме',
  'db.writeNotice': 'Чтение — в read-only режиме; изменения — после подтверждения',
  'db.history': 'История',
  'db.clearHistory': 'Очистить историю',
  'db.noHistory': 'История пуста',
  'db.historyUse': 'Вставить в редактор',
  'db.writeShort': 'изменение',
  'db.wroteAudited': 'изменение записано в журнал действий',
  'db.outputCut': 'вывод обрезан по лимиту',
  'db.skipped': 'Не выполнено: предыдущий запрос завершился ошибкой',
  'db.result': 'Результат',
  'db.affected': 'Затронуто строк: {n}',
  'db.done': 'Выполнено',
  'db.noRows': 'Нет строк',
  'db.rows': 'Строк: {n}',
  'db.rowsShownOf': 'Показано {shown} из {total} строк',
  'db.copyTsv': 'Копировать (TSV)',
  'db.copied': 'Скопировано строк: {n}',
  'db.export': 'Экспорт результата',
  'db.exportCsv': 'Экспорт в CSV',
  'db.exportJson': 'Экспорт в JSON',
  'db.exported': 'Экспортировано строк: {n}',
  'db.autoRefresh': 'Обновлять каждые 5 с',
  'db.diagHint': 'Показано то, что позволяют права пользователя базы.',
  'db.diagUnavailable': 'Недоступно:',
  'db.pattern': 'Шаблон ключей',
  'db.scan': 'Найти',
  'db.emptyKeyspace': 'Нет ключей',
  'db.moreKeys': 'показаны первые 1000',
  'db.noKeys': 'Ключи не найдены',
  'db.key': 'Ключ',
  'db.noExpiry': 'без срока',
  'db.length': 'длина {n}',
  'db.mongoFilter': 'Фильтр (JSON)',
  'db.mongoHint': 'Фильтр в формате Extended JSON, например {"age": {"$gt": 30}}. Только чтение.',
  'db.find': 'Найти',
  'db.err.noClient': 'Клиент базы данных не установлен на сервере.',
  'db.err.connectFailed': 'Не удалось подключиться к базе данных.',
  'db.err.authFailed': 'База данных отклонила логин или пароль.',
  'db.err.readOnly':
    'Подключение только для чтения: изменяющие запросы запрещены. Снимите флажок «Только чтение» в настройках подключения, если изменения нужны.',
  'db.err.clientCommand':
    'Команды клиента (\\!, system, .shell и т. п.) запрещены — отправляется только SQL.',
  'db.err.unterminated': 'Не закрыта строка, кавычка или комментарий.',
  'db.err.redisRefused': 'Эта команда Redis не поддерживается здесь.',
  'db.err.unsupported': 'Для этой базы данных не поддерживается.',
  'db.err.permission': 'Недостаточно прав пользователя базы данных.',
  'db.err.vaultLocked':
    'Хранилище секретов заблокировано или недоступно: разблокируйте его, чтобы использовать сохранённый пароль.',
  'db.diag.pg.database': 'База: транзакции, кэш, временные файлы',
  'db.diag.pg.longRunning': 'Долгие запросы (дольше 5 с)',
  'db.diag.pg.locks': 'Ожидающие блокировки',
  'db.diag.pg.tables': 'Таблицы: последовательные сканирования и «мёртвые» строки',
  'db.diag.pg.statements': 'Самые тяжёлые запросы (pg_stat_statements)',
  'db.diag.my.status': 'Состояние сервера',
  'db.diag.my.longRunning': 'Долгие запросы (5 с и дольше)',
  'db.diag.my.tables': 'Самые большие таблицы',
  'db.diag.sqlite.file': 'Файл базы',
  'db.diag.redis.info': 'INFO',
  'db.diag.redis.slowlog': 'Медленные команды (SLOWLOG)',
  'db.diag.mongo.server': 'Состояние сервера (serverStatus)',
  'db.diag.mongo.database': 'Статистика базы (dbStats)',
  // ── end st6b ──
  // ── s7a: links ──
  ...linksRu,
  // ── end s7a ──
  // ── ui3-settings ──
  ...ui3SettingsRu,
  // ── end ui3-settings ──
  // ── ui3-layout ──
  ...ui3LayoutRu,
  // ── end ui3-layout ──
  // ── ui3-monitoring ──
  ...ui3MonitoringRu,
  // ── end ui3-monitoring ──
  // ── ui3-terminal ──
  ...ui3TerminalRu,
  // ── end ui3-terminal ──
  // ── ui3-docker ──
  ...ui3DockerRu,
  // ── end ui3-docker ──
  // ── ui3-system ──
  ...ui3SystemRu,
  // ── end ui3-system ──
  // ── ui3-net ──
  ...ui3NetRu,
  // ── end ui3-net ──
  // ── ui3-security ──
  ...ui3SecurityRu,
  // ── end ui3-security ──
  // ── ui3-modules ──
  ...ui3ModulesRu,
  // ── end ui3-modules ──
  // ── ui4-ds ──
  ...ui4DsRu,
  // ── end ui4-ds ──
  // ── ui4-overview ──
  ...ui4OverviewRu,
  // ── end ui4-overview ──
  // ── ui4-files ──
  ...ui4FilesRu,
  // ── end ui4-files ──
  // ── ui4-docker ──
  ...ui4DockerRu,
  // ── end ui4-docker ──
  // ── ui4-logs ──
  ...ui4LogsRu,
  // ── end ui4-logs ──
  // ── ui4-net ──
  ...ui4NetRu,
  // ── end ui4-net ──
  // ── ui4-admin ──
  ...ui4AdminRu,
  // ── end ui4-admin ──
  // ── ui4-states ──
  ...ui4StatesRu,
  // ── end ui4-states ──
  // ── ui3-ds ──
  ...ui3DsRu,
  // ── end ui3-ds ──
  // ── teams ──
  ...teamRu,
  // ── end teams ──
} as const;

export type MessageKey = keyof typeof ru;
