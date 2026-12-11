# Jafari Terminal --- спецификация и промпты для Claude Code

Версия 1.2 (2026-12-09). Продукт без ИИ. Desktop + CLI. Целевые ОС: Windows, Linux,
macOS.

> **Изменение 1.2 (2026-12-09, ADR-0041).** Продукт получил два режима. **Личный режим** ---
> как в версии 1.1: без аккаунта, полностью локально. **Командный режим** --- необязательный:
> вход в пространство команды, доступ к серверам по коротким SSH-сертификатам; данные команды
> лежат на Team Server самой компании (self-hosted), не на серверах Jafari. Утверждения ниже
> «без аккаунтов» и «не включать team collaboration» относятся к версии 1.1 и к личному
> режиму. Описание командного режима --- `docs/teams/`.

## 1. Видение

Jafari Terminal --- полноценная локальная платформа управления IT-инфраструктурой для управления
локальными терминалами, SSH-серверами, SFTP, SSH-туннелями и множеством
рабочих сессий. Цель --- современный, быстрый, безопасный и экономный по
ресурсам инструмент, а не копия MobaXterm.

Принципы: 1. Минимальные RAM и CPU. 2. Быстрый запуск и переключение
сессий. 3. Надёжное управление SSH и восстановление после ошибок. 4.
Безопасное хранение секретов и обязательная проверка SSH host keys. 5.
Keyboard-first: горячие клавиши, Command Palette, CLI. 6.
Кроссплатформенность. 7. Local-first: без обязательной регистрации и
облака; аккаунт --- только в необязательном командном режиме, на сервере
самой компании (с версии 1.2). 8. Модульная архитектура и тестирование
каждого модуля.

Не включать в первую версию: AI, cloud sync, обязательные аккаунты,
браузер, RDP/VNC, X11 server, Kubernetes/Docker dashboard, мониторинг,
plugin marketplace и визуальный конструктор автоматизаций. Командная
работа с версии 1.2 входит в первую версию как необязательный командный
режим (ADR-0041); в версии 1.1 аккаунты и team collaboration были
исключены целиком.

## 2. Полный список функций

1.  **SSH Manager** --- профили Host/IP, Port, Username, password/key
    authentication, SSH Agent, passphrase, Proxy/Jump Host, timeout,
    keep-alive, terminal type, группы, теги, избранное, импорт
    `~/.ssh/config`.
2.  **SSH Host Verification** --- сохранение fingerprint, предупреждение
    о неизвестном или изменившемся ключе. Не принимать новый ключ
    автоматически.
3.  **Local Terminal** --- системные оболочки PowerShell, CMD, Bash, Zsh
    и другие доступные в ОС; PTY, UTF-8, ANSI/VT, resize, clipboard,
    scrollback, поиск, корректное завершение процессов.
4.  **Multi-Tab Terminal** --- независимые сессии во вкладках,
    переименование, закрепление, перетаскивание, цветовые метки, быстрое
    переключение.
5.  **Split Terminal** --- горизонтальное/вертикальное разделение,
    несколько панелей, изменение размеров, перемещение сессий,
    сохранение layout.
6.  **Session Manager** --- единый жизненный цикл сессий,
    connect/disconnect/reconnect, таймауты, ошибки, управление ресурсами
    и события для UI. Состояния: Idle, Connecting, Connected,
    Reconnecting, Disconnected, Error, Closing.
7.  **Workspace** --- сохранение вкладок, серверов, расположения
    панелей, размеров, активной вкладки и настроек запуска;
    восстановление после перезапуска. Автоподключение только по явному
    выбору пользователя.
8.  **SFTP File Manager** --- двухпанельный Local/Remote менеджер,
    навигация, upload/download, drag & drop,
    создание/удаление/переименование, метаданные, права доступа.
9.  **File Transfer Queue** --- очередь, progress, cancel, retry,
    несколько передач с ограничением concurrency, обработка конфликтов
    имён и обрывов сети. Большие файлы передавать потоково, не загружать
    целиком в RAM.
10. **SSH Tunnels** --- Local Forwarding, Remote Forwarding, Dynamic
    SOCKS, профили, запуск/остановка, проверка порта, статус, привязка к
    SSH-профилю.
11. **Connection Groups** --- Production, Development, Testing,
    Personal, Databases и пользовательские группы; цвет, иконка,
    описание, сортировка.
