# ADR-0009: Раскладка crates и процессная модель

- Статус: Accepted
- Дата: 2026-11-30
- Этап: Phase 0

## Контекст

Спецификация (§5) перечисляет 12 crates: `jafari-core`, `-session`, `-ssh`, `-sftp`,
`-jafari-terminal`, `-pty`, `-tunnels`, `-storage`, `-security`, `-config`, `-logging`,
`-cli-core` — как **целевую** структуру, с правилом «не создавать пустые модули
заранее». Много мелких crates увеличивают время сборки и стоимость изменений API;
слишком крупный crate мешает изоляции зависимостей (например, CLI не должен тянуть Tauri).

## Решение

### Crates вводятся по мере реализации

| Этап | Crate | Содержимое |
|---|---|---|
| Phase 1 | `jafari-core` | Application Core: события, ошибки (коды), Session Manager (каркас), Lifecycle; модули config и logging |
| Phase 1 | `jafari-storage` | SQLite, миграции, репозитории |
| Phase 1 | `apps/desktop/src-tauri` | Tauri-оболочка: только адаптер команд/каналов к `jafari-core` |
| Phase 2 | `jafari-pty` | trait PTY + реализация (ADR-0004) |
| Phase 3 | `jafari-ssh` | russh-адаптер, host keys, auth, keep-alive, reconnect |
| Phase 3 | `jafari-security` | секреты (keychain + vault), redaction-типы |
| Phase 5 | `jafari-sftp` | SFTP-движок и очередь передач (если не уместится в `jafari-ssh`) |
| Phase 6 | `jafari-tunnels` | менеджер туннелей, SOCKS5 |
| Phase 9 | `apps/cli` | бинарь `jafari` поверх `jafari-core` |

- `jafari-config` и `jafari-logging` — модули `jafari-core`, пока у них нет второго
  независимого потребителя. `jafari-session` — модуль `jafari-core`.
- `jafari-cli-core` создаётся, только если появится CLI-логика, которую нужно
  переиспользовать (например, в тестах), но которая не принадлежит Core.
- Назначение crate `jafari-terminal` в спецификации не определено → открытый вопрос
  (см. OVERVIEW.md). Без ответа не создаётся.
- Правило зависимостей: crates `jafari-*` не зависят от Tauri; Tauri — только в
  `apps/desktop/src-tauri`.

### Процессная модель

- Desktop — один процесс: Tauri main thread + Tokio multi-thread runtime с
  ограниченным числом worker'ов (ориентир 2; подбирается измерениями).
- Каждая сессия — актор (Tokio task), владеющий SSH-handle/PTY; внешний мир общается
  с ним сообщениями. Состояние сессии меняется только актором (машина состояний в OVERVIEW.md).
- Блокирующие операции (PTY-чтение portable-pty, SQLite) — выделенные потоки /
  `spawn_blocking`, не worker'ы Tokio.
- CLI — отдельный процесс с тем же Core (ADR-0010).
- Ошибки: `thiserror` в библиотеках, коды ошибок через IPC; `anyhow` — только в
  бинарях и тестах.
- Логи: `tracing` + `tracing-subscriber` + `tracing-appender` (ротация, лимит размера);
  секреты обёрнуты в типы, которые не печатаются.

## Последствия

- Структура репозитория растёт вместе с функциональностью; документация и CI
  обновляются при добавлении crate.
- Граница «Core без Tauri» позволяет тестировать всю логику без WebView и
  переиспользовать её в CLI.

## Дополнение (2026-12-09, ADR-0041): крейты командного режима

Таблица выше описывает клиентскую часть. Командный режим добавляет в тот же workspace:

| Этап | Crate | Содержимое |
|---|---|---|
| Teams Ф0 | `jafari-team-ca` | CA пространства: сертификаты пользователей и хостов, доказательство владения ключом устройства, KRL. Без сети и хранилища |
| Teams Ф0 | `jafari-team-proto` | Контракт API Team Server: маршруты и типы (`ts-rs` → `packages/shared-types/src/generated/team`) |
| Teams Ф1 | `jafari-team-server` | Бинарь Team Server (axum, sqlx + PostgreSQL) |
| Teams Ф1 | `jafari-team-agent` | Бинарь агента для целевых серверов |
| Teams Ф1 | `apps/team-admin` | Веб-админка (статическая сборка, отдаётся Team Server) |

- Правило зависимостей сохраняется и расширяется: `jafari-*` не зависят от Tauri; **Desktop и
  CLI не зависят от `jafari-team-server` и `jafari-team-agent`** и не тянут их зависимости
  (PostgreSQL-драйвер, HTTP-сервер). Общее у клиента и сервера — только `jafari-team-proto` и
  `jafari-team-ca`.
- Процессная модель Desktop и CLI не меняется. Team Server и агент — отдельные процессы на
  других машинах; их модель — в [docs/teams/ARCHITECTURE.md](../../teams/ARCHITECTURE.md).
