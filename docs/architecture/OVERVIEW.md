# Jafari Terminal — архитектурный обзор

- Версия: 0.1 (Phase 0 — Repository Audit & Technical Design), 2026-11-30
- Источник требований: `JAFARI_TERMINAL_SPEC_AND_CLAUDE_PROMPTS.md` (v1.1)
- Связанные документы: [ADR](ADR/README.md) · [TOOLCHAIN](../development/TOOLCHAIN.md) ·
  [THREAT_MODEL](../security/THREAT_MODEL.md) · [TEST_STRATEGY](../testing/TEST_STRATEGY.md) ·
  [Прототип Phase 0](../../prototypes/phase0-core/README.md)

## 1. Состояние репозитория на старте

Репозиторий новый: до Phase 0 в нём был только файл спецификации; git не был
инициализирован, кода не было. Phase 0 добавила документацию и одноразовый прототип
`prototypes/phase0-core` (вне будущего product workspace). Продуктового кода нет —
он начинается в Phase 1.

Репозиторий: публичный GitHub `startupjafari/jafari-terminal`, основная ветка `main`.
Лицензия — Apache-2.0 (ADR-0040, 2026-12-09).

## 2. Границы продукта

Jafari Terminal — локальная платформа управления IT-инфраструктурой: локальные терминалы,
SSH, SFTP, туннели, множество сессий и workspaces. Desktop + CLI на одном Rust Core.
Local-first, без облака и ИИ.

**Два режима одного приложения** (с 2026-12-09, ADR-0041):

| | Личный режим | Командный режим |
|---|---|---|
| Аккаунт | Нет | Учётная запись пространства команды |
| Данные | Только на компьютере пользователя | Плюс каталог серверов, политики и журнал на Team Server **заказчика** |
| Сеть | Только соединения, которые открыл пользователь | Плюс запросы к Team Server заказчика |
| Доступ к серверам | Пароль, ключ, агент | Плюс короткие SSH-сертификаты от CA команды |

Личный режим — по умолчанию и не меняется: аккаунта нет, к Team Server не делается ни одного
запроса. Командный режим необязателен; серверы Jafari в нём не участвуют (облака нет).
Подробности — [docs/teams](../teams/README.md).

Не входит в v1 (спецификация §1): AI, cloud sync, обязательные аккаунты,
браузер, RDP/VNC, X11-сервер, дашборды Kubernetes/Docker, мониторинг, маркетплейс
плагинов, визуальный конструктор автоматизаций. До 2026-12-09 в этом списке были «аккаунты»
и «совместная работа» — изменено ADR-0041.

## 3. Контекст системы

```text
                 ┌────────────────────────────── машина пользователя ─────────────────────────────┐
  Пользователь ──┤  Jafari Terminal Desktop (Tauri: WebView + Rust Core)     Jafari Terminal CLI `jafari` (Rust Core)  │
                 │          │            │                                 │                     │
                 │          │            └──── локальный IPC (ADR-0010) ───┘                     │
                 │          ▼                                                                    │
                 │   OS: PTY/ConPTY, процессы, файловая система, keychain, сеть, ssh-agent       │
                 └──────────┬─────────────────────────────────────────────────────────────────────┘
                            │ SSH (TCP 22/…; через jump hosts)
                            ▼
                  SSH-серверы пользователя (Linux/BSD/Windows OpenSSH, сетевое оборудование)
```

В командном режиме (ADR-0041) к этому добавляется инфраструктура заказчика:

```text
  Jafari Terminal ──HTTPS──▶ Jafari Team Server (у заказчика) ──▶ PostgreSQL, IdP (OIDC), SIEM
        │  вход, сертификат,        ▲
        │  каталог, события         │ HTTPS, только исходящие от агента
        │ SSH по сертификату        │
        ▼                           │
  Серверы команды: sshd доверяет CA команды · jafari-team-agent (отзыв, метки, события входа)
```

SSH-трафик через Team Server не идёт: Terminal подключается к серверам напрямую.