12. **Command Palette** --- быстрый поиск и запуск команд: подключение,
    терминал, SFTP, split, Workspace, поиск, туннели, настройки,
    отключение.
13. **Snippets** --- библиотека команд с названием, описанием,
    категориями, тегами, переменными, избранным, импортом/экспортом.
    Опасные команды не выполнять без подтверждения.
14. **Broadcast Mode** --- отправка ввода в выбранные сессии. Выключен
    по умолчанию; явный выбор сессий, заметный индикатор и
    подтверждение.
15. **Terminal Search** --- поиск в scrollback, подсветка,
    next/previous, очистка; regex --- только после безопасной
    реализации.
16. **Session Logging** --- запись по сессиям, экспорт, ротация,
    ограничение размера. Выключено по умолчанию; не записывать
    credentials и предупреждать о чувствительных данных.
17. **Connection History** --- последние подключения, время,
    продолжительность, статус и повторное подключение. Не сохранять
    пароли.
18. **SSH Key Manager** --- обнаружение и импорт ключей, метаданные,
    привязка к профилям, SSH Agent, защищённая обработка passphrase.
19. **Security System** --- Windows Credential Manager, macOS Keychain,
    Linux Secret Service при наличии; защита IPC, валидация параметров,
    защита путей, command injection и секретов в логах.
20. **CLI** --- `jafari --help`, `--version`, `list`, `connect`,
    `sessions`, `workspace open`, `tunnel start/stop`. Общий Core с
    Desktop, понятные exit codes. Не передавать пароли аргументами
    командной строки.
21. **Portable Mode** --- запуск без установки, отдельный каталог
    конфигурации, проверка прав, безопасное хранение секретов.
22. **Customization** --- темы, шрифты, цвета вкладок, горячие клавиши,
    scrollback, настройки поведения, SFTP и логирования.
23. **Performance Engine** --- async I/O, ограничение буферов,
    backpressure, пакетная обработка вывода, отсутствие лишнего polling,
    очистка ресурсов и профилирование.
24. **Session Restore** --- восстановление метаданных вкладок и layout.
    SSH-соединение восстанавливать автоматически только по настройке. Не
    обещать восстановление удалённого shell-процесса после обрыва без
    серверных средств вроде tmux.
25. **Cross-platform** --- Windows, Linux, macOS; проверять PTY,
    keychain, пути, shell discovery, сборку и горячие клавиши на каждой
    ОС.
26. **Diagnostics** --- диагностика DNS/TCP/SSH, ошибок авторизации,
    host key, туннелей и локальных компонентов; экспорт отчёта с
    удалением секретов.

## 3. Стек

-   Desktop: Tauri 2.
-   Core: Rust.
-   UI: React + TypeScript.
-   Styling: Tailwind CSS, собственный Design System.
-   Terminal renderer: xterm.js.
-   PTY/process: Rust PTY implementation.
-   Async runtime: Tokio.
-   SSH/SFTP: проверенная Rust SSH-библиотека.
-   Database: SQLite, SQLx или rusqlite.
-   Serialization: Serde.
-   Logging: tracing.
-   Frontend state: Zustand.
-   Build: Cargo + Tauri.
-   Tests: Rust tests, Vitest, Playwright, integration и performance
    tests.

Перед выбором SSH-библиотеки проверить лицензию, поддержку, SSH Agent,
host-key verification, SFTP, forwarding, алгоритмы и
кроссплатформенность. Не писать собственный SSH-протокол или terminal
renderer без объективной причины.

## 4. Архитектура

``` text
Desktop UI (React)
  └── typed Tauri commands/events
       └── Application Core (Rust)
            ├── Session Manager
            ├── Workspace Manager
            ├── Profile Manager
            ├── Event System
            └── Lifecycle Manager
                 ├── SSH Engine
                 ├── SFTP Engine
                 ├── Terminal/PTY Engine
                 ├── Tunnel Engine
                 ├── Security Engine
                 └── Storage Engine
                      └── OS: processes, network, filesystem, keychain
CLI ────────────────┘ (использует тот же Core)
```

UI не управляет SSH-сокетами, секретами и процессами напрямую. Все
операции идут через Core и типизированный IPC.

## 5. Структура репозитория

