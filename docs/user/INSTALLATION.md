# Установка Jafari Terminal

Jafari Terminal — это два приложения из одного пакета: **Jafari Terminal Desktop** (`jafari-terminal`, окно)
и **Jafari Terminal CLI** (`jafari`, команда терминала). Аккаунт, интернет и облако не нужны:
в личном режиме всё хранится на вашем компьютере. Аккаунт появляется, только если вы сами
войдёте в команду своей компании ([командный режим](../teams/USER_GUIDE.md)) — тогда данные
команды лежат на её собственном сервере.

> Установщики Windows пока **не подписаны** сертификатом разработчика: SmartScreen покажет
> предупреждение — ниже сказано, как его пройти. Проверяйте скачанные файлы по списку
> `SHA256SUMS.txt` из релиза; сам список подписан — [как проверить](VERIFY.md).
>
> **macOS в 1.0.0 не выпускается:** для неё нужны сертификат Apple Developer ID и
> нотаризация. Она появится в одном из следующих выпусков; собрать из исходников на Mac можно
> и сейчас (`./deploy.sh build --release`), такая сборка не подписана.

## Системные требования

| ОС | Минимум | Что должно быть в системе |
|---|---|---|
| Linux x86_64 | Ubuntu 22.04 / Debian 12 / Fedora 39 или новее (RHEL/Rocky/Alma 9 не поддерживаются) | WebKitGTK 4.1 (`libwebkit2gtk-4.1-0`), GTK 3 — пакеты `.deb`/`.rpm` подтянут их сами |
| Windows x86_64 | Windows 10 21H2, Windows 11 | Microsoft Edge WebView2 Runtime (в Windows 11 есть; установщик NSIS скачает его при отсутствии) |
| macOS | не выпускается в 1.0.0 | — |

Проверено на сборочной машине: Linux (WSL2, Ubuntu 24.04). Windows собирается в CI, но на
реальных машинах ещё не проверялась — см. [RELEASE_CHECKLIST](../release/RELEASE_CHECKLIST.md).

## Linux

### Debian / Ubuntu (`.deb`)

```bash
sudo apt install ./Jafari.Terminal_1.0.0_amd64.deb
jafari-terminal &          # или «Jafari Terminal» в меню приложений
jafari --version
```

Ставится в `/usr/bin/jafari-terminal`, `/usr/bin/jafari`, ярлык `/usr/share/applications`,
иконки `hicolor`, тексты лицензий — `/usr/lib/Jafari Terminal/licenses/` (так же в `.rpm`).

### Fedora / openSUSE (`.rpm`)

```bash
sudo dnf install ./Jafari.Terminal-1.0.0-1.x86_64.rpm
```

RHEL 9 и совместимые (Rocky, Alma) не поддерживаются: в их репозиториях, даже с EPEL и
CRB, нет WebKitGTK 4.1 (`libwebkit2gtk-4.1.so.0`, есть только 4.0), а AppImage собран на
Ubuntu 22.04 и требует glibc 2.35 (в RHEL 9 — 2.34).

### AppImage (без установки)

```bash
chmod +x Jafari.Terminal_1.0.0_amd64.AppImage
./Jafari.Terminal_1.0.0_amd64.AppImage
```

CLI внутри AppImage не выносится в `PATH`; для CLI используйте пакет или Portable-архив.
AppImage, как принято, берёт из системы базовые библиотеки рабочего стола (fontconfig,
freetype, harfbuzz, Mesa GL/EGL/GLES, X11/xcb, wayland-client): на настольной системе они
есть, в минимальном контейнере или на сервере без графики их нужно поставить.

## Windows