## 4. Компоненты

```text
Desktop UI (React + TS, xterm.js)
  └── typed IPC: commands · events · channels (ADR-0007)
       └── apps/desktop/src-tauri — тонкий адаптер, без бизнес-логики
            └── jafari-core ─────────────────────────────┐  ← тот же Core использует CLI
                 ├── Session Manager (акторы сессий)      │
                 ├── Workspace / Profile Manager          │
                 ├── Event bus, Lifecycle, Errors(codes)  │
                 ├── config, logging (модули)             │
                 ├── jafari-pty        (Phase 2)          │
                 ├── jafari-ssh        (Phase 3)  ── russh, host keys, auth
                 ├── jafari-security   (Phase 3)  ── keychain / vault, redaction
                 ├── jafari-sftp       (Phase 5)  ── russh-sftp, очередь передач
                 ├── jafari-tunnels    (Phase 6)  ── local/remote/SOCKS
                 └── jafari-storage    (Phase 1)  ── SQLite (rusqlite)
apps/cli (Phase 9) ───────────────────────────────────────┘

Командный режим (ADR-0041) — в том же workspace:
jafari-team-proto   (Teams Ф0)  ── контракт API Team Server: маршруты, типы → TypeScript
jafari-team-ca      (Teams Ф0)  ── CA: сертификаты пользователей и хостов, доказательство устройства, KRL
jafari-team-server  (Teams Ф1)  ── Team Server: axum, sqlx + PostgreSQL; init · migrate · serve
jafari-team-agent   (Teams Ф1)  ── агент на целевых серверах
apps/team-admin     (Teams Ф1)  ── веб-админка (статическая сборка, отдаёт Team Server)
```

| Компонент | Ответственность | Ключевые решения |
|---|---|---|
| UI | отображение, ввод, хоткеи, Command Palette; **не** владеет сокетами, процессами и секретами | ADR-0007, 0008, 0012 |
| Tauri-адаптер | регистрация команд/каналов, capabilities, CSP | ADR-0001 |
| Session Manager | единый жизненный цикл: Idle, Connecting, Connected, Reconnecting, Disconnected, Error, Closing | §6 |
| PTY Engine | локальные shell, resize, закрытие без утечек | ADR-0004 |
| SSH Engine | соединение, host keys, auth, keep-alive, reconnect, jump hosts | ADR-0002, 0003 |
| Security Engine | секреты, redaction, валидация | ADR-0006 |
| Storage Engine | профили, known hosts, workspaces, history, snippets, туннели, настройки | ADR-0005 |
| CLI | те же операции из терминала; связь с запущенным Desktop | ADR-0010 |
| Командный клиент (в `jafari-core`, `jafari-ssh`, `jafari-security`) | вход в пространство, ключ устройства, продление сертификата, каталог серверов команды, доверие CA хостов, отправка событий | ADR-0041, 0003, 0006 |
| Team Server, агент, веб-админка | серверная часть командного режима; ставится у заказчика, в Desktop и CLI не линкуется | ADR-0041, [docs/teams](../teams/ARCHITECTURE.md) |

## 5. Процессная модель и потоки данных

- Один процесс Desktop: главный поток Tauri + Tokio multi-thread runtime с малым числом
  worker'ов; каждая сессия — актор (task), владеющий своим SSH-handle или PTY.
- Блокирующие операции (чтение PTY через portable-pty, SQLite) — в выделенных потоках.
- **Вывод терминала**: PTY/SSH-канал → актор сессии → пакетирование (16 ms или 64 KiB) →
  `Channel` (бинарные кадры) → `xterm.write` → `session_ack` обратно. При превышении порога
  неподтверждённых данных актор перестаёт читать источник — backpressure доходит до процесса
  или сервера, память ограничена.
- **Ввод**: `xterm.onData` → команда `session_write` → актор → PTY/канал. Broadcast (Phase 7)
  — тот же путь для явно выбранного набора сессий.