``` text
jafari-terminal/
├── apps/
│   ├── desktop/
│   │   ├── src/
│   │   │   ├── app/
│   │   │   ├── components/
│   │   │   ├── layouts/
│   │   │   ├── features/
│   │   │   │   ├── connections/
│   │   │   │   ├── terminal/
│   │   │   │   ├── workspaces/
│   │   │   │   ├── sftp/
│   │   │   │   ├── tunnels/
│   │   │   │   ├── snippets/
│   │   │   │   ├── history/
│   │   │   │   └── settings/
│   │   │   ├── hooks/
│   │   │   ├── stores/
│   │   │   └── styles/
│   │   └── src-tauri/
│   └── cli/
├── crates/
│   ├── jafari-core/
│   ├── jafari-session/
│   ├── jafari-ssh/
│   ├── jafari-sftp/
│   ├── jafari-terminal/
│   ├── jafari-pty/
│   ├── jafari-tunnels/
│   ├── jafari-storage/
│   ├── jafari-security/
│   ├── jafari-config/
│   ├── jafari-logging/
│   └── jafari-cli-core/
├── packages/
│   ├── ui/
│   ├── terminal-components/
│   ├── shared-types/
│   └── design-system/
├── tests/
│   ├── integration/
│   ├── performance/
│   ├── security/
│   └── fixtures/
├── docs/
│   ├── architecture/
│   ├── security/
│   ├── development/
│   └── testing/
├── scripts/
├── Cargo.toml
└── package.json
```

Это целевая структура. Не создавать пустые модули заранее --- добавлять
по мере реализации.

## 6. Performance targets

Это предварительные цели, которые нужно измерять, а не обещания: - Cold
startup: ориентир до 2 секунд на целевом ПК. - Idle RAM: стремиться к
100 MB или ниже. - 10 SSH-сессий: ориентир 250--350 MB. - Idle CPU:
минимальная нагрузка. - Стресс-тест: 30--50 сессий.

Каждый benchmark должен фиксировать ОС, CPU/RAM, количество сессий,
нагрузку, scrollback, SFTP, среднее и пиковое потребление. Не заявлять
достижение цели без воспроизводимого теста.

## 7. Roadmap и тестирование

### Phase 0 --- Repository Audit & Technical Design

Аудит репозитория, toolchain, версий, лицензий, SSH/SFTP библиотек и
архитектурных рисков. Создать: - `docs/architecture/OVERVIEW.md` -
`docs/architecture/ADR/` - `docs/development/TOOLCHAIN.md` -
`docs/security/THREAT_MODEL.md` - `docs/testing/TEST_STRATEGY.md`

Тесты: проверка toolchain, совместимости, минимального прототипа и
лицензий.

### Phase 1 --- Core Foundation

Настроить Rust workspace, Tauri, React, TypeScript, SQLite, Application
Core, typed IPC, события, ошибки, логирование, CI.

Тесты: build, запуск, SQLite CRUD, IPC round-trip, unit tests, frontend
tests, lint, typecheck.

### Phase 2 --- Local Terminal

PTY, shell discovery, xterm.js, input/output, resize, UTF-8, ANSI/VT,
clipboard, scrollback, завершение процессов.

Тесты: PowerShell/CMD, Bash/Zsh где доступны, Unicode, большой вывод,
resize, Ctrl+C, закрытие процесса, отсутствие зависших процессов и
неограниченного роста памяти.

### Phase 3 --- SSH Engine

Profiles, password/key auth, SSH Agent, host key verification,
keep-alive, timeout, session lifecycle, reconnect.

Тесты: успешное соединение, неверный пароль/ключ, неизвестный и
изменившийся fingerprint, недоступный сервер, timeout, обрыв сети,
reconnect, cleanup. Использовать локальный тестовый SSH-сервер, не
production credentials.

### Phase 4 --- Multi-session & Workspace

Tabs, split panes, Session Manager, groups, favorites, сохранение и
восстановление Workspace.

Тесты: 1/5/10/30 сессий, независимость ввода/вывода, перемещение
вкладок, split, restore, закрытие и отсутствие утечек. Не заявлять
поддержку количества сессий без теста.

### Phase 5 --- SFTP

Local/Remote browser, upload/download, drag & drop, queue, progress,
cancel/retry, file operations, permissions.

Тесты: малые и большие файлы, несколько передач, обрыв, отмена, retry,
конфликты, отсутствие прав, Unicode, некорректные пути и symlinks.

### Phase 6 --- SSH Tunnels

Local/Remote/SOCKS forwarding, profiles, start/stop, port conflict,
интеграция с SSH.

Тесты: доступ через туннель, занятый порт, неверная конфигурация, разрыв
SSH, stop/restart, закрытие приложения, отсутствие оставшихся портов.

