# Проверки Linux перед выпуском 1.0.0 — 11.12.2026

Ветка `verify/linux-release` от `main` @ `1d5b5d8`. Машина: WSL2 (ядро
6.18.58.1-microsoft-standard-WSL2), Ubuntu 24.04, 4 vCPU / 11 GiB, Docker 29.4.1,
rustc 1.100.0. Параллельно работали другие сборки (общая очередь тяжёлых задач), поэтому
времена ниже — не эталон.

## 1. Сквозной прогон Teams (`tests/teams-e2e/run.sh`, `gateway.sh`)

| Прогон | Результат |
|---|---|
| `run.sh`, первый | **112 / 114**, два FAIL в одном шаге «Подготовить сервер» |
| `gateway.sh` | **45 / 45** |
| `run.sh` после исправления | **114 / 114** |

OpenSSH в контейнере стенда — 9.6p1 (Ubuntu), PostgreSQL 16 (alpine), отладочные сборки.

Первый прогон:

```
FAIL  prepare, broken configuration (fault hook): sshd -t refuses it, restored at once
      (got 'false e2e.session_error null null', expected 'false team.prepare_rolled_back apply done')
FAIL  …and sshd's own words reach the administrator (got '', expected 'true')
```

Причина — гонка в самом тестовом клиенте (`crates/jafari-core/examples/team_e2e.rs`, команда
`prepare`), не в продукте: клиент доверяет новому ключу хоста фикстуры и вызывает
`reconnect`, но `reconnect` отвечает раньше, чем сессия выходит из прежней ошибки, а
`trust_host_key` сам публикует событие. Цикл просыпается от этого события, снова видит ту же
ошибку (с тем же токеном) и считает её новой. Исправление: ошибка с уже доверенным токеном
считается устаревшей, цикл ждёт следующего состояния (коммит `194ee04`). После него —
114 / 114. Гонка редкая (10.12 тот же прогон был зелёным), одним зелёным прогоном её
отсутствие не доказать; повторных прогонов «на измор» не делалось.

## 2. OpenSSH-тесты (`scripts/test-ssh-openssh.sh`)

Первый запуск в рабочем дереве (`.claude/worktrees/…`) упал до тестов:

```
unix_listener: path ".../agent-aa6ee4ec8329ef875/target/ssh-fixture/agent.sock" too long for Unix domain socket
```

Путь сокета ssh-agent длиннее 108 байт. `scripts/ssh-fixture.sh` теперь кладёт сокет в
короткий временный каталог `mktemp -d /tmp/jt-agent.XXXXXX` и удаляет его в `down`
(коммит `e93393e`). После этого всё зелёное, каталог агента и контейнеры убраны:

| Набор | Тестов |
|---|---|
| `jafari-ssh --test openssh` | 7 ok |
| `jafari-sftp --test openssh_sftp` | 9 ok |
| `jafari-core --test sftp_over_session` | 1 ok |
| `jafari-core --test remote_engine` | 7 ok |
| `jafari-core --test log_stream` | 5 ok |
| `jafari-core --test system_tools` | 4 ok |
| `jafari-core --test net_engine` | 4 ok |
| `jafari-core --test remote_k8s` | 3 ok |
| `jafari-tunnels --test openssh` | 2 ok |
| **Всего** | **42 / 42** |

## 3. Пакеты Linux на чистых системах

### 3.1. Сборка

Как в `release.yml`: контейнер `ubuntu:22.04` с теми же системными пакетами
(`libwebkit2gtk-4.1-dev build-essential libxdo-dev libssl-dev libayatana-appindicator3-dev
librsvg2-dev rpm`), rustc 1.100.0, Node 24.24.0, pnpm 12.23.0, затем
`scripts/build-release.sh`. Ключа подписи обновлений нет — сценарий сам это говорит и
собирает без `*.sig` (`TAURI_SIGNING_PRIVATE_KEY not set: installers without updater
signatures`); закрытый ключ для сборки не нужен.

Найдено: `build-release.sh` не учитывал `CARGO_TARGET_DIR` — при общем каталоге сборки
копирование CLI в sidecar падало (`target/release/jafari` нет). Исправлено (коммит `3136c60`).
В CI переменная не задана, на выпуск это не влияло.

Сборка: CLI 4 мин 07 с, приложение 7 мин 54 с (2 ядра; кеш зависимостей был не нужен —
каталог сборки новый). Результат:

