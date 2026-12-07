# Jafari Terminal — план модернизации v0.2

- Дата: 2026-12-07. База анализа: `main` @ ed60ee6 (релиз 0.1.0, PR #3).
- Источник требований: ТЗ «Комплексная модернизация приложения» (разделы 1–22), далее «ТЗ §N».
- Это документ §1 ТЗ «Анализ существующего проекта». Он описывает, что есть в коде,
  чего нет, что нельзя ломать и в каком порядке модернизировать. Код здесь не меняется.
- Важно: ТЗ отменяет часть границ продукта из `OVERVIEW.md` §2 («не входит в v1: AI,
  RDP/VNC, X11, Kubernetes/Docker, мониторинг»). Решение об этом нужно записать в ADR
  (предлагается ADR-0021 «Границы продукта v0.2»), иначе документация будет противоречить коду.

Обозначения статуса: ✅ реализовано · 🟡 частично · ❌ нет · 🔵 «в работе, волна 1»
(параллельные агенты волны 1: оболочка+навигация+Dashboard §2–6, сетевые инструменты
§13, мониторинг §10, Docker §11, файловый менеджер §8).

---

## 1. Матрица соответствия ТЗ

### §2 Дизайн-система — 🔵 волна 1

| Пункт | Статус | Доказательства / что не так |
|---|---|---|
| Палитра ТЗ (#0B1019 …) | ❌ | Цвета в `apps/desktop/src/styles/index.css:83-160` заданы в oklch и не совпадают с палитрой ТЗ (например, `--background: oklch(0.177 …)` :130, `--primary` :137) |
| Тёмная / светлая / системная тема | ✅ | `crates/jafari-storage/src/settings.rs:18` (`Theme`, `system` по умолчанию); `apps/desktop/src/app/theme.ts` |
| Единые иконки, размеры, отступы | 🟡 | lucide-react везде; сетка 4 px и токены `apps/desktop/src/styles/tokens.css` (ADR-0020). Два набора компонентов, см. §2 этого документа |
| Контекстные меню, подсказки | ✅ | `apps/desktop/src/app/contextMenu.ts`, `components/ContextMenuHost.tsx` (на Windows меню рисуется в странице, ADR-0020 §6), `shared/ui/tooltip.tsx` |
| Без декора и анимаций | ✅ | ADR-0017/0020: строгий кит, без градиентов |

### §3 Архитектура главного окна — 🔵 волна 1

| Пункт | Статус | Доказательства |
|---|---|---|
| Заголовок | ✅ | `layouts/TitleBar.tsx`, `layouts/windowChrome.ts` (встроенный или системный, ADR-0019) |
| Глобальная панель инструментов | ❌ | Её нет. Действия доступны через меню «≡» (`components/MainMenu.tsx`), палитру и контекстные меню |
| Левая панель: сворачивание и ширина | 🟡 | Ширина 220–320 px сохраняется (`layouts/AppShell.tsx:22-30`, ключ `jafari-terminal.sidebar.width`). Свернуть нельзя: по ADR-0020 панель «never hides» (`AppShell.tsx:33`) |
| Панель вкладок | ✅ | `features/workspace/TabBar.tsx` |
| Правая контекстная панель | 🟡 | Общей нет. Есть частные: инспектор серверов (`features/servers/Inspector.tsx:34`) и панель сниппетов (`features/snippets/SnippetsPane.tsx:48`), у каждой свой splitter и ключ ширины |
| Строка состояния | ✅ | `layouts/StatusBar.tsx:86-97` |
| Раскладка сохраняется между запусками | 🟡 | Ширины и флаги лежат в localStorage (§3.3), вкладки в autosave-workspace (`stores/layout.ts:262`). Единой модели раскладки нет |
| Без искусственной максимальной ширины | ❌ | `--page-max: 1200px` (`styles/tokens.css:48`), используется в `features/home/HomeView.tsx:31,35` |

### §4 Глобальная панель инструментов — 🔵 волна 1
❌ Панели нет. Нужные действия уже есть в реестре (`app/actions.ts`, `app/menuModel.ts`):
новый терминал, SSH (палитра «Подключиться к серверу»), SFTP (`features/files/openSftp.ts`),
туннели, workspace (`features/workspace/WorkspaceMenu.tsx`), настройки (`app/auxWindows.ts`).
Удалённого рабочего стола и сетевых инструментов нет: такие кнопки нельзя показывать,
пока модули не готовы (ТЗ §22).

### §5 Навигационная панель — 🔵 волна 1

| Категория ТЗ | Статус | Комментарий |
|---|---|---|
| Обзор, Серверы, Терминалы, Туннели | ✅ | `features/sidebar/tree.ts:10-15`; виды `stores/ui.ts:9` |
| Файловый менеджер как раздел | ❌ | SFTP открывается только вкладкой. `features/files/FilesView.tsx:5-9` помечен `@deprecated` и никуда не подключён |
| Мониторинг | ❌ 🔵 | Есть только чипы в строке состояния |
| Docker, Kubernetes, БД, удалённые столы | ❌ | Docker 🔵 |
| Сетевые инструменты | ❌ 🔵 | Есть только проверка подключения в окне Диагностики (`features/diagnostics/ConnectionCheck.tsx`) |
| SSH-ключи | ❌ | Генерации ключей нет, есть только known_hosts |
| Сниппеты | 🟡 | Отдельного раздела нет, только правая панель терминала (`SnippetsPane.tsx`) |
| Автоматизация | ❌ | |
| История | ✅ | `features/connections/HistoryPanel.tsx:150` |
| Избранное, группы, недавние | ✅ | `tree.ts:67-70`, порядок групп меняется перетаскиванием (`groups.rs:211`) |
| Настройки, Диагностика, О программе | ✅ | Отдельные окна (`windows/SettingsWindow.tsx`, `windows/DiagnosticsWindow.tsx`), диалог `app/About.tsx` |
| Разделы сворачиваются | ✅ | ключ `jafari-terminal.sidebar.closedNodes` |

### §6 Главная страница (Dashboard) — 🔵 волна 1

| Блок ТЗ | Статус | Доказательства |
|---|---|---|
| Быстрое подключение | ✅ | `features/home/QuickConnect.tsx:13` |
| Общая статистика | ✅ | 4 карточки (`HomeView.tsx:46-90`) |
| Избранные и недавние серверы | 🟡 | Только «Недавние» (`RecentServers.tsx:22`) |
| Активные подключения | ❌ | Есть только число |
| Быстрые инструменты | ❌ | |
| Предупреждения | ✅ | `features/home/Attention.tsx:19` |
| Недавняя активность | ❌ | История есть в БД (`connection_history`), на странице не выводится |
| Реальные метрики и время обновления | ✅ | `RecentServers.tsx:62-67` (данные старше `STALE_MS` приглушены) |
| «Нет подключения» ≠ «недоступен» | ✅ | Подписи «Не подключён / Нет данных» (`RecentServers.tsx:88,107`) |

### §7 Терминальный движок

| Пункт | Статус | Доказательства |
|---|---|---|
| SSH | ✅ | `crates/jafari-ssh/src/lib.rs` (russh, ADR-0002) |
| PowerShell, CMD, WSL, Bash, Zsh | ✅ | `crates/jafari-pty/src/shells.rs:22,130-146` |
| ANSI, Unicode, TUI (vim, htop, tmux) | ✅ | xterm.js (ADR-0008). Mouse reporting учтён: `features/workspace/PaneTree.tsx:112-115` |
| Разделение панелей | 🟡 | Только «вправо» и «вниз» от активной панели (`PaneTree.tsx:42-43`). Разделения влево/вверх и перестановки перетаскиванием нет |
| Перенос панелей между вкладками | ✅ | `stores/layout.ts:50-51` |
| Вкладка в отдельное окно | ✅ | `app/windows.ts:342,353` |
| Поиск по терминалу | ✅ | `features/terminal/SearchBar.tsx:17` |
| Настраиваемые цветовые схемы | ❌ | Жёстко две схемы, тёмная и светлая (`features/terminal/theme.ts:4`) |
| Подсветка шаблонов вывода | ❌ | |
| Запись сессий | ✅ | `crates/jafari-core/src/session/log.rs:182`, настройки `settings.rs:95-103` |
| Автоматическое переподключение | ✅ | `crates/jafari-core/src/session/ssh.rs:264`. Команды не повторяются: переподключение открывает новый shell |
| Keep Alive | ✅ | `crates/jafari-ssh/src/lib.rs:215-224` |
| Jump Host | 🟡 | Только один промежуточный хост (`jafari-ssh/src/lib.rs:7`, `ssh_profiles.jump_profile_id`). Цепочки ProxyJump нет |
| Agent Forwarding | ❌ | Поиск `agent_forward` ничего не находит. russh это поддерживает, но не подключено |
| Горячие клавиши | ✅ | `app/shortcuts.ts`, `features/settings/HotkeysSection.tsx` |
| Broadcast | ✅ | `stores/broadcast.ts:22`, `features/broadcast/Broadcast.tsx` |

### §8 Файловый менеджер — 🔵 волна 1

| Пункт | Статус | Доказательства |
|---|---|---|
| Двухпанельный режим | ✅ | `features/files/SftpTab.tsx:38` |
| SFTP | ✅ | `crates/jafari-sftp` |
| SCP | ❌ | |
| Компактный браузер рядом с терминалом | ❌ | SFTP открывается только отдельной вкладкой |
| Drag & Drop, множественное выделение | ✅ | `FilePanel.tsx` (DataTable) |
| Очередь, отмена, повтор | ✅ | `crates/jafari-sftp/src/queue.rs:1-2`, `TransferList.tsx:32` |
| Возобновление прерванных передач | ❌ | Передача пишется в `*.jafari-terminal-part` (`jafari-sftp/src/lib.rs:9-11`), но при повторе стартует с нуля. Докачку по offset можно сделать |
| Права доступа | ✅ | `crates/jafari-sftp/src/remote.rs:239`, `FilePanel.tsx:234` |
| Скрытые файлы | ❌ | Переключателя нет |
| Сравнение и синхронизация каталогов | ❌ | |
| Поиск файлов | ❌ | |
| Редактирование и подсветка синтаксиса | ❌ | |
| Безопасное сохранение с проверкой конфликтов | ❌ | Механизм `*.part` + rename переиспользуется, нужна проверка mtime и size |
| Горячие клавиши в стиле Norton (сохранить) | ✅ | `FilePanel.tsx:246-249` |

### §9 Менеджер серверов

| Пункт | Статус | Доказательства |
|---|---|---|
| Группы | ✅ | `crates/jafari-storage/src/groups.rs` |
| Вложенные группы | ❌ | `connection_groups` без `parent_id`, к тому же `name … UNIQUE` глобально (`migrations.rs:20`) |
| Теги | ❌ | (у сниппетов теги есть: `snippets.tags` JSON) |
| Цветовые метки | 🟡 | Цвет есть у группы и у вкладки, у сервера нет |
| Окружения Prod/Dev/Test | 🟡 | Сейчас это просто группы по умолчанию (`migrations.rs:30-35`). Отдельного атрибута и предупреждений нет |
| Избранное | ✅ | миграция v3 (`migrations.rs:80`) |
| Импорт и экспорт профилей | 🟡 | Есть только импорт `~/.ssh/config` (`crates/jafari-core/src/sshconfig.rs:128`, `src-tauri/src/commands.rs:287`). Экспорта нет |
| Поиск, фильтр, сортировка | ✅ | `features/servers/ServersView.tsx:189`, DataTable |
| Массовое подключение | ✅ | `features/servers/Inspector.tsx:88-107` («Подключить все») |
| Массовое редактирование | 🟡 | Массово доступны только «Переместить в группу» и удаление (`features/connections/commands.ts:115`) |
| Дублирование | ✅ | `commands.ts:148` |
| Шаблоны настроек | ❌ | |
| История подключений, заметки | ✅ | `HistoryPanel.tsx`, `ssh_profiles.notes` |
| Предупреждения для Production | ❌ | |

### §10 Мониторинг — 🔵 волна 1

| Пункт | Статус | Доказательства |
|---|---|---|
| CPU, RAM, диск /, сеть, Load, Uptime | ✅ | `crates/jafari-core/src/hostprobe.rs:26` (`METRICS_COMMAND`) |
| Swap, дисковые операции | ❌ | |
| Процессы | 🟡 | Только топ-5 по CPU (`hostprobe.rs:34`) |
| Службы, системные журналы | ❌ | |
| ОС, ядро, обновления | ✅ | `hostprobe.rs:39` (`INFO_COMMAND`); обновления только для Debian/Ubuntu |
| Графики во времени | 🟡 | Спарклайны за 15 минут в поповере (`features/metrics/store.ts:39`, `Sparkline.tsx`) |
| Настраиваемые пороги | ❌ | Пороги зашиты константами `WARN_PCT` / `CRIT_PCT` (`features/metrics/chips.ts:9,18`) |
| Асинхронный сбор с малой нагрузкой, без агентов | ✅ | Отдельный exec-канал, фиксированные команды, `POLL_MS = 4000` (`store.ts:37`) |
| Отдельная страница мониторинга | ❌ | |

### §11 Docker — ❌ 🔵 волна 1
Модуля нет. Основа есть: `SshConnection::exec` / `exec_start` (`crates/jafari-ssh/src/lib.rs:861,869`)
выполняют команды на сервере без PTY, а `danger.rs:86` (`assess`) умеет оценивать опасность команд.

### §12 Kubernetes — ❌
Нет ни kubeconfig, ни клиента. См. §4 этого документа (kube-rs).

### §13 Сетевые инструменты — 🔵 волна 1

| Пункт | Статус |
|---|---|
| Проверка SSH (DNS → TCP → SSH → ключ → методы входа) | ✅ `crates/jafari-ssh/src/probe.rs`, `features/diagnostics/ConnectionCheck.tsx:85` |
| Ping, traceroute, DNS, TCP, HTTP(S), TLS, интерфейсы, маршруты, whois | ❌ |
| Запуск через подключённый сервер | ❌ (основа: `exec`) |

### §14 Дополнительные протоколы — ❌
Нет ни RDP, ни VNC, ни X11, ни Serial, ни MOSH, ни FTPS, ни Telnet. `PaneSpec` знает только
`local` и `ssh` (`crates/jafari-storage/src/workspaces.rs:23-28`).

### §15 SSH-туннели

| Пункт | Статус | Доказательства |
|---|---|---|
| Local, Remote, Dynamic SOCKS5 | ✅ | `crates/jafari-tunnels/src/lib.rs:34`, `socks.rs` |
| Несколько туннелей на сервер | ✅ | `tunnels.profile_id` не уникален (`migrations.rs:96-110`) |
| Автопереподключение | ✅ | `crates/jafari-core/src/tunnels.rs` (`TunnelState::Reconnecting`) |
| Мониторинг трафика | ✅ | `jafari-tunnels/src/lib.rs:78-102` (`Stats`) |
| История ошибок | 🟡 | Хранится только последняя ошибка (`TunnelsView.tsx:55`) |
| Группировка | ❌ | |
| Сохранение конфигураций | ✅ | таблица `tunnels`, `auto_start` |
| Схема маршрута | ❌ | |
| По умолчанию loopback | ✅ | `TunnelDialog.tsx:91` (`127.0.0.1`), предупреждение `:279`, `jafari-storage/src/tunnels.rs:108` |

### §16 Безопасность

| Пункт | Статус | Доказательства |
|---|---|---|
| Системное хранилище учётных данных | ✅ | `crates/jafari-security/src/keychain.rs` |
| Зашифрованный Vault и мастер-пароль | ✅ | Argon2id + XChaCha20-Poly1305 (`jafari-security/Cargo.toml:3`, `lib.rs:229-242`) |
| Security Center (единый экран) | ❌ | Настройки разнесены: `SecretsSection.tsx`, `KnownHostsSection.tsx` |
| Управление и генерация SSH-ключей | ❌ | `ssh-key` 0.7 уже есть в Cargo.lock через russh, генерацию можно добавить без новых зависимостей |
| Проверка known_hosts и защита от подмены ключа | ✅ | ADR-0003, `crates/jafari-core/src/hostkeys.rs`, `SessionBanner.tsx:202` |
| Автоблокировка хранилища | ❌ | Есть только ручной `lock_vault` (`lib.rs:242`), таймера нет |
| Секреты не попадают в журналы | ✅ | `crates/jafari-core/src/logging.rs:89` (`redact`), `diagnostics.rs:337` (`scrub`) |
| Безопасный экспорт конфигураций | ❌ | Экспорта нет |
| Аудит критических действий | ❌ | |
| Подписанные обновления | ❌ | Отложено в ADR-0016:37 (Tauri updater: нет ключа подписи и хостинга) |

### §17 Автоматизация

| Пункт | Статус | Доказательства |
|---|---|---|
| Сниппеты с переменными | ✅ | `features/snippets/vars.ts:2,12` (`{{name:default}}`) |
| Категории, избранное | ✅ | таблица `snippets` (миграция v5) |
| Подтверждение опасных команд | 🟡 | `crates/jafari-core/src/danger.rs:86`, ADR-0014. Целевые серверы показываются только в Broadcast |
| Макросы, сценарии из нескольких шагов | ❌ | |
| Запуск на выбранных серверах с ограничением параллельности | ❌ | Broadcast пишет в открытые терминалы, это не пакетное выполнение |
| Предпросмотр, отчёты, расписание, обработка ошибок | ❌ | |

### §18 AI-ассистент — ❌
Отсутствует (и был исключён `OVERVIEW.md` §2). Для фильтрации секретов перед отправкой
провайдеру можно переиспользовать `redact` и `scrub`.

### §19 Workspace

| Что сохраняется | Статус | Доказательства |
|---|---|---|
| Вкладки, деление панелей, размеры панелей | ✅ | `crates/jafari-storage/src/workspaces.rs:43-80`, `features/workspace/layout.ts:432` |
| Открытые SFTP | 🟡 | Сохраняется сам факт вкладки, но не пути панелей (`layout.ts:427-431`) |
| Размеры областей окна (боковая панель, инспектор) | ❌ | Хранятся в localStorage, а не в workspace |
| Выбранные серверы, контекст мониторинга, туннели | ❌ | |
| Без автоматического выполнения | ✅ | Только `auto_connect`, по умолчанию выключен (`WorkspaceMenu.tsx:123`), команды не повторяются |

### §20 Производительность

| Пункт | Статус | Доказательства |
|---|---|---|
| Ленивая загрузка | 🟡 | Ленятся только окна (`main.tsx:35-37`); все разделы главного окна в одном чанке (`app/App.tsx:1-40`) |
| Виртуализация списков | ❌ | `components/DataTable.tsx` (780 строк) рендерит все строки. Ограничивают только лимиты на каталог в `jafari-sftp/src/lib.rs` |
| Ограничение буфера терминала | ✅ | `settings.rs:156-192` (SCROLLBACK_MIN..MAX) |
| Фоновые задачи, отсутствие блокировок | ✅ | Акторы сессий (`session/mod.rs`), back-pressure каналов (`flow.rs:22-23`) |
| Память и утечки | 🟡 | Бенчмарки `docs/testing/benchmarks/*`, `tests/performance`. 8-часовой soak отложен пользователем |
| Задержка ввода и отрисовки | 🟡 | Есть IPC-бенчи (`DiagnosticsView.tsx:96-122`), задержки «клавиша → кадр» нет |
| Сравнение с MobaXterm | ❌ | Нужен Windows-стенд |

### §21 Кроссплатформенность
✅ Есть основа: системное меню macOS и меню в странице для Windows и Linux (`app/menu.ts`,
ADR-0018/0019), ConPTY (`crates/jafari-pty/src/windows.rs`), keychain на трёх ОС, портативный режим
(ADR-0016). 🟡 Ручная проверка на Windows и macOS не проводилась: в памяти проекта это
записано как отложенное.

---

## 2. Архитектурные проблемы и дублирование

1. **Мёртвый пакет дизайн-системы.** `packages/design-system/src/tokens.css` (токены `--nx-*`, старое
   имя Nexus) указан в `apps/desktop/package.json:21`, но нигде не импортируется. Настоящие
   токены лежат в `apps/desktop/src/styles/{tokens,index}.css`. Новую палитру ТЗ нужно вводить
   в одном месте, а пакет удалить или превратить в единый источник токенов.
2. **Два слоя компонентов.** `apps/desktop/src/components/{Button,Dialog,PageHeader,Toasts}.tsx` —
   обёртки со старым API поверх `shared/ui/*` (ADR-0017). Например, `components/Dialog` используют
   18 файлов, а `shared/ui/dialog` только один. Это сознательный переходный слой, но новые модули
   должны брать только `shared/ui`, иначе дублирование будет расти.
3. **Монолитный IPC-адаптер.** `apps/desktop/src-tauri/src/commands.rs` (939 строк, ~107 функций)
   и единый список `command_names.rs`. Каждый новый модуль правит одни и те же три файла.
   То же на фронтенде: `ipc/api.ts` (236 строк), `shared-types/src/index.ts`, `stores/ui.ts:9`
   (union `View`), `app/App.tsx:210-217` (switch видов). Это главные точки конфликтов при
   параллельной работе.
4. **Устаревшие виды и мёртвый код.** `LegacyView` (`stores/ui.ts:16`: `connections`, `settings`,
   `diagnostics`), `features/files/FilesView.tsx` (`@deprecated`, никем не открывается),
   заглушки `DiagnosticsView` и `SettingsView` внутри главного окна держатся только ради тестов.
5. **Раскладка разбросана по 15+ ключам localStorage** (§3.3) и автосохранению workspace. Требование
   ТЗ §3 «сохранять раскладку» и §19 «workspace хранит размеры областей» требует единой модели.
6. **Несогласованные имена ключей.** `nx.sessionLogWarningAck` (`features/terminal/logging.ts:8`)
   остался от Nexus, все остальные ключи `jafari-terminal.*`.
7. **Жёсткие пороги и интервалы мониторинга** в UI (`features/metrics/chips.ts`, `store.ts:37`),
   а не в `Settings`. CLI и другие окна их не видят.
8. **`PaneSpec` закрыт двумя вариантами**, и `WorkspaceLayout::validate` отвергает любую версию,
   кроме `LAYOUT_VERSION == 1` (`workspaces.rs:168`). Неизвестный вариант панели (docker-exec,
   serial, rdp) делает весь workspace нечитаемым в старой сборке, а смена версии — нечитаемым
   в новой. Нужна терпимая десериализация (см. §3.4).
9. **Нет общего «исполнителя команд»** для Docker, мониторинга, сетевых инструментов и
   автоматизации. Каждый модуль рискует собрать свою обвязку над `exec`. Лучше одна абстракция
   `CommandTarget { Local | Ssh(profile/session) }` в `jafari-core` с лимитами времени и вывода,
   как в `hostprobe.rs`, и белым списком команд или явным согласием.
10. **Фикстуры в продуктовом дереве.** `features/sidebar/fixtures.ts` используется только тестами,
    но лежит в `src/features`. Это не ошибка, но вводит в заблуждение и противоречит требованию
    ТЗ §22 «без статических данных»; файл лучше перенести в `src/test/`.
11. **Окружение задано именами групп по умолчанию** (`migrations.rs:30-35`). Окружение — отдельное
    измерение (prod-сервер может лежать в группе «Databases»), его нельзя выводить из группы.
12. **Только один jump host** (`ssh_profiles.jump_profile_id`), в то время как OpenSSH-импорт
    встречает цепочки `ProxyJump a,b`. При импорте вторая ступень теряется.

---

## 3. Совместимость пользовательских данных

### 3.1 SQLite (`crates/jafari-storage/src/migrations.rs`)
Схема v1–v5: `settings`, `connection_groups`, `ssh_profiles`, `known_hosts`, `workspaces`, `tunnels`,
`snippets`, `connection_history`. Правила, которые нельзя нарушать:
- Выпущенные миграции **не редактировать**, только добавлять новые (комментарий в начале файла).
- `apply` отказывается открывать БД новее сборки (`migrations.rs:153-162`). Значит, любая v6+
  делает данные нечитаемыми для 0.1.0, откат версии невозможен. Перед миграцией нужно
  делать резервную копию файла `jafari-terminal.sqlite` → `*.v5.bak`.
- `PRAGMA foreign_keys = ON` (`lib.rs:149`) действует при открытии, а миграции идут в транзакции.
  Поэтому **пересоздавать таблицу через DROP/RENAME нельзя**: неявный `DELETE` при `DROP TABLE`
  сработает как `ON DELETE SET NULL/CASCADE` и обнулит `group_id` у профилей или удалит туннели.
  Допустимы только `ALTER TABLE … ADD COLUMN` и новые таблицы.
- Миграции должны держать **одна ветка и один агент на волну** (номер версии — общий ресурс).

Предлагаемая миграция **v6** (одним блоком):
```sql
-- Вложенные группы. Имя остаётся глобально уникальным: снять UNIQUE без пересоздания таблицы нельзя (см. выше).
ALTER TABLE connection_groups ADD COLUMN parent_id TEXT REFERENCES connection_groups(id) ON DELETE CASCADE;
-- Окружение и метка сервера.
ALTER TABLE ssh_profiles ADD COLUMN environment TEXT NOT NULL DEFAULT '' ; -- '', 'production', 'staging', 'development', 'testing', 'other'
ALTER TABLE ssh_profiles ADD COLUMN color TEXT;                           -- #rrggbb | NULL
ALTER TABLE ssh_profiles ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';      -- JSON, как snippets.tags
ALTER TABLE ssh_profiles ADD COLUMN template_id TEXT;                     -- ссылка на profile_templates (без FK: шаблон удаляется мягко)
ALTER TABLE ssh_profiles ADD COLUMN agent_forwarding INTEGER NOT NULL DEFAULT 0;
CREATE TABLE profile_templates (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  settings TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
-- Группы туннелей и журнал ошибок.
ALTER TABLE tunnels ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
CREATE TABLE tunnel_events (id TEXT PRIMARY KEY NOT NULL, tunnel_id TEXT NOT NULL REFERENCES tunnels(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, kind TEXT NOT NULL, code TEXT, message TEXT NOT NULL DEFAULT '') STRICT;
CREATE INDEX tunnel_events_tunnel ON tunnel_events(tunnel_id, at DESC);
-- Аудит критических действий (§16): только метаданные, без секретов и без вывода команд.
CREATE TABLE audit_log (id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '') STRICT;
CREATE INDEX audit_at ON audit_log(at DESC);
```
- **Окружение для существующих данных:** миграцией не заполнять. Если считать сервер в группе
  «Production» продовым автоматически, это будет ложное утверждение о данных пользователя.
  Вместо этого UI один раз предложит «Пометить серверы группы Production как production?».
- **Удаление группы с детьми.** Из-за `ON DELETE CASCADE` по `parent_id` удаление родителя
  сносит подгруппы, а их профили получают `group_id = NULL`. Диалог удаления должен это сказать.
- Протоколы §14 (RDP, VNC, Serial, Telnet, FTPS) — **отдельная таблица** `remote_profiles(id, kind,
  name, group_id, environment, config JSON, …)` в v7. `ssh_profiles` не трогается. Секреты
  хранятся только в keychain или vault по ключу `remote:<id>`, как сейчас SSH-пароли
  (флаг `password_saved`).

### 3.2 Settings (`crates/jafari-storage/src/settings.rs`)
Хранятся одной JSON-строкой. Неизвестные и отсутствующие поля откатываются к значениям по
умолчанию (`settings.rs:3`, `:278-315`), поэтому **добавлять поля безопасно**, если у каждого есть
`#[serde(default)]` и разумное значение по умолчанию. Нельзя переименовывать существующие поля
(`theme`, `uiDensity`, `windowChrome`, `terminal.*`, `sessionLogging.*`, `keybindings`) и
значения enum. Новые блоки выносить подструктурами: `monitoring { intervalSecs, thresholds }`,
`ai { enabled: false, provider, consent }`, `security { vaultAutoLockMins }`, `layout { … }`.
Все правки `Settings` и `validate()` — тоже горячая точка (§5).

### 3.3 localStorage (WebView, своё хранилище на каждый профиль ОС)
Ключи: `jafari-terminal.{theme, uiDensity, systemAccent, windowControls, sidebar.width,
sidebar.closedNodes, inspector, inspector.width, snippetsPane, statusBar.visible, statusbar.chips,
metrics.known, settings.pane, sftp.split, sftp.transfersOpen, table.<id>}` плюс устаревший
`nx.sessionLogWarningAck`. Правила:
- `theme`, `uiDensity`, `systemAccent` — кэш для отрисовки без мигания до загрузки настроек
  (`app/appearance.ts`). Источник истины — БД. Не ломать.
- Новая модель раскладки (§3 ТЗ) должна **читать старые ключи один раз** как начальные значения
  (ширина боковой панели и инспектора, `closedNodes`) и только потом писать новые.
- `table.<id>` — сортировка и колонки DataTable. При переименовании колонок старое значение
  должно молча игнорироваться (так уже устроено в `components/dataTable/model.ts:130`).
- `nx.sessionLogWarningAck` переносить в `jafari-terminal.sessionLogWarningAck` с чтением старого ключа.

### 3.4 Формат workspace (`workspaces.layout`, `LAYOUT_VERSION = 1`)
- Сейчас `validate` требует `version == 1` (`workspaces.rs:168`). **Не поднимать версию** ради
  новых полей. Новые поля вкладки или панели добавлять опциональными (`Option`, `#[serde(default)]`),
  как это уже сделано с `kind` для SFTP (`layout.ts:427-431`).
- **Новые типы панелей** (docker-exec, k8s-exec, serial, rdp, vnc, telnet) ломают старые сборки
  при чтении: serde не знает тег. Для v0.2 нужно:
  1) в новой сборке ввести вариант `PaneSpec::Unknown` (`#[serde(other)]` для enum с тегом) или
     десериализацию через `serde_json::Value` с откатом: неизвестная панель восстанавливается
     как пустая с подписью «Недоступно в этой версии», а не роняет весь workspace;
  2) сделать это **до** появления первых новых `PaneSpec`, отдельным коммитом.
