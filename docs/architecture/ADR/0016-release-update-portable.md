# ADR-0016: Версии, сборки, обновления и Portable Mode

- Статус: Accepted
- Дата: 2026-12-01
- Этап: Phase 10

## Контекст

Нужно выпускать Jafari Terminal Desktop и Jafari Terminal CLI для Windows, Linux и macOS, обновлять их без
потери данных, поддержать Portable Mode (флешка, общий компьютер — threat model T23) и
при этом остаться local-first: без аккаунтов, облака и обязательной сети. Публиковать что-
либо без разрешения владельца нельзя; подписи кода (сертификаты Windows/Apple) пока нет.

## Решение

### Версии
- **SemVer, одна версия на весь продукт**: `[workspace.package].version` в `Cargo.toml`,
  `tauri.conf.json` и все `package.json`. `node scripts/version.mjs check|set|show`;
  проверка — в CI и первым шагом `scripts/build-release.sh`.
- Пока продукт до 1.0, ломающие изменения формата данных допускаются только с миграцией.
- `CHANGELOG.md` — по разделам версий; тег релиза `vX.Y.Z`.

### Сборки и инсталляторы
- `scripts/build-release.sh` собирает CLI, кладёт его как sidecar Tauri
  (`binaries/jafari-<triple>`), затем `tauri build` с `tauri.release.conf.json` поверх
  основного конфига. Так CLI ставится рядом с Desktop всеми инсталляторами, а обычные
  `cargo build`/тесты не зависят от наличия собранного CLI.
- Форматы: Linux — `.deb`, `.rpm`, AppImage; Windows — NSIS (`currentUser`, без прав
  администратора) и MSI; macOS — `.app` и `.dmg` (macOS 11+).
- Workflow `.github/workflows/release.yml` собирает их на трёх ОС **по ручному запуску**
  и кладёт в артефакты прогона. Публикации релиза в нём нет (решение владельца).

### Обновления
> С 1.0.0 заменено [ADR-0036](0036-auto-update.md): встроенное автообновление через Tauri
> updater с согласия пользователя. Миграция данных и резервная копия базы — как ниже.

- **Приложение не обращается в сеть само** (ни проверки обновлений, ни телеметрии).
  Обновление = установка пакета новой версии поверх старой; пакетные менеджеры (`apt`,
  `dnf`), MSI/NSIS и замена `.app` делают это штатно. Встроенный автообновлятор
  (Tauri updater) отложен: ему нужны ключ подписи обновлений, место публикации и согласие
  владельца на сетевую функцию; добавлять его без них — заглушка.
- **Данные переживают обновление**: они лежат вне каталога программы. Схема SQLite
  мигрирует вперёд при первом запуске новой версии; **перед миграцией делается копия
  базы** `jafari-terminal.sqlite.v<N>.bak` (реализовано в Phase 1); база новее программы не
  открывается (отказ вместо порчи данных при откате). CLI и Desktop одной версии; если
  версии разошлись, младший бинарь откажется открывать мигрированную базу.
- Протокол CLI ↔ Desktop версионирован (`v: 1`); несовпадение — понятная ошибка.

### Portable Mode
- Включается файлом `jafari-terminal-portable` рядом с исполняемым файлом. Все данные — в
  `jafari-terminal-data/` там же: база, vault, логи сессий и приложения, хранилище WebView
  (`jafari-terminal-data/webview`), геометрия окна (`jafari-terminal-data/data/window-state.json`,
  ADR-0018; плагин `window-state` при сохранении всё равно создаёт пустой каталог
  конфигурации ОС — приложение удаляет его на выходе, если сам его создал). Порядок выбора каталога: `JAFARI_TERMINAL_HOME` → Portable →
  каталоги ОС.
- **OS keychain в Portable Mode не используется**: секреты сохраняются только в vault с
  мастер-паролем (Argon2id + XChaCha20-Poly1305), который лежит рядом с данными (T23).
- CLI, положенный рядом, видит тот же каталог (общий `Paths::detect`).
- Portable-архивы: Windows — zip из `jafari-terminal.exe`, `jafari.exe`, `jafari-terminal-portable`
  (WebView2 должен быть в системе); Linux — AppImage + `jafari-terminal-portable` рядом с ним.

### Подпись
- Без сертификатов сборки не подписаны: Windows SmartScreen и macOS Gatekeeper будут
  предупреждать (обход описан в INSTALLATION). Подпись (Authenticode, Apple Developer ID +
  нотаризация) и контрольные суммы SHA-256 — пункты RELEASE_CHECKLIST перед первой
  публикацией.

## Рассмотренные альтернативы
- *Tauri updater сразу.* Требует ключей, хостинга и сетевой функции — нет решений
  владельца. Добавить позже, выключенным по умолчанию.
- *Portable по флагу командной строки.* Ярлыки и двойной клик теряют флаг; файл-маркер
  надёжнее и виден пользователю.
- *Отдельные версии Desktop и CLI.* Общая база и протокол требуют одной версии.

## Проверка
`paths::tests::resolution_order`, `core::tests::portable_*`,
`storage::tests::backs_up_an_older_schema_before_migrating`, `refuses_a_newer_schema`,
`scripts/version.mjs` (check/set/ошибки), сборка `.deb`/`.rpm`/AppImage и запуск из
распакованного пакета на чистом `HOME` (RELEASE_CHECKLIST, отчёт Phase 10).
