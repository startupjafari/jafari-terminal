# Jafari Terminal

**Infrastructure Management Platform** — локальная платформа для терминалов, SSH, SFTP,
SSH-туннелей и workspaces. Desktop (Tauri 2 + React) и CLI на одном Rust Core.
Local-first: без аккаунтов, облака и ИИ.

> **Статус: Phases 0–10 реализованы, версия 0.1.0 не опубликована.** Локальные терминалы,
> SSH (host keys, пароль/ключ/agent, jump host, переподключение, vault), вкладки/split/
> workspaces, SFTP, SSH-туннели, палитра команд, snippets, broadcast, поиск, логи сессий,
> история, горячие клавиши, диагностика подключений, Jafari Terminal CLI (`jafari`), Portable Mode и
> инсталляторы — на общем Rust Core. Windows/macOS проверены только сборкой в CI.

## Установка и использование

- [Установка, обновление, удаление, Portable Mode](docs/user/INSTALLATION.md)
- [Руководство пользователя](docs/user/USER_GUIDE.md)
- [Jafari Terminal CLI (`jafari`)](docs/user/CLI.md)
- [Решение проблем](docs/user/TROUBLESHOOTING.md)

## Разработка

```bash
source ~/.nvm/nvm.sh && nvm use   # Node 24
pnpm install
pnpm dev                          # Jafari Terminal Desktop в режиме разработки
cargo test --workspace && pnpm -r test
scripts/test-ssh-openssh.sh      # SSH против настоящего OpenSSH в Docker
cargo run -p jafari-terminal-cli -- --help   # Jafari Terminal CLI
scripts/build-release.sh         # инсталляторы для текущей ОС (target/release/bundle)
node scripts/version.mjs check   # одна версия во всех манифестах
```

Требования к окружению — [TOOLCHAIN](docs/development/TOOLCHAIN.md).

## Документация

- [Спецификация](JAFARI_TERMINAL_SPEC_AND_CLAUDE_PROMPTS.md)
- [Архитектурный обзор](docs/architecture/OVERVIEW.md) и [ADR](docs/architecture/ADR/README.md)
- [Toolchain](docs/development/TOOLCHAIN.md)
- [Threat model](docs/security/THREAT_MODEL.md) и [аудит безопасности Phase 8](docs/security/SECURITY_AUDIT.md)
- [Test strategy](docs/testing/TEST_STRATEGY.md)
- [Прототип Phase 0](prototypes/phase0-core/README.md)
- [Бенчмарки](docs/testing/benchmarks/) (итог оптимизации — [Phase 8](docs/testing/benchmarks/2026-12-01-phase8-hardening.md))
- [Release checklist](docs/release/RELEASE_CHECKLIST.md), [CHANGELOG](CHANGELOG.md)

## Лицензия

[Apache License 2.0](LICENSE) — см. также [NOTICE](NOTICE). Установщики содержат тексты
лицензий сторонних компонентов (`licenses/THIRD_PARTY_NOTICES.md`, ADR-0040).