- Расширения §19: `TabLayout.sftp { localPath, remotePath }`, `WorkspaceLayout.chrome { sidebarWidth,
  rightPanel, … }`, `selection`, `monitoring`, `tunnelIds: string[]`. Туннели в workspace
  **не запускаются сами**: при открытии показывается список «Запустить туннели?» (ТЗ §19).
- `auto_connect` (колонка) сохраняет текущий смысл. Команды при открытии workspace не
  выполняются никогда.

### 3.5 Прочее
- Ключи keychain и vault (`dev.jafari.terminal`, `jafari-terminal-data` в портативном режиме)
  не переименовывать. После переименования Nexus → Terminal миграции уже нет
  (`CHANGELOG`), второй разрыв недопустим.
- Формат логов сессий и их пути (`session/log.rs`) — их видят пользователи, менять только с ротацией.
- Протокол управляющего канала CLI (`crates/jafari-core/src/control.rs`, ADR-0010): `jafari`
  0.1 должен работать с desktop 0.2. Новые методы добавлять, старые не менять.

---

## 4. Внешние библиотеки для следующих волн

Действующая политика: ADR-0011 разрешает только пермиссивные лицензии. GPL, LGPL, AGPL и
**MPL-2.0 запрещены**, исключения возможны только отдельным ADR (см. ADR-0013 для транзитивных
CSS-крейтов). Её проверяют `deny.toml` и `scripts/check-js-licenses.mjs`. Лицензия продукта
не выбрана (решение отложено пользователем).