| Файл | Размер | SHA-256 |
|---|---|---|
| `Jafari Terminal_1.0.0_amd64.deb` | 27.75 MiB | `d37c8348…3d56936` |
| `Jafari Terminal-1.0.0-1.x86_64.rpm` | 27.76 MiB | `7daa6b31…876abdeb` |
| `Jafari Terminal_1.0.0_amd64.AppImage` | 99.56 MiB | `218711ff…0c0ccdff` |

Зависимости: deb — `libayatana-appindicator3-1, libwebkit2gtk-4.1-0, libgtk-3-0`; rpm —
`libayatana-appindicator3.so.1, libgtk-3.so.0, libwebkit2gtk-4.1.so.0`. Наибольшая версия
glibc, которую требуют `jafari-terminal` и `jafari`, — `GLIBC_2.34`.

### 3.2. deb и rpm в чистых контейнерах

Сценарий проверки (от root в чистом образе): установка пакета штатным менеджером → список
файлов → тексты лицензий → `ldd` без «not found» → `jafari --version` и `--help` от
обычного пользователя → окно под Xvfb 20 с (процесс жив, процессы WebKit запущены, «ui ready»
в журнале, каталог данных `~/.local/share/jafariterminal` с правами `700`) → удаление →
файлов пакета не осталось, данные пользователя остались.

| Система | Установка | Лицензии | `jafari --version` | Окно под Xvfb | Права каталога | Удаление, данные остались |
|---|---|---|---|---|---|---|
| Debian 12 (`apt install ./…deb`, +462 пакета) | ok | ok | `jafari 1.0.0` | ok, ui ready 395 мс | 700 | ok |
| Ubuntu 22.04 (+276) | ok | ok | ok | ok, 336 мс | 700 | ok |
| Ubuntu 24.04 (+291) | ok | ok | ok | ok, 388 мс | 700 | ok |
| Fedora 41 (`dnf install ./…rpm`) | ok | ok | ok | ok, 354 мс | 700 | ok |
| Rocky Linux 9.9 | **нет** | — | — | — | — | — |

Файлы пакета: `/usr/bin/jafari-terminal`, `/usr/bin/jafari`,
`/usr/share/applications/Jafari Terminal.desktop`, иконки `hicolor`,
`/usr/lib/Jafari Terminal/gstreamer-1.0/libgsttauriasset.so` и
`/usr/lib/Jafari Terminal/licenses/{LICENSE, NOTICE, THIRD_PARTY_NOTICES.md}` (11 358, 247 и
1 148 359 байт) — ADR-0040 выполнен для deb и rpm. Внутри каталога данных файлы SQLite
`644`, но сам каталог `700` — посторонним они недоступны.

Rocky 9: `nothing provides libwebkit2gtk-4.1.so.0()(64bit)` и
`libayatana-appindicator3.so.1()(64bit)`. С EPEL и CRB находится `libayatana-appindicator-gtk3`,
но WebKitGTK 4.1 нет вовсе (только `webkit2gtk3` 2.54 с API 4.0). RHEL 9 и совместимые
пакетом `.rpm` не поддерживаются — `INSTALLATION.md` говорил «Fedora / RHEL / openSUSE»;
исправлено (коммит `5ea0c7d`, там же имена файлов 1.0.0 вместо 0.1.0 с пробелами).

В журнале каждого первого запуска — ожидаемое до публикации
`update failed … code="update.not_published"` (через ~15 с после старта приложение
обращается к `releases/latest/download/latest.json`).

### 3.3. AppImage

`--appimage-extract-and-run` от обычного пользователя под Xvfb, 25 с. Тексты лицензий внутри
AppImage — `usr/lib/Jafari Terminal/licenses/` (все три файла).

В голом контейнере AppImage не стартует: `libfontconfig.so.1: cannot open shared object
file`. Так задумано у AppImage (linuxdeploy excludelist): базовые библиотеки рабочего стола
берутся из системы. Не хватало `fontconfig, freetype, harfbuzz, fribidi, Mesa GL/EGL/GLES
(libGLESv2 нужен WebKit), gbm, drm, X11/xcb, wayland-client, expat`, на Fedora ещё
`libgpg-error`, и `ca-certificates` для проверки обновлений. На настольной системе всё это
есть; в `INSTALLATION.md` добавлено одно предложение об этом.