- **Подключение SSH**: профиль → TCP (таймаут) → kex → `check_server_key` по хранилищу
  known hosts → при `Unknown` событие в UI и ожидание решения пользователя (соединение
  прерывается, повторное — после согласия) → цепочка auth (agent → ключ → пароль из
  keychain/vault или промпт) → PTY-канал → `Connected`.

## 6. Жизненный цикл сессии

| Из | Событие | В |
|---|---|---|
| Idle | connect | Connecting |
| Connecting | kex+auth+канал успешны | Connected |
| Connecting | ошибка сети/таймаут/auth/host key | Error (с типизированной причиной) |
| Connected | обрыв (keep-alive, EOF, ошибка) и включён auto-reconnect | Reconnecting |
| Connected | обрыв без auto-reconnect | Disconnected |
| Reconnecting | успешное подключение | Connected (новый удалённый shell — прежний процесс не восстанавливается без tmux/screen) |
| Reconnecting | исчерпан лимит попыток / host key изменился | Error |
| любое | close | Closing → освобождение ресурсов → (удаление) |

Правила: reconnect — экспоненциальная задержка (в прототипе 250 ms → 2 s, первая попытка
после восстановления сети прошла за 66 ms); при reconnect host key проверяется заново;
`Changed` всегда прерывает reconnect. Закрытие — явная операция с таймаутом и эскалацией
(для PTY — ADR-0004).

## 7. Хранение данных

- Каталог конфигурации по ОС (через `directories`); в Portable Mode — каталог рядом с бинарём.
- SQLite (`rusqlite`, WAL): профили, группы, теги, known hosts, workspaces/layout, snippets,
  история подключений, туннели, настройки. **Без секретов.**
- Секреты: OS keychain или зашифрованный vault (ADR-0006).
- Логи приложения: ротация и лимит размера; логи сессий — только при явном включении.

## 8. Безопасность (кратко)

Обязательная проверка host key без автопринятия; секреты только в keychain/vault;
UI не получает секреты; строгий CSP и минимальные capabilities; туннели на `127.0.0.1`
по умолчанию; supply chain под cargo-deny. Полный разбор — [THREAT_MODEL](../security/THREAT_MODEL.md).
У командного режима своя модель угроз (главный актив — ключ CA пользователей):
[docs/teams/THREAT_MODEL.md](../teams/THREAT_MODEL.md).

## 9. Производительность