| Задача | Варианты | Лицензия | Рекомендация |
|---|---|---|---|
| RDP | **IronRDP** (Devolutions, Rust; клиент, графика, сборка в wasm) | MIT / Apache-2.0 | ✅ Брать. Клиент в core, кадры через Tauri channel на `<canvas>`. FreeRDP (Apache-2.0, C) — запасной вариант, тяжёлая кроссплатформенная сборка |
| VNC | `vnc-rs` (Rust-клиент RFB); noVNC (JS) | MIT / Apache-2.0; noVNC — **MPL-2.0** | `vnc-rs` в core и рендер на canvas. noVNC только через ADR-исключение для MPL (это file-level copyleft, совместим с закрытым кодом при неизменённых файлах) |
| Serial / COM | `serialport` (serialport-rs); `tokio-serial` | **MPL-2.0**; tokio-serial MIT (но зависит от serialport) | Нужен ADR-исключение для MPL-2.0 (как ADR-0013). Пермиссивной альтернативы на трёх ОС уровня serialport нет |
| Telnet | `libtelnet-rs` или своя реализация (RFC 854/855, малый объём) | MIT | Своя или libtelnet-rs. Обязательно предупреждение «трафик не шифруется» (ТЗ §14) |
| MOSH | mosh (C++) | **GPL-3.0** | ❌ Не встраивать. Запускать установленный в системе `mosh` через локальный PTY (отдельная программа, лицензия не затрагивается), «нет mosh» — понятная ошибка. На Windows нативного клиента нет |
| X11 Forwarding | russh (канал `x11`) + локальный X-сервер | — ; VcXsrv/Xming — GPL-like | Включать, если есть `DISPLAY` (Linux), XQuartz (macOS) или установленный пользователем X-сервер (Windows). X-сервер **не поставлять** |
| FTPS | `suppaftp` (feature rustls) | MIT / Apache-2.0 | ✅ |
| Kubernetes | **kube-rs** + k8s-openapi; либо `kubectl` через SSH exec | Apache-2.0 | kube-rs локально по kubeconfig: RBAC соблюдается автоматически (ходим с правами пользователя), exec-плагины аутентификации поддерживаются, есть logs/exec/port-forward (feature `ws`). `kubectl` через SSH — опция для кластеров, доступных только с бастиона |
| Docker | CLI через SSH `exec` (`docker … --format '{{json .}}'`); `bollard` (Docker API) | — ; bollard Apache-2.0 | 🔵 Волна 1: CLI через exec-канал. Не нужны лишние порты и сокеты, ключ хоста уже проверен, поведение одинаково локально и удалённо. `bollard` — опция для локального демона |
| Редактор кода | **CodeMirror 6** (+ `@codemirror/lang-json/-yaml/-xml/-sql`, legacy-modes shell/nginx/properties); Monaco | MIT; Monaco MIT | ✅ CM6: модульный, ~150–300 КБ против 3–5 МБ у Monaco, работает в WebKitGTK |
| DNS | `hickory-resolver` | MIT / Apache-2.0 | ✅ |
| HTTP(S) / TLS-цепочка | `reqwest` (уже в Cargo.lock 0.13.5), `rustls` + `x509-parser` | MIT / Apache-2.0 | ✅ Проверку сертификатов **не отключать** (ТЗ §16). Цепочку и даты показывать в отчёте |
| Ping | `surge-ping`; системный `ping` | MIT | ICMP-сокеты требуют прав (Linux: `ping_group_range`; macOS DGRAM есть). Надёжнее системный `ping` / `traceroute` / `tracert` с разбором вывода, локально и через `exec` |
| Traceroute | системные `traceroute` / `tracert` / `mtr` | — | Как ping. Своя реализация на raw-сокетах требует root, отказаться |
| Whois | свой клиент TCP/43 с переходом по IANA (`whois.iana.org`) | — | Протокол тривиален, отдельная зависимость не нужна |
| Генерация SSH-ключей | `ssh-key` 0.7 (уже транзитивно через russh) | Apache-2.0 / MIT | ✅ Ed25519 и RSA, шифрование OpenSSH bcrypt-pbkdf |
| Виртуализация списков | `@tanstack/react-virtual` | MIT | ✅ Для DataTable, логов, файлов, процессов |
| Графики мониторинга | собственные `Sparkline.tsx`; библиотека пользователя Jafari Charts | — | Начать со своего canvas или SVG. Jafari Charts — отдельное решение владельца |
| Подписанные обновления | `tauri-plugin-updater` (minisign) | MIT / Apache-2.0 | Заблокировано ADR-0016: нужен ключ подписи и хостинг. Решает владелец |
| AI | HTTP к провайдеру (Anthropic API и др.) через `reqwest` | — | Выключено по умолчанию, согласие на каждую отправку, `redact` и `scrub` перед отправкой, никаких инструментов исполнения |

