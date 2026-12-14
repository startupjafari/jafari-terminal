# Готовность к выпуску Jafari Terminal 1.0.0

- Состояние на **14.12.2026**. Версия во всех файлах — 1.0.0, дата выпуска в `CHANGELOG.md`.
- Пункт за пунктом с источниками — [`docs/release/RELEASE_CHECKLIST.md`](docs/release/RELEASE_CHECKLIST.md).
  Прежний отчёт (0.1.0, 02.12) — [`docs/release/2026-12-02-readiness-0.1.0.md`](docs/release/2026-12-02-readiness-0.1.0.md).

## Итог

1.0.0 выпускается 14.12.2026 для Windows и Linux, с командным режимом (Team Server, шлюз,
агент). Известных дефектов, мешающих выпуску, нет. Пробный «Release build» 14.12 нашёл две
ошибки сборки образов (каталог SBOM, логотип вне контекста Docker) — исправлены до тега.

## Решения владельца (14.12.2026)

- **Подпись Authenticode** — 1.0.0 выходит без неё; SmartScreen предупреждает при установке,
  обход — `docs/user/INSTALLATION.md`, подлинность — подписанные `SHA256SUMS.txt`.
- **Открытые детали Teams** (D-28, D-31…D-45) выпуску не мешают: известные ограничения 1.0.0.
- **Память окна на Linux** — база с 1.0.0: простой ≤ 320, 10 сессий ≤ 380, 30 сессий ≤ 430 MiB
  PSS (стенд WSLg, отчёт 12.12); 1.0.0 в неё укладывается.
- **Внешний пентест** — после выпуска (вместо решения 12.12 «до выпуска»); находки — в 1.0.x.
  Задание — [`docs/security/PENTEST_SCOPE.md`](docs/security/PENTEST_SCOPE.md).
- **Ручные проверки в живом окне** (чек-лист §2 и клиентская таблица §5.4) — после выпуска.

## После выпуска

1. Внешний пентест; находки высокой и критической важности — в 1.0.x.
2. Ручные проверки установщиков Windows и Linux (§2) и командного режима на стенде (§5.4).
3. Серверная сторона, не закрытая стендами 11.12: отзыв устройства и одного сертификата без
   влияния на другого участника; OIDC с Entra ID и Okta; агент на RHEL 9 с SELinux enforcing.
4. Smoke-установка опубликованных пакетов (чек-лист §4).

## Пробный «Release build» 14.12

Прогон 49213604446 на `main` @ `1304c56`, `platforms: release` (ничего не публикует):

| Что | Итог |
|---|---|
| Установщики Windows (NSIS, MSI) и Linux (deb, rpm, AppImage) | собраны; суммы сходятся; подписи обновлений всех пяти проверены открытым ключом из `tauri.conf.json` (ключ `FB1E0B4A92ADBEE3`) |
| Тексты лицензий | в MSI (`LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`) и в deb; в пакете агента — `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, юнит systemd |
| Образы Team Server и шлюза | **упали** на шаге SBOM: `sbom-action` не создаёт каталог файла → исправлено. Повторный прогон образов нашёл вторую ошибку: логотип страниц входа брался из `assets/brand/`, а он вне контекста Docker → копия в крейте, тест на совпадение |

## Что сделано к 1.0.0

| Область | Чем подтверждено |
|---|---|
| CI | Linux, Windows, macOS, фронтенд, cargo-deny, админка, Team Server на PostgreSQL 13 и 17, Teams end-to-end |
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