### Phase 7 --- Productivity

Command Palette, Snippets, Broadcast, Search, Logging, History, Hotkeys.

Тесты: команды реально работают; broadcast только в выбранные сессии и
выключен по умолчанию; опасные snippets требуют подтверждения; logging
не пишет секреты и ограничен по размеру.

### Phase 8 --- Security & Performance Hardening

Аудит IPC, SSH, секретов, путей, command injection, логирования и
зависимостей. Профилирование запуска, idle, 1/5/10/30 сессий,
интенсивного вывода, SFTP и длительной работы.

Тесты: стресс, сетевые сбои, повторные подключения, очистка ресурсов,
поиск секретов в логах и конфигурациях. Сначала измерить, затем
оптимизировать, затем повторить benchmark.

### Phase 9 --- CLI

CLI binary на общем Core;
help/version/list/connect/sessions/workspace/tunnel; exit codes и
документация.

Тесты: команды, некорректные аргументы, отсутствующие профили, ошибки
подключения, credentials safety и целевые ОС.

### Phase 10 --- Portable & Release

Portable mode, installers, OS builds, versioning, update strategy,
документация.

Тесты: чистая установка, первый запуск, обновление, удаление, portable,
конфигурации, секреты, CLI, Windows/Linux/macOS.

## 8. Общие правила Claude Code

1.  Сначала изучи репозиторий, не переписывай его вслепую.
2.  Работай только над одним этапом за раз.
3.  Перед реализацией составь план и укажи затрагиваемые модули.
4.  Не удаляй существующий код без обоснования.
5.  Не создавай фиктивные кнопки, заглушки и неработающие функции.
6.  Не оставляй TODO вместо обязательной функциональности этапа.
7.  Не отключай security checks ради удобства тестов.
8.  Не храни секреты открытым текстом.
9.  Не добавляй AI, cloud sync или обязательные аккаунты.
10. Не добавляй тяжёлые зависимости без обоснования.
11. Проверяй лицензии библиотек.
12. Не дублируй бизнес-логику Desktop и CLI.
13. Для каждой функции пиши тесты.
14. Запускай format, lint, typecheck, unit/integration tests и build.
15. Не заявляй, что тест прошёл, если он не запускался.
16. Если тест невозможно запустить --- укажи причину и команду.
17. Не переходи к следующему этапу при проваленных обязательных тестах.
18. Обновляй документацию и ADR.
19. В конце этапа сообщай: сделанное, изменённые файлы, команды тестов,
    результаты, проблемы, ограничения и следующий шаг.

## 9. Главный промпт для Claude Code

Запусти Claude Code в корневой папке проекта и вставь:

``` text
Ты — Senior Software Architect и Senior Rust/Desktop Engineer.
Разработай Jafari Terminal согласно файлу JAFARI_TERMINAL_SPEC_AND_CLAUDE_PROMPTS.md.

Это лёгкое кроссплатформенное desktop-приложение для локальных
терминалов, SSH, SFTP, SSH tunnels, управления серверами и Workspace.

КРИТИЧЕСКИЕ ТРЕБОВАНИЯ:
- Никакого AI и AI-интеграций.
- Никакой обязательной регистрации или облака.
- Стек: Tauri 2, Rust, React, TypeScript, xterm.js, SQLite.
- Один общий Rust Core для Desktop и CLI.
- Обязательная SSH host key verification.
- Секреты не хранить открытым текстом.
- Производительность и малое потребление RAM/CPU — приоритет.
- Не создавать собственный SSH-протокол или terminal renderer без причины.
- Не создавать фиктивные кнопки и заглушки.

ПРАВИЛА:
1. Сначала прочитай JAFARI_TERMINAL_SPEC_AND_CLAUDE_PROMPTS.md.
2. Изучи существующий репозиторий и его состояние.
3. Не удаляй и не переписывай существующий код без обоснования.
4. Начни с Phase 0 — Repository Audit & Technical Design.
5. Перед работой составь план текущего этапа.
6. Реализуй только текущий этап.
7. Запусти format, lint, typecheck, unit tests, integration tests
   и production build, где применимо.
8. Исправь ошибки до завершения этапа.
9. Обнови документацию.
10. Не начинай следующий этап автоматически.

ОТЧЁТ ПОСЛЕ КАЖДОГО ЭТАПА:
- Что реализовано.
- Архитектурные решения.
- Созданные и изменённые файлы.
- Команды тестирования и фактические результаты.
- Обнаруженные проблемы.
- Известные ограничения.
- Что осталось сделать.
- Готов ли этап к приёмке.

Если есть неоднозначность — задай конкретный вопрос.
Если решение невозможно — объясни почему и предложи альтернативу.
Сейчас выполни только Phase 0. Не переходи к Phase 1 без моей команды.
```