---

## 5. План волн 2–4

### 5.1 Горячие точки (файлы, которые трогает каждый модуль)
| Файл | Почему конфликт | Правило |
|---|---|---|
| `apps/desktop/src/stores/ui.ts:9` (`View`) | Каждый раздел добавляет вид | Свою строку добавляет один агент на модуль. Интегратор склеивает |
| `apps/desktop/src/app/App.tsx:225-231` | switch видов | Заменить на реестр модулей (5.2), после этого файл не трогать |
| `features/sidebar/tree.ts` + навигация | Пункты меню | 🔵 Волна 1 переписывает навигацию: модули в ней **не правят** дерево, только регистрируются |
| `apps/desktop/src/ipc/api.ts` | Методы IPC | Каждый модуль добавляет свой `ipc/<module>.ts` и реэкспортирует его одной строкой |
| `src-tauri/src/commands.rs`, `command_names.rs`, `lib.rs` (`generate_handler!`) | Регистрация команд | Свой `src-tauri/src/commands/<module>.rs` + одна строка в списке. Порядок в `COMMANDS` — по модулям, блоками |
| `packages/shared-types/src/{index,commands}.ts` | Генерируются `cargo test` | Не править руками. Конфликт решается перегенерацией после слияния |
| `crates/jafari-storage/src/settings.rs` | Поля Settings | Подструктура на модуль (`monitoring`, `ai`, …), правки только внутри неё |
| `crates/jafari-storage/src/migrations.rs` | Номер версии | **Один владелец на волну.** Миграции волны собираются в один блок vN |
| `app/actions.ts`, `menuModel.ts`, `shortcuts.ts` | Команды, меню, хоткеи | Регистрация через массивы модулей. Хоткеи новых модулей по умолчанию без сочетаний |
| `crates/jafari-core/src/core.rs` | Фасад Core | Новый менеджер — поле `Core` и свой файл. В `core.rs` минимум строк |