| Система (+ базовые библиотеки рабочего стола) | Результат |
|---|---|
| Ubuntu 24.04 | ok: процесс жив, ui ready 438 мс, каталог данных `700` |
| Debian 12 | ok: ui ready 378 мс, `700` |
| Fedora 41 (+ `libgpg-error`) | ok: ui ready 347 мс, `700` |
| Rocky Linux 9.9 | **нет**: `GLIBC_2.35' not found (required by …/libwebkit2gtk-4.1.so.0)`, `GLIBCXX_3.4.30' not found` — AppImage собран на Ubuntu 22.04 (glibc 2.35), в EL9 — 2.34 |

В режиме `--appimage-extract-and-run` Tauri пишет в журнал
`APPDIR or APPIMAGE environment variable found but this application was not detected as an
AppImage` — обычный запуск через FUSE этим путём не проверялся; как поведёт себя
автообновление AppImage, запущенного без FUSE, не проверено.

### 3.4. Что осталось владельцу

Руками в окне (на настоящей машине с рабочим столом, не в контейнере): SSH (пароль, ключ,
agent, новый/изменённый ключ хоста), SFTP, туннели, локальный терминал, keychain против
vault, обновление поверх предыдущей версии, «Проверить сейчас» — строки таблицы §2
RELEASE_CHECKLIST. Здесь проверено только: установка/удаление, зависимости, файлы, CLI, что
окно поднимается и доходит до «ui ready» и что каталог данных создаётся с правами владельца.

## 4. Helm: чарт Team Server (D-23, D-34)

Инструменты скачаны с официальных страниц выпусков, контрольные суммы сверены
(`sha256sum -c`): Helm 4.3.3 и 3.22.2 (`get.helm.sh`), kind 0.33.0 (GitHub), kubectl 1.37.4
(`dl.k8s.io`).

### 4.1. `helm lint` / `helm template`

| Проверка | Helm 3.22.2 | Helm 4.3.3 |
|---|---|---|
| `helm lint` без значений | 0 failed; только сообщения `required` (publicUrl, секреты) — ожидаемо | то же |
| `helm lint --strict` с параметрами CI (`server.publicUrl`, `secrets.existingSecret=ci`) | ok | ok |
| `helm lint --strict` с файлом значений «как в жизни» (3 реплики, свой реестр и pull secret, Ingress nginx + TLS, `existingSecret`, ресурсы, topologySpread, extraEnv, свой CA-бандл томом) | — | ok |
| `helm template` по умолчанию (секрет создаёт чарт) | — | 7 объектов: PDB, ServiceAccount, ConfigMap, Service, Deployment, Secret, Job |
| `helm template` с файлом значений | — | 7 объектов: …, Ingress вместо Secret; тома, пробы, anti-affinity и spread отрисованы верно |

Единственное замечание линтера — `[INFO] Chart.yaml: icon is recommended`.

### 4.2. Образ

`docker build -f deploy/team-server/Dockerfile -t lin-jafari-team-server:1.0.0 .` (как в
`team-server-image.yml`): сборка прошла, `Config.User` = `10001:10001`,
`docker run --rm … --version` → `jafari-team-server 1.0.0`, 154 МБ. Шаг workflow с
`docker compose config -q` (обычный и с `docker-compose.dev.yml`) — ok.

### 4.3. Установка на kind

Кластер kind `lin-kind` (Kubernetes 1.37.0, один узел), PostgreSQL 17 (alpine) — обычный
Deployment + Service в том же namespace (ADMIN_GUIDE: база в чарт не входит). Шаги
ADMIN_GUIDE §3.2 как написаны: секрет `jafari-team-server` (`database-url`,
`server-secret`), `helm install` без `--wait` (2 пода по умолчанию), `init` одноразовым подом
(`kubectl run --rm -i --restart=Never … -- init …`; `-t` убран — нет терминала). Публикация —
отдельный NodePort-Service стенда (kube-proxy раздаёт запросы обоим подам) на
`http://127.0.0.1:18743` (`server.publicUrl` такой же). Вход и выпуск — тем же кодом, что в
`tests/teams-e2e/run.sh`: `teamctl.py` (браузер: смена пароля, TOTP, cookie + CSRF) и
настоящий клиент Terminal (`team_e2e`).

Результат: **25 / 25**.

