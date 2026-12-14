# Toolchain

Состояние на **2026-11-30** (Phase 0). Все версии ниже проверены командами на машине
разработки или запросом к crates.io / npm registry в этот день.

## 1. Машина разработки (проверено)

| Компонент | Значение |
|---|---|
| ОС | Ubuntu 24.04.4 LTS в WSL2, ядро `6.18.58.1-microsoft-standard-WSL2` |
| CPU / RAM | Intel Core i5-12400, 4 vCPU (2 потока на ядро) / 11.7 GiB (свободно обычно ~4 GiB) |
| GUI | WSLg: `DISPLAY=:0`, `WAYLAND_DISPLAY=wayland-0` |
| Rust | rustc / cargo **1.100.0**, rustup 1.29.3, target `x86_64-unknown-linux-gnu` |
| Rust-инструменты | rustfmt, clippy, rust-analyzer; **cargo-deny 0.22.2** (установлен в Phase 0) |
| C/C++ | gcc 13.3.0, clang 21.0.0, pkg-config 1.8.1, OpenSSL 3.0.13 (dev-заголовки есть) |
| Node | по умолчанию **20.20.2** (не подходит); через nvm доступны 22.23.2, **24.21.0**, 26.13.1 |
| Пакетные менеджеры JS | pnpm 12.23.0, npm 10.8.2 (11.19.0 с Node 24), yarn 1.22.22 |
| Docker | 29.4.1 (используется для тестового OpenSSH-сервера) |
| OpenSSH-клиент | 9.6p1 (`ssh`, `ssh-agent`, `ssh-keygen`, `ssh-add`) |
| bash | 5.2.21 |
| WebKitGTK | установлен перед Phase 1: webkit2gtk-4.1 **2.52.6**, gtk+-3.0 3.24.41, libsoup-3.0 3.4.4 |
| Отсутствует | `webkit2gtk-driver` (WebKitWebDriver, нужен для app-E2E через `tauri-driver`), zsh, xdotool |
| Windows-хост | бинарники Windows доступны через WSL interop, Rust на стороне Windows не установлен |

`npx @tauri-apps/cli@2.13.0 info` (Node 24): всё ✔, кроме `webkit2gtk-4.1: not installed`.

## 2. Что нужно сделать до Phase 1 (требует sudo)