### 5.2 Контракт регистрации модуля (ввести в начале волны 2)
```ts
// apps/desktop/src/modules/registry.ts
export interface AppModule {
  id: string;                       // 'docker' — это же View id
  title: string; icon: LucideIcon;
  nav: { section: 'workspace' | 'infrastructure' | 'tools' | 'system'; order: number };
  available: () => boolean | Promise<boolean>; // «не показывать неработающие разделы» (ТЗ §5, §22)
  View: React.LazyExoticComponent<React.ComponentType>;   // ленивый чанк (ТЗ §20)
  RightPanel?: React.LazyExoticComponent<React.ComponentType>;
  actions?: ActionDef[];            // палитра, меню, панель инструментов
}
```
- `View` в `stores/ui.ts` становится `CoreView | AppModule['id']`. `App.tsx` и навигация
  рисуют модули из реестра. Модуль = папка `features/<id>/` + запись в реестре.
- Rust: модуль = `crates/jafari-<id>` (или `jafari-core/src/<id>/`) + `src-tauri/src/commands/<id>.rs`
  с макросом-списком, который подключается в `command_names.rs` и `lib.rs` одной строкой.
- Выполнение на сервере — только через общий `CommandTarget` (§2 п. 9) с лимитами времени и
  вывода. Разрушительные действия проходят через `danger`-подобную оценку и диалог
  подтверждения со списком целей.