- **Установщик `.exe` (NSIS)** — ставит для текущего пользователя, без прав администратора,
  по умолчанию в `%LOCALAPPDATA%\Jafari Terminal\` (каталог можно выбрать). При предупреждении SmartScreen: «Подробнее» →
  «Выполнить в любом случае».
- **`.msi`** — для развёртывания администратором (групповые политики, Intune).
- CLI: `jafari.exe` в каталоге установки (рядом с `jafari-terminal.exe`). Добавьте этот каталог в `PATH`,
  чтобы вызывать `jafari` из любого терминала.

## macOS

В 1.0.0 установщика для macOS нет (см. выше). Собранная из исходников `.dmg`: перетащите
**Jafari Terminal** в «Программы»; первый запуск неподписанной сборки — правый клик по
приложению → «Открыть» → «Открыть». CLI лежит внутри пакета:

```bash
sudo ln -s "/Applications/Jafari Terminal.app/Contents/MacOS/jafari" /usr/local/bin/jafari
```

## Portable Mode

Для флешки или чужого компьютера: положите рядом с исполняемым файлом пустой файл
`jafari-terminal-portable`. Тогда **все** данные (база, vault, журналы, данные WebView) хранятся в
каталоге `jafari-terminal-data` рядом с программой, а системное хранилище паролей (keychain) не
используется — пароли сохраняются только в vault с мастер-паролем.

```text
JafariTerminal/
├── jafari-terminal(.exe)
├── jafari(.exe)
├── jafari-terminal-portable          ← маркер (может быть пустым)
└── jafari-terminal-data/             ← создаётся при первом запуске
```

На Linux так же работает AppImage: `jafari-terminal-portable` кладётся рядом с файлом `.AppImage`…
но CLI из AppImage недоступен, поэтому для полного Portable на Linux распакуйте `.deb`
(`dpkg-deb -x`) и возьмите оба бинаря из `usr/bin`.

## Где лежат данные

| ОС | База и vault | Журналы приложения |
|---|---|---|
| Linux | `~/.local/share/jafariterminal/` | `~/.cache/jafariterminal/logs/` |
| Windows | `%LOCALAPPDATA%\Jafari\Jafari Terminal\data\` | `%LOCALAPPDATA%\Jafari\Jafari Terminal\cache\logs\` |
| macOS | `~/Library/Application Support/dev.Jafari.Jafari-Terminal/` | `~/Library/Caches/dev.Jafari.Jafari-Terminal/logs/` |
| Portable | `jafari-terminal-data/data/` | `jafari-terminal-data/logs/` |

Кроме того, WebView хранит своё (кэш, мелкие настройки интерфейса) в каталоге по
идентификатору приложения: `~/.local/share/dev.jafari.terminal` и `~/.cache/dev.jafari.terminal`
(Linux), `%LOCALAPPDATA%\dev.jafari.terminal` (Windows), `~/Library/WebKit/dev.jafari.terminal`
(macOS). Секретов там нет. В Portable Mode — `jafari-terminal-data/webview`.

Размер, положение и развёрнутость окна (главного, «Настроек» и «Диагностики») хранятся в
`window-state.json` рядом с базой (в Portable Mode — `jafari-terminal-data/data/window-state.json`).
Удалите файл, чтобы окна открылись в размере по умолчанию.

Переменная `JAFARI_TERMINAL_HOME=<каталог>` переносит всё в указанный каталог (для тестов и
нескольких независимых профилей). Каталоги создаются с правами только для владельца.
Одновременно работает только один экземпляр Jafari Terminal Desktop: пока он запущен, запуск с другим
`JAFARI_TERMINAL_HOME` (или Portable-копии) лишь выводит вперёд уже открытое окно.

## Обновление

Jafari Terminal проверяет новую версию при запуске и раз в сутки и предлагает её
установить: «Установить и перезапустить» скачивает обновление, проверяет его подпись,
закрывает терминалы, SSH-сессии и туннели, устанавливает и перезапускает приложение. Без
вашего согласия ничего не скачивается; проверку можно выключить в **Настройки →
Обновления**, там же — «Проверить сейчас».

- Windows (NSIS, MSI), Linux AppImage — обновляются сами.
- Linux deb/rpm — сами, с запросом пароля администратора (`pkexec`).
- Portable-версия (кроме AppImage) — вручную: приложение откроет страницу загрузки.

Вручную: установите пакет новой версии поверх старой (`apt install ./новый.deb`, новый
`.exe`/`.msi`, замена приложения в «Программах»). Данные не затрагиваются. При первом запуске
новая версия обновляет схему базы и перед этим сохраняет копию
`jafari-terminal.sqlite.v<N>.bak`.

Откат на старую версию после обновления схемы не поддерживается: старая программа
откажется открывать новую базу (данные не портятся). Для отката верните копию
`jafari-terminal.sqlite.v<N>.bak` на место `jafari-terminal.sqlite`.

## Удаление

| Способ установки | Удалить программу |
|---|---|
| `.deb` | `sudo apt remove jafari-terminal` |
| `.rpm` | `sudo dnf remove jafari-terminal` |
| Windows | «Параметры → Приложения → Jafari Terminal → Удалить» |
| macOS | удалить «Jafari Terminal» из «Программ» |
| Portable / AppImage | удалить папку / файл |

Удаление программы **не трогает ваши данные** (профили, known hosts, vault, логи). Чтобы
стереть и их, удалите каталоги из таблицы «Где лежат данные», а сохранённые пароли — в
системном хранилище (записи службы `dev.jafari.terminal` в Seahorse / «Диспетчере учётных данных
Windows» / «Связке ключей») или из Jafari Terminal Desktop до удаления (профиль → «Забыть пароль»).
