# Готовность к выпуску Jafari Terminal 1.0.0

- Состояние на **14.12.2026**, `main` @ `6fffe43`. Версия во всех файлах — 1.0.0.
- Тег `v1.0.0` не создан, GitHub Release нет, образов в GHCR нет.
- Пункт за пунктом с источниками — [`docs/release/RELEASE_CHECKLIST.md`](docs/release/RELEASE_CHECKLIST.md).
  Прежний отчёт (0.1.0, 02.12) — [`docs/release/2026-12-02-readiness-0.1.0.md`](docs/release/2026-12-02-readiness-0.1.0.md).

## Итог

Код к выпуску готов: известных дефектов, мешающих выпуску, нет, кроме сборки на Windows
(исправление в PR #35, CI зелёный). Выпуск держат решения и проверки владельца: внешний
пентест, подпись Windows, ориентир памяти окна и ручные проверки в живом окне.

## Что осталось

### Слить

| Что | Состояние |
|---|---|
| PR #35 — сборка на Windows (`SIDE_FILES` только для Unix) | CI зелёный на трёх ОС; без него `main` красный на Windows |

### Решения владельца

| Вопрос | Варианты | Где |
|---|---|---|
| Ориентир памяти окна на Linux (§6) | ≤320 / 380 / 430 MiB; рост +60–77 MiB — цена функций, утечки нет | [`2026-12-12-window-regression-linux.md`](docs/testing/benchmarks/2026-12-12-window-regression-linux.md) |
| Подпись Authenticode | выпускать без подписи (предупреждение SmartScreen) или ждать сертификат | чек-лист §3 |
| Какие из оставшихся открытых деталей Teams мешают выпуску | D-28, D-31…D-45 сейчас записаны как известные ограничения | [`docs/teams/OPEN_DETAILS.md`](docs/teams/OPEN_DETAILS.md) §1 |

### Проверки владельца

1. **Внешний пентест** Team Server, агента и командной части Terminal; находки высокой и
   критической важности закрыть. Задание — [`docs/security/PENTEST_SCOPE.md`](docs/security/PENTEST_SCOPE.md).
   Самый длинный путь до выпуска.
2. **Пакеты на чистых машинах** (чек-лист §2): Windows NSIS и MSI, Linux deb/rpm/AppImage в
   живом окне — SSH, SFTP, туннели, keychain, обновление поверх прежней версии, portable.
3. **Командный режим на стенде** (чек-лист §5.4, клиентская таблица): без аккаунта ни одного
   запроса, вход через OIDC и локальной учёткой, продление и выход, CLI — Windows и Linux.
4. **Серверная сторона, что не закрыто стендами 11.12**: отзыв устройства и одного
   сертификата без влияния на другого участника; OIDC с Entra ID и Okta; агент на RHEL 9 с
   SELinux enforcing (нужна ВМ).
5. Пункты таблицы владельца 2, 4, 13, 34, 35, 37–39, 41, 48 (таблица не в репозитории).

### Перед тегом

1. Пробный «Release build» вручную (`platforms: release`) после слияния #35: в артефакте
   установщики Windows и Linux, `*.sig`, пакеты агента, SBOM, `latest.json`,
   `SHA256SUMS.txt`; в установщиках Windows есть тексты лицензий.
2. Дата в разделе `[1.0.0]` `CHANGELOG.md`.

### Выпуск (владелец)

1. `git push origin v1.0.0` → «Release build» на теге: образы в GHCR, черновик Release.
2. Проверить черновик: `SHA256SUMS.txt` и подпись (`docs/user/VERIFY.md`), `cosign verify` и
   `gh attestation verify` для обоих образов (ADMIN_GUIDE §3).
3. Пакеты `jafari-team-server` и `jafari-team-gateway` в GHCR сделать Public.
4. Опубликовать черновик. После — smoke-установка опубликованных пакетов (чек-лист §4).

## Что сделано к 1.0.0

| Область | Чем подтверждено |
|---|---|
| CI на `main` @ `6fffe43` | 8 из 9 заданий зелёные: Linux, macOS, фронтенд, cargo-deny, админка, Team Server на PostgreSQL 13 и 17, Teams end-to-end; Windows — PR #35 |
| Linux: пакеты, OpenSSH, e2e, Helm | [`2026-12-11-linux-release-checks.md`](docs/testing/2026-12-11-linux-release-checks.md): e2e Teams 114 / 114, шлюз 45 / 45, OpenSSH 42 / 42, deb/rpm/AppImage на Debian 12, Ubuntu 22.04/24.04, Fedora 41, Helm на kind 25 / 25 |
| Серверная сторона Teams | [`2026-12-11-server-side-checks.md`](docs/testing/2026-12-11-server-side-checks.md): 126 / 126 — агент под systemd (Rocky 9.9, Debian 12), сервер бинарником, Keycloak OIDC, SIEM, без интернета и ручная подготовка |
| Ключи CA | Копия и восстановление на чистой машине 20 / 20 ([отчёт](docs/testing/2026-12-11-teams-backup-restore.md)); аварийный вывод утёкшего CA — D-46, PR #32; canary-тест ключей и токенов (`crates/jafari-team-server/src/tests/canary.rs`) |
| Шлюз SSH | Взломанный шлюз не открывает сессию без участника: одноразовый билет подключения (D-44, ADR-0042, PR #31) |
| Окно на Linux | CPU строки состояния исправлен, права файлов SQLite 0600 (PR #33) |
| Публикация | GHCR + cosign без ключа, SBOM, аттестации происхождения, подписанные `SHA256SUMS.txt`; macOS из выпуска убран (PR #29) |
| Безопасность репозитория | Private vulnerability reporting включён; `SECURITY.md`; Apache-2.0 (ADR-0040) |
| Секреты сборки | `TAURI_SIGNING_PRIVATE_KEY` и пароль — с 11.12 |
| Зависимости | `cargo deny` (CI), `pnpm audit --prod` без находок, `third-party-notices.mjs` проходит (14.12) |

## Выпуск 1.0.0: что и куда публикуется (решения владельца 12.12.2026)

- Установщики — только **Windows и Linux**. macOS не выпускается (нет Developer ID и
  нотаризации); сборка и тесты на macOS в CI остаются, ручная сборка — «Release build»
  с `platforms: macos` (не подписана, не для выпуска).
- Rocky Linux / RHEL 9 для Desktop не поддерживаются: нет WebKitGTK 4.1.
- Образы Team Server и шлюза — GHCR (`ghcr.io/startupjafari/jafari-team-server`,
  `…/jafari-team-gateway`), `linux/amd64`, подпись cosign без ключа, аттестации
  происхождения (SLSA) и SBOM (SPDX, syft). Пакеты агента deb/rpm и архив — файлы GitHub
  Release.
- `SHA256SUMS.txt` по всем файлам выпуска с подписью cosign; черновик релиза создаёт
  workflow на теге, публикует владелец (чек-лист §3).
- Подпись без ключа доказуема только прогоном на GitHub: локально проверены команды подписи
  и проверки с временным ключом, `actionlint`, сборка образов и пакетов агента.

## Известные ограничения

- Terminal — раздел `[1.0.0]` в [`CHANGELOG.md`](CHANGELOG.md).
- Teams — [`docs/teams/OPEN_DETAILS.md`](docs/teams/OPEN_DETAILS.md) §1 и пробелы модели угроз
  ([`docs/teams/THREAT_MODEL.md`](docs/teams/THREAT_MODEL.md) §10).
- Не проверено вовсе: живое окно на Windows по чек-листу, SELinux enforcing, настоящие HSM
  (только SoftHSM), ключи безопасности с настоящими устройствами, SCIM на живых Entra ID и
  Okta, автообновление AppImage без FUSE.

## Как повторить проверки

```bash
node scripts/version.mjs check
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm audit --prod
cargo fmt --all --check && cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked && cargo deny check advisories bans licenses sources
node scripts/third-party-notices.mjs
scripts/test-ssh-openssh.sh
pnpm --filter @jafari-terminal/desktop e2e
tests/teams-e2e/run.sh && tests/teams-e2e/gateway.sh && tests/teams-e2e/ca-leak.sh
tests/performance/bench-window.sh 10
```

Серверные сценарии — `tests/teams-e2e/server-checks/` (см. отчёт 11.12), копия и
восстановление — `tests/teams-e2e/backup-restore.sh`.