### 5.3 Волны
**Волна 1 (🔵 в работе):** оболочка, дизайн-система, навигация, Dashboard; сетевые инструменты;
мониторинг; Docker; файловый менеджер; этот анализ. По итогам интегратор сливает ветки в
`modernize/v0.2` и проверяет сборку целиком.

**Волна 2 — фундамент данных и безопасность** (сначала последовательно 2.0, потом параллельно):
- 2.0 *(один агент, блокирует остальных)*: реестр модулей (5.2), разбиение `commands.rs` на модули,
  терпимый `PaneSpec` (§3.4), общий `CommandTarget`, единая модель раскладки с переносом
  старых ключей localStorage.
- 2.1 Менеджер серверов §9 + миграция v6 (владелец миграции): вложенные группы, теги, окружения,
  цвет, шаблоны, массовое редактирование, импорт и экспорт без секретов, предупреждения Production.
- 2.2 Security Center §16: SSH-ключи (генерация `ssh-key`), автоблокировка vault, аудит
  (таблица из v6 — согласовать с 2.1), безопасный экспорт.
- 2.3 Терминал §7: цветовые схемы, подсветка шаблонов, agent forwarding (колонка из v6),
  цепочка jump host, разделение влево и вверх.
- 2.4 Туннели §15: группы, журнал событий (`tunnel_events` из v6), схема маршрута.
- Параллелятся 2.2–2.4 при условии, что 2.1 первым вливает v6. Альтернатива: 2.1 сразу публикует
  только миграцию отдельным коммитом, а остальные ребейзятся на него.

