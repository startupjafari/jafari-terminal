# Jafari Terminal

**Infrastructure Management Platform** — локальная платформа для терминалов, SSH, SFTP,
SSH-туннелей и workspaces. Desktop (Tauri 2 + React) и CLI на одном Rust Core.
Local-first: личный режим работает без аккаунта, облака и ИИ — всё на вашем компьютере.
Аккаунт есть только в необязательном **командном режиме** ([Teams](docs/teams/README.md)): тогда
данные команды лежат на Team Server самой компании, а не на серверах Jafari.

> **Статус: Phases 0–10 реализованы, версия 0.1.0 не опубликована.** Локальные терминалы,
> SSH (host keys, пароль/ключ/agent, jump host, переподключение, vault), вкладки/split/
> workspaces, SFTP, SSH-туннели, палитра команд, snippets, broadcast, поиск, логи сессий,
> история, горячие клавиши, диагностика подключений, Jafari Terminal CLI (`jafari`), Portable Mode и
> инсталляторы — на общем Rust Core. Windows/macOS проверены только сборкой в CI.

## Установка и использование

- [Установка, обновление, удаление, Portable Mode](docs/user/INSTALLATION.md) — выпуск 1.0.0
  для Windows и Linux; macOS позже (нужны Apple Developer ID и нотаризация)
- [Проверка скачанных файлов](docs/user/VERIFY.md) (подписанный `SHA256SUMS.txt`)
- [Руководство пользователя](docs/user/USER_GUIDE.md)
- [Jafari Terminal CLI (`jafari`)](docs/user/CLI.md)
- [Решение проблем](docs/user/TROUBLESHOOTING.md)
- Командный режим (в разработке): [сотруднику](docs/teams/USER_GUIDE.md),
  [администратору](docs/teams/ADMIN_GUIDE.md), [безопасность](docs/teams/SECURITY.md)

## Разработка

Всё запускается одной точкой входа — `./deploy.sh` (Node 24 из `.nvmrc` берёт сам через nvm):

```bash
./deploy.sh doctor                # инструменты, версии, свободные порты
./deploy.sh up                    # Jafari Terminal Desktop в режиме разработки (Vite :5174 + окно Tauri)
./deploy.sh up teams-admin        # веб-админка Teams на демо-данных: http://127.0.0.1:5181
./deploy.sh up teams && ./deploy.sh seed teams   # стенд Teams с настоящими программами (docs/teams/TEST_STAND.md)
./deploy.sh status                # что работает и где; down [компонент] — остановить
./deploy.sh test                  # проверки CI: JS (format, lint, typecheck, test) и Rust (fmt, clippy, test)
./deploy.sh test ssh              # SSH против настоящего OpenSSH в Docker
./deploy.sh build cli             # Jafari Terminal CLI (target/debug/jafari)
./deploy.sh build --release       # инсталляторы для текущей ОС (target/release/bundle)
./deploy.sh help                  # все команды
```

Настройки — `deploy.env` (шаблон `deploy.env.example`); демо-данные всех частей — `seed.json`.
Team Server на машине компании ставится и обновляется тем же скриптом:
`./deploy.sh server install|update|status … --host <ssh>` ([deploy/single-host](deploy/single-host/README.md)).

Требования к окружению — [TOOLCHAIN](docs/development/TOOLCHAIN.md).

## Документация

- [Спецификация](JAFARI_TERMINAL_SPEC_AND_CLAUDE_PROMPTS.md)
- [Архитектурный обзор](docs/architecture/OVERVIEW.md) и [ADR](docs/architecture/ADR/README.md)
- [Jafari Terminal Teams](docs/teams/README.md) — командный режим: архитектура, API, развёртывание
  ([`deploy/team-server/`](deploy/team-server/))
- [Toolchain](docs/development/TOOLCHAIN.md)
- [Threat model](docs/security/THREAT_MODEL.md) и [аудит безопасности Phase 8](docs/security/SECURITY_AUDIT.md)
- [Test strategy](docs/testing/TEST_STRATEGY.md)
- [Прототип Phase 0](prototypes/phase0-core/README.md)
- [Бенчмарки](docs/testing/benchmarks/) (итог оптимизации — [Phase 8](docs/testing/benchmarks/2026-12-01-phase8-hardening.md))
- [Release checklist](docs/release/RELEASE_CHECKLIST.md), [CHANGELOG](CHANGELOG.md)

## Лицензия

[Apache License 2.0](LICENSE) — см. также [NOTICE](NOTICE). Установщики содержат тексты
лицензий сторонних компонентов (`licenses/THIRD_PARTY_NOTICES.md`, ADR-0040).