## 10. Промпты для каждого этапа

### Phase 0 --- Audit

``` text
Выполни Phase 0. Изучи репозиторий, версии инструментов,
зависимости, лицензии и кроссплатформенные ограничения.
Проверь SSH/SFTP библиотеки: поддержку SSH Agent, host key verification,
SFTP, forwarding, алгоритмов, Windows/Linux/macOS и лицензию.
Создай OVERVIEW.md, ADR, TOOLCHAIN.md, THREAT_MODEL.md,
TEST_STRATEGY.md в docs.
Не реализуй продуктовые функции.
Проверь toolchain и минимальный прототип. Дай отчёт и остановись.
```

### Phase 1 --- Foundation

``` text
Реализуй Phase 1: Rust workspace, Tauri 2, React, TypeScript, SQLite,
Application Core, typed IPC, события, обработку ошибок, tracing и CI.
Создай базовый desktop shell. Не реализуй SSH и терминал.
Добавь SQLite CRUD, IPC, Rust и frontend tests.
Запусти format, lint, typecheck, tests и production build.
Исправь ошибки, обнови docs, дай отчёт и остановись.
```

### Phase 2 --- Local Terminal

``` text
Реализуй Phase 2: Rust PTY backend и xterm.js.
Добавь shell discovery, input/output, resize, UTF-8, ANSI/VT,
clipboard, ограниченный scrollback и корректное завершение процессов.
Проверь PowerShell/CMD на Windows и Bash/Zsh там, где доступны;
Unicode, большой вывод, resize, Ctrl+C, закрытие процессов,
отсутствие зависших процессов и неограниченного роста RAM.
Добавь автоматические и ручные тесты. Исправь ошибки и остановись.
```

### Phase 3 --- SSH

``` text
Реализуй Phase 3 на выбранной в Phase 0 SSH-библиотеке.
Добавь profiles, password/key auth, SSH Agent, host key verification,
keep-alive, timeout, session lifecycle и reconnect.
Не отключай проверку host keys. Не сохраняй секреты открыто.
Протестируй успешное подключение, неверные credentials, неизвестный
и изменённый fingerprint, timeout, недоступный сервер, обрыв сети,
reconnect и cleanup. Используй локальный тестовый SSH server.
Запусти тесты, дай отчёт и остановись.
```

### Phase 4 --- Multi-session

``` text
Реализуй Phase 4: tabs, split panes, Session Manager, groups,
favorites, Workspace save/restore и cleanup.
Проверь 1/5/10/30 сессий, независимость потоков, переключение,
перемещение вкладок, split, восстановление после перезапуска,
закрытие и отсутствие утечек.
Не заявляй количество сессий без тестового результата.
Запусти тесты, дай отчёт и остановись.
```

### Phase 5 --- SFTP

``` text
Реализуй Phase 5: двухпанельный Local/Remote SFTP manager,
upload/download, drag & drop, очередь, progress, cancel, retry,
rename, delete, mkdir и метаданные.
Большие файлы передавай потоково. Безопасно обрабатывай пути,
symlinks, Unicode, permissions и конфликты имён.
Проверь большие/маленькие файлы, обрыв, отмену, retry, ошибки
доступа и некорректные пути. Дай отчёт и остановись.
```

### Phase 6 --- Tunnels

``` text
Реализуй Phase 6: local forwarding, remote forwarding, SOCKS,
Tunnel Manager, profiles, start/stop, port conflict и связь с SSH.
Проверь доступ через туннель, занятый порт, неверную конфигурацию,
обрыв SSH, stop/restart и отсутствие оставшихся слушающих портов.
Добавь integration tests, дай отчёт и остановись.
```

### Phase 7 --- Productivity

``` text
Реализуй Phase 7: Command Palette, Snippets, Broadcast Mode,
Terminal Search, Session Logging, Connection History и Hotkeys.
Broadcast выключен по умолчанию, только для явно выбранных сессий,
с заметным индикатором и подтверждением. Опасные snippets требуют
подтверждения. Logging выключен по умолчанию и не пишет credentials.
Проверь каждую функцию тестами, обнови docs, дай отчёт и остановись.
```