```
PASS  helm install (pre-install migrate Job succeeded)
# before init: …-ldbjp 0/1 CrashLoopBackOff 1;…-qkbwl 0/1 CrashLoopBackOff 1;
error: no space yet: run `jafari-team-server init` first
PASS  init as a one-off pod: space, two CAs, owner
PASS  both pods ready after init
PASS  owner sign-in through the Service (password change, TOTP, session)
PASS  owner session works on every request (20 calls spread over both pods)
PASS  certificate issued (serial 1)
PASS  renewals issue new certificates                    (serial 2, 3, 4)
# deleted pod team-jafari-team-server-6bff46877d-ldbjp
# pods now: …-qkbwl 1/1 Running;…-vklk8 0/1 Running;
PASS  readyz through the Service during the replacement (20 calls)
PASS  a new owner login (password + TOTP) with one pod gone
PASS  certificates issued with one pod gone              (serial 5, 6, 7)
PASS  replacement pod ready
PASS  a second Terminal signs in after the replacement, with a certificate
PASS  helm upgrade (pre-upgrade migrate, rolling update)
PASS  helm uninstall
# result: 25 passed, 0 failed
```

Как запросы делились между подами, не измерялось; главное доказательство — шаги после
удаления пода, когда работал только один. Чарт исправлять не пришлось. Строка RELEASE_CHECKLIST §5.4 «Helm, 2 пода; один под
удалён — вход и выпуск работают» выполнена на kind, не на настоящем кластере. Кластер удалён.

Попутно: `kind load docker-image postgres:17-alpine` падает (`ctr: content digest … not
found`) — известная беда kind с многоплатформенными образами в хранилище containerd Docker;
обход — `docker save --platform linux/amd64 … | ctr -n k8s.io images import -`. К чарту не
относится.

Не проверено: Ingress с настоящим контроллером и TLS, кластер из нескольких узлов (разнесение
подов, PDB при drain), секрет, который создаёт сам чарт (`secrets.create`), — только
`helm template`.

## 5. Замеры окна (`tests/performance/bench-window.sh 10` и `30`)

Полный отчёт в формате прошлых замеров —
[`benchmarks/2026-12-11-release-1.0.0-linux.md`](benchmarks/2026-12-11-release-1.0.0-linux.md).
Бинарник из `.deb` 1.0.0, WSLg, тот же WebKitGTK 2.52.6, что 01.12; по 2 полных прогона на N.

Стенд пришлось чинить (3 правки, отдельные коммиты): `xdrive.py` не находил окно с новым
заголовком «‹вкладка› — Jafari Terminal»; вопрос «Закрыть N активных сессий?» не давал
закрыть окно (`seed_bench` его теперь выключает); проверка оставшихся процессов искала путь
профиля в `argv`, а он в окружении, и всегда давала 0.

| Показатель | 01.12 | 11.12 |
|---|---|---|
| PSS в простое | 249–251 MiB | **307–314 MiB** (+23–25 %) |
| 10 сессий, вкладки открыты | 296.1 MiB | **364–379 MiB** (+23–28 %) |
| 30 сессий, вкладки открыты | 326.6 MiB | **418–419 MiB** (+28 %) |
| CPU с сессиями | 1.0 % | **1.7–1.9 %** |
| Флуд 14.9 МБ | 4.9–5.2 с | 3.9–4.2 с (лучше) |
| Холодный старт | 799–820 мс | 576–1047 мс |
| Осталось после закрытия | 0 процессов / 0 соединений | 0 / 0 |

**Регрессия**: память и CPU с сессиями выросли; ориентир спецификации «10 сессий
250–350 MB» на этом стенде больше не выполняется. Причина не искалась.

## 6. Что не покрыто

- GUI вручную: SSH/SFTP/туннели, связка ключей (Secret Service), обновление поверх старой
  версии, трей — на настоящем рабочем столе (не Xvfb/WSLg).
- RHEL/Rocky/Alma 9: пакет не ставится (нет WebKitGTK 4.1), AppImage не запускается
  (glibc 2.34). Записано в INSTALLATION.md как «не поддерживается».
- Подписанные сборки и `latest.json`: собиралось без ключа подписи (как в CI без секретов).
- Helm: Ingress с настоящим контроллером и TLS, многоузловой кластер, drain узла, секрет из
  самого чарта; Compose-healthcheck.
- Замеры окна только на WSLg; 8-часовой soak не запускался; причина регрессии памяти/CPU не
  найдена.
- Windows и macOS не проверялись.