**Волна 3 — инфраструктура и автоматизация** (параллельно, у каждого свой модуль):
- 3.1 Kubernetes §12 (kube-rs, kubeconfig, контексты, logs, exec, port-forward, YAML).
- 3.2 Автоматизация §17: сценарии, выполнение на N серверах с лимитом параллельности, предпросмотр,
  отчёты, расписание (планировщик в core, опасные шаги подтверждаются со списком серверов).
- 3.3 Workspace §19: SFTP-пути, chrome, выбор, мониторинг, туннели (без автозапуска).
- 3.4 Производительность §20: виртуализация DataTable, ленивые модули, метрика задержки
  «клавиша → кадр», soak-тесты (длинные прогоны пользователь отложил, запускать только с его согласия).
- 3.5 Базы данных (ТЗ §5, раздел «Инфраструктура»). В ТЗ нет отдельной спецификации, сначала
  описать объём: по умолчанию подключения к БД через туннели плюс сохранённые профили.

**Волна 4 — протоколы и AI** (параллельно; лицензионные решения до старта):
- 4.0 ADR: исключение MPL-2.0 для `serialport` (и noVNC, если его выберут), отказ от встраивания
  MOSH (GPL), границы продукта v0.2, AI-политика.
- 4.1 RDP (IronRDP) и VNC (vnc-rs) — отдельные `PaneSpec`, рендер на canvas.
- 4.2 Serial, Telnet, MOSH (системный), FTPS (suppaftp), X11 forwarding.
- 4.3 Jafari AI Assistant §18: выключен по умолчанию, согласие, redaction, только советы
  (никаких действий без явного нажатия пользователя).