Пакеты Tauri 2 для Debian/Ubuntu (сверить с https://v2.tauri.app/start/prerequisites/):

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

Проверка после установки:

```bash
pkg-config --modversion webkit2gtk-4.1
source ~/.nvm/nvm.sh && nvm use 24 && npx @tauri-apps/cli@2.13.0 info
```

## 3. Целевые версии для Phase 1

| Область | Версия | Как фиксируется |
|---|---|---|
| Rust | 1.100.0 stable, edition 2024 | `rust-toolchain.toml` |
| Tauri | 2.13.x (`tauri`, `tauri-build` 2.8.x, `@tauri-apps/cli`/`api` 2.13.x) | `Cargo.toml`, `package.json` |
| Tokio | 1.54 | `Cargo.toml` |
| russh / russh-sftp | 0.65.x / 4.0.x (Phase 3) | точная минорная версия |
| portable-pty | 0.9.0 (Phase 2) | ADR-0004 |
| rusqlite | 0.43 (`bundled`), rusqlite_migration 2.9 | `Cargo.toml` |
| keyring-core + stores | 1.1 / 1.x (Phase 3) | ADR-0006 |
| ts-rs | 12.0 | ADR-0007 |
| tracing / tracing-subscriber / tracing-appender | 0.1.44 / 0.3.23 / 0.2.5 | `Cargo.toml` |
| thiserror / serde / clap | 2.0 / 1.0 / 4.6 (clap — Phase 9) | `Cargo.toml` |
| Node | 24 LTS | `.nvmrc`, `engines` |
| pnpm | 12.x | `packageManager` в `package.json` |
| TypeScript | 6.0.x (не 7 — см. ADR-0012) | `package.json` |
| React / Vite / Tailwind / Zustand | 19.3 / 8.4 / 4.3 / 5.1 | `package.json` |
| Vitest / Playwright | 5.1 / 1.65 | `package.json` |
| xterm.js | `@xterm/xterm` 6.0 + аддоны (Phase 2) | ADR-0008 |

## 4. Предпосылки для других ОС (проверяются в CI, Phase 1)

- **Windows 10/11**: Visual Studio Build Tools (workload «Desktop development with C++»),
  WebView2 Runtime (в Windows 11 предустановлен), Rust target `x86_64-pc-windows-msvc`.
  Проверить, нужен ли NASM для `aws-lc-sys` (крипто-бэкенд russh) — при проблемах
  переключиться на feature `ring` (ADR-0002).
- **macOS**: Xcode Command Line Tools. Для доступа к Keychain без постоянных запросов
  нужна подпись приложения (Phase 10).
- **Linux**: WebKitGTK 4.1 и пакеты из раздела 2 (аналоги для Fedora/Arch — по ссылке Tauri).

Собрать Windows-бинарь из этого WSL нельзя (нет MSVC-тулчейна и Rust на Windows-стороне),
поэтому Windows и macOS проверяются в CI (GitHub Actions: `windows-latest`,
`macos-latest`, `ubuntu-24.04`) в репозитории `startupjafari/jafari-terminal`.

Git на машине разработки: remote `git@github-startup:startupjafari/jafari-terminal.git`
(алиас `github-startup` в `~/.ssh/config` аутентифицирует аккаунт `startupjafari`;
ключ по умолчанию принадлежит другому аккаунту). Автор коммитов в этом репозитории —
`startupjafari <221610237+startupjafari@users.noreply.github.com>` (локальный git config).

## 5. Ресурсы сборки (измерено)

- Прототип Phase 0 (293 crate, release): холодная сборка **1 мин 57 с**
  (user 4 мин 59 с), каталог `target` — **690 MiB**, бинарь — 11 MiB (stripped).
- Tauri добавит ещё несколько сотен crate → холодная сборка займёт несколько минут.
  При нехватке RAM (свободно ~4 GiB) ограничивать параллелизм `CARGO_BUILD_JOBS=2`.

## 6. Команды разработки (Phase 1+)

```bash
./deploy.sh doctor                      # инструменты, версии, свободные порты
./deploy.sh up                          # Desktop в режиме разработки (Vite :5174 + Tauri); Node 24 из .nvmrc и
                                        # pnpm install скрипт делает сам
./deploy.sh build                       # debug-сборка Desktop без инсталляторов; --release — инсталляторы
./deploy.sh test                        # то же, что CI: JS и Rust (ниже — отдельные команды)

cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                  # + перегенерация TS-типов в packages/shared-types
cargo deny check advisories bans licenses sources

pnpm -r lint && pnpm -r typecheck && pnpm -r test && pnpm format:check
node scripts/check-js-licenses.mjs      # лицензии JS-зависимостей (ADR-0011)
```

На машине разработки сборки запускаются с `CARGO_BUILD_JOBS=3` (≈4 GiB свободной RAM).
Холодная release-сборка Desktop: **2 мин 20 с**, бинарь 11 MiB.

CI: `.github/workflows/ci.yml` — матрица ubuntu-24.04 / windows-latest / macos-latest
(fmt, clippy, тесты, сверка сгенерированных типов, debug-сборка Tauri), отдельные jobs
для фронтенда и `cargo deny` (+ еженедельно по расписанию). Actions закреплены по SHA.

## 7. Команды Phase 0

```bash
# Прототип: поднимает 2 контейнера OpenSSH, ssh-agent, гоняет 24 проверки, всё удаляет за собой
prototypes/phase0-core/run.sh

# Стресс-тест процедуры закрытия PTY (без Docker)
cd prototypes/phase0-core && cargo build --release && JAFARI_TERMINAL_PTY_REPEAT=100 ./target/release/jafari-terminal-phase0-core-spike

# Аудит лицензий и advisory
cd prototypes/phase0-core && cargo deny check advisories licenses sources

# Форматирование и линт прототипа
cd prototypes/phase0-core && cargo fmt --check && cargo clippy --release -- -D warnings

# Окружение Tauri
source ~/.nvm/nvm.sh && nvm use 24 && npx @tauri-apps/cli@2.13.0 info
```

## 8. Лицензии

Продукт — Apache-2.0 (ADR-0040). Политика зависимостей — ADR-0011: только permissive-лицензии,
copyleft запрещён. Конфигурация cargo-deny — `deny.toml` в корне (исключения MPL-2.0 — ADR-0013).
Тексты лицензий сторонних компонентов для установщиков: `node scripts/third-party-notices.mjs`
(вызывается при `./deploy.sh build --release`; результат в `apps/desktop/src-tauri/licenses/`, не в git).