Цели §6 спецификации (cold start ≤ 2 s, idle ≤ 100 MB, 10 сессий 250–350 MB) — ориентиры,
которые подтверждаются только воспроизводимыми замерами по методике
[TEST_STRATEGY §5](../testing/TEST_STRATEGY.md#5-методика-performance-тестов).

Данные Phase 0 (только Rust Core, без WebView): старт 4.3 MiB RSS, 30 живых SSH-сессий
с PTY добавляют ~1.5 MiB, SFTP 64 MiB — пиковый прирост 3.7 MiB. Вывод: бюджет памяти
определяет WebView и буферы xterm.js, а не SSH-ядро; первые измерения с UI — Phase 1/2.

Архитектурные меры: пакетирование вывода, flow control, ограниченный scrollback,
отсутствие polling (события и `await` вместо таймеров), потоковые передачи SFTP,
ограниченное число worker'ов Tokio.

## 10. Итоги прототипа Phase 0

`prototypes/phase0-core/run.sh`, финальный прогон: **21 PASS / 0 FAIL / 3 INFO**,
стресс закрытия PTY **100/100**, `cargo deny` — чисто. Подробности — в
[README прототипа](../../prototypes/phase0-core/README.md).

Главные выводы:

1. **russh + russh-sftp закрывают все требования к SSH-ядру**, проверенные на реальном
   OpenSSH: host keys (unknown/changed/pinned, формат отпечатка как у OpenSSH), все виды
   auth, PTY, exec, SFTP потоково, local/remote forwarding, jump host с независимой
   проверкой ключей, таймауты, обнаружение обрыва и reconnect.
2. **Закрытие локального PTY — реальный риск утечек.** Наивное закрытие portable-pty
   оставляет shell/фоновые задания и заблокированный поток; однократный SIGHUP теряется
   примерно в 1 случае из 30; повторяющийся SIGHUP — 100/100. Это обязательное
   требование и стресс-тест Phase 2 (ADR-0004).
3. **На Linux без Secret Service (WSL, headless) keychain недоступен** → fallback-vault
   обязателен (ADR-0006).
4. **Тестовые фикстуры должны быть строгими**: первая версия стенда давала bastion и target
   одинаковые host keys, из-за чего проверка jump host была слабее, чем выглядела.

## 11. Реестр рисков

| # | Риск | Вероятность | Влияние | Мера | Этап |
|---|---|---|---|---|---|
| R1 | Breaking changes russh 0.x и частые advisory | высокая | среднее | изоляция в `jafari-ssh`, фиксированная минорная версия, cargo-deny, обновление ≤ 7 дней после advisory | 1, 3, постоянно |
| R2 | portable-pty не развивается (последний релиз 2025-02); особенности закрытия | средняя | высокое | trait-изоляция, процедура закрытия + стресс-тест, план B (pty-process + своя ConPTY-обвязка) | 2 |
| R3 | Различия WebView (WebGL, шрифты, IME, хоткеи) | высокая | среднее | E2E на 3 ОС, fallback рендерера, ручные чек-листы | 1, 2, 4 |
| R4 | Нет Secret Service на части Linux | подтверждено | среднее | vault с мастер-паролем | 3 |
| R5 | Пропускная способность IPC для терминального вывода | средняя | высокое | Channels + бинарные кадры + пакетирование, замер в Phase 1 | 1, 2 |
| R6 | Нет локальной возможности проверять Windows/macOS | подтверждено | высокое | CI-матрица GitHub Actions (репозиторий создан) | 1 |
| R7 | Цель «idle ≤ 100 MB» с WebView может быть недостижима на всех ОС | средняя | среднее | раннее измерение в Phase 1, честная фиксация в docs | 1, 8 |
| R8 | Подпись/нотаризация (Keychain ACL на macOS, SmartScreen на Windows) | высокая | среднее | заложить в Phase 10, сертификаты заранее | 10 |
| R9 | Ресурсы машины разработки (≈4 GiB свободной RAM) для сборок Tauri | средняя | низкое | `CARGO_BUILD_JOBS`, профили сборки | 1 |

## 12. Открытые вопросы к владельцу продукта

1. ~~Лицензия продукта~~ — **решено** (2026-12-09): Apache-2.0 (ADR-0040). Запрет
   copyleft-зависимостей (ADR-0011) остаётся.
2. ~~Хостинг репозитория и CI~~ — **решено** (2026-11-30): публичный GitHub
   `startupjafari/jafari-terminal`; CI — GitHub Actions (вводится в Phase 1).
3. Назначение crate **`jafari-terminal`** из §5 спецификации (фасад? бинарь?) — без ответа не создаётся.
4. Семантика **`jafari connect`**: сессия в текущем терминале или вкладка в Desktop (ADR-0010)?
5. **Минимальные версии ОС** (например, Windows 10 1809+, macOS 12+, Ubuntu 22.04+) — влияет
   на ConPTY, WebKitGTK 4.1 и CI-матрицу.
6. Установка пакетов WebKitGTK на машине разработки требует `sudo` (TOOLCHAIN §2) — до Phase 1.

## 13. Ссылки на решения

ADR-0001 Tauri 2 · ADR-0002 russh · ADR-0003 host keys · ADR-0004 PTY · ADR-0005 SQLite ·
ADR-0006 секреты · ADR-0007 IPC · ADR-0008 xterm.js · ADR-0009 crates/процессы ·
ADR-0010 CLI ↔ Desktop · ADR-0011 зависимости и лицензии · ADR-0012 frontend-toolchain ·
ADR-0040 лицензия · ADR-0041 командный режим (один продукт, два режима).