- 4.4 Обновления §16: `tauri-plugin-updater`, после решения о ключе подписи и хостинге (ADR-0016).
- 4.5 Кроссплатформенная приёмка §21: сборки на Windows и macOS в CI, ручной чек-лист
  `docs/testing/DESKTOP_UX_CHECKLIST.md`, сравнение с MobaXterm на Windows-стенде.

### 5.4 Порядок проверки после каждой волны
1. `cargo test` (перегенерирует `shared-types`), `cargo clippy`, `cargo deny`, `scripts/check-js-licenses.mjs`.
2. `pnpm -r typecheck lint test`, Playwright e2e (`pnpm --filter @jafari-terminal/desktop e2e`).
3. OpenSSH-стенд (`scripts/test-ssh-openssh.sh`) для SSH, SFTP, туннелей, exec-модулей.
4. Миграции: тест «v5 БД с данными → v6», что профили, группы и туннели не потеряли связей
   (из-за FK-ловушки §3.1).
5. Проверка, что в UI не видно неработающих модулей (`available()`), что ошибки показываются
   пользователю, а не глотаются.

---

## 6. Топ-риски

1. **Потеря связей при миграции.** `foreign_keys=ON` и пересоздание таблиц обнулят `group_id`
   или удалят туннели. Решение: только `ADD COLUMN` и новые таблицы, тест миграции на реальной
   v5-базе, резервная копия перед v6.
2. **Workspace перестанут открываться** после появления новых типов панелей (строгий serde и
   `version == 1`). Решение: терпимый `PaneSpec` до первых новых панелей.
3. **Конфликты параллельных веток** в `commands.rs`, `command_names.rs`, `api.ts`, `ui.ts`, `Settings`,
   `migrations.rs`. Решение: шаг 2.0 (реестр и разбиение) и один владелец миграций на волну.
4. **Лицензии.** serialport и noVNC (MPL-2.0), mosh и X-серверы (GPL) нарушают ADR-0011 без
   отдельного решения. Лицензия продукта ещё не выбрана.
5. **Объём и проверяемость.** ТЗ тянет на месяцы. Ручной проверки на Windows и macOS не было,
   длинные прогоны отложены. Есть риск «фиктивных функций» (ТЗ §22), если модули будут
   показываться до реальной проверки на живых серверах. Решение: флаг `available()` и
   e2e-плюс-OpenSSH-стенд для каждого модуля.