### Phase 8 --- Hardening

``` text
Реализуй Phase 8: security audit и performance hardening.
Проверь IPC, host keys, secrets, paths, command injection, logs,
dependencies и cleanup. Измерь cold startup, idle RAM/CPU,
1/5/10/30 sessions, интенсивный вывод, SFTP и длительную работу.
Сначала измеряй, затем оптимизируй, затем повторяй benchmark.
Сохрани условия и результаты в docs. Дай отчёт и остановись.
```

### Phase 9 --- CLI

``` text
Реализуй Phase 9: CLI на общем Jafari Core без дублирования логики.
Добавь help, version, list, connect, sessions, workspace open,
tunnel start/stop, exit codes и документацию.
Не принимай пароль через аргументы командной строки.
Проверь ошибки аргументов, отсутствующие профили, подключения
и работу на целевых ОС. Дай отчёт и остановись.
```

### Phase 10 --- Release

``` text
Реализуй Phase 10: portable mode, installers, OS builds,
versioning, update strategy и release documentation.
Проверь чистую установку, первый запуск, обновление, удаление,
portable, конфигурации, секреты, CLI и Windows/Linux/macOS.
Подготовь README, INSTALLATION, USER_GUIDE, TROUBLESHOOTING
и RELEASE_CHECKLIST. Не публикуй ничего без моего разрешения.
Дай итоговый отчёт и остановись.
```

## 11. Definition of Done

Этап завершён, только если: - Функция реально работает, а не
имитируется. - Есть автоматические тесты. - Все обязательные тесты
проходят. - Нет критических ошибок сборки и безопасности. - Документация
обновлена. - Известные ограничения перечислены. - Benchmark записан,
если этап затрагивает производительность. - Пользователь получил отчёт с
фактическими результатами.

## 12. Бренд и позиционирование

**JAFARI TERMINAL**  
**Infrastructure Management Platform**  
*One Platform. Total Infrastructure Control.*

Jafari Terminal — основной бренд полноценной платформы управления
IT-инфраструктурой. Продукт не должен позиционироваться только как SSH-
или terminal-клиент: терминал — один из ключевых модулей платформы.

### Архитектура названий продукта

- **Jafari Terminal** — основной продукт и бренд платформы.
- **Jafari Terminal Desktop** — графическое desktop-приложение.
- **Jafari Terminal CLI** — командный интерфейс.
- **Jafari Terminal Core** — общее системное ядро, используемое Desktop и CLI.
- **Jafari Terminal** — модуль локальных и удалённых терминальных сессий.
- **Jafari Terminal Connect** — модуль управления подключениями и SSH-профилями.
- **Jafari Terminal Transfer** — модуль SFTP и файловых передач.

Это продуктовая номенклатура и направление брендинга, а не требование
создавать отдельные приложения или бинарные файлы для каждого модуля.
Реализовывать модули в общей архитектуре и не дробить продукт без
технической необходимости.

### Визуальное направление бренда

- Характер: премиальный технологический, профессиональный, уверенный.
- Основная палитра: глубокий navy / тёмно-синий.
- Акцент: электрический голубой; дополнительный цвет — серебристый.
- Логотип: лаконичный геометрический знак на основе буквы N или
  соединённых узлов; должен хорошо выглядеть в favicon и иконке приложения.
- Интерфейс: минималистичный, плотный по информации, без визуального шума.
- Типографика: современная геометрическая sans-serif с хорошей
  читаемостью в терминале и таблицах.

Не копировать визуальный стиль MobaXterm, Grafana или других продуктов.
Создать самостоятельную дизайн-систему Jafari Terminal.

### Конкурентная стратегия

Не максимальное количество функций любой ценой, а высокая скорость,
низкое потребление ресурсов, удобное управление множеством серверов,
надёжность, безопасность и единое ядро Desktop + CLI. Все заявления о
превосходстве и производительности подтверждать сравнительными тестами,
а не использовать как неподтверждённые маркетинговые обещания.

Начинать строго с Phase 0. Каждый следующий этап — только после
проверки и приёмки предыдущего.

Конкурентная стратегия: не максимальное количество функций любой ценой,
а высокая скорость, низкое потребление ресурсов, удобное управление
множеством серверов, надёжность, безопасность и единое ядро Desktop +
CLI.

Начинать строго с Phase 0. Каждый следующий этап --- только после
проверки и приёмки предыдущего.
