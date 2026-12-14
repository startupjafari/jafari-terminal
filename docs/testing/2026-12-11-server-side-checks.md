# Серверные проверки командного режима, 11.12.2026

Пункты 40, 42 (с D-36), 43, 45, 46 чек-листа выпуска (`docs/release/RELEASE_CHECKLIST.md`, §5).
Всё запускалось локально в контейнерах Docker (WSL2), на ветке `verify/linux-stand` от `main`
@ 1d5b5d8. Реальной инфраструктуры не касались.

## Как повторить

Сценарии лежат в `tests/teams-e2e/server-checks/`, каждый сам поднимает и в конце убирает свои
контейнеры (имена `srv-*`, сеть `srv-checks`):

```bash
export JAFARI_CHECKS_DIR=~/.cache/jafari-team-server-checks   # сборки, пакеты, тестовый УЦ, журналы
tests/teams-e2e/server-checks/agent-systemd.sh [rocky9] [debian12]   # п. 42, D-36
tests/teams-e2e/server-checks/server-systemd.sh                      # п. 43
tests/teams-e2e/server-checks/oidc.sh                                # п. 40
tests/teams-e2e/server-checks/siem.sh                                # п. 45
tests/teams-e2e/server-checks/offline.sh [A] [B]                     # п. 46
```

Нужны Docker, `nfpm` (для пакетов агента), `jq`, `openssl`; для `oidc.sh` — сборка примера
`jafari-core` `team_e2e` (делает сам). `JAFARI_CHECKS_KEEP=1` оставляет контейнеры для
разбора; выводы `systemctl status`, `systemd-analyze` и журналы — в `$JAFARI_CHECKS_DIR/logs`.

Общее устройство: образ Team Server собран из этого клона по ADMIN_GUIDE §3
(`deploy/team-server/Dockerfile`), работает с собственным TLS (§5.1) под именем `srv-ts`;
сертификаты выпущены тестовым УЦ (`openssl`, P-256). Сторону людей изображает контейнер
Ubuntu 24.04: «браузер» — `tests/teams-e2e/teamctl.py` и `oidc_browser.py`, вход сотрудника —
`member-cert.sh` (те же шаги, что делает Terminal по API.md §3–§4: вход, подтверждение кода,
ключ устройства, доказательство `SSHSIG` через `ssh-keygen -Y sign`, сертификат), SSH —
обычный OpenSSH-клиент с `@cert-authority` CA хостов в `known_hosts` (как Terminal: хост
проверяется по сертификату, без доверия при первом входе).

## Версии

| Что | Версия |
|---|---|
| Docker (хост) | 29.4.1, WSL2, ядро 6.18 |
| Rust | 1.100.0 |
| Team Server, агент | 1.0.0 (этот клон) |
| Агент: сборка | release, Ubuntu 20.04 (glibc 2.31), как в `deploy/single-host/team.sh` (теперь `deploy.sh server`) |
| Пакеты агента | nfpm 2.49.1 по `packaging/team-agent/nfpm.yaml`: `jafari-team-agent_1.0.0-1_amd64.deb`, `jafari-team-agent-1.0.0-1.x86_64.rpm` |
| Rocky Linux | 9.9, systemd 252, OpenSSH 9.9p1 (`rockylinux/rockylinux:9-ubi-init`) |
| Debian | 12, systemd 252.39, OpenSSH 9.2p1 |
| PostgreSQL | 17.12 (`postgres:17-bookworm`) |
| Keycloak | 26.0.8 |
| rsyslog | 8.2302.0 (gtls) |
| Docker без сети (п. 46) | `docker:29-dind` 29.10.2, Compose 5.8.1 |

## Итог

| Пункт | Результат |
|---|---|
| 42 + D-36. Агент на RHEL-подобной системе и Debian под systemd | **Сделано**, 47/47 (оба дистрибутива) |
| 43. Team Server бинарником под systemd по §3.3 | **Сделано**, 23/23; §3.3 в том виде, как был написан, не работал — исправлен |
| 40. Вход через Keycloak (OIDC) | **Сделано**, 16/16 — веб-админка и вход Terminal |
| 45. Экспорт в SIEM | **Сделано**, 21/21 — syslog по TLS и webhook |
| 46. Без интернета и ручная подготовка сервера | **Сделано**, 19/19 |

Последний прогон — все пять сценариев подряд на коммите 80b59df (после всех исправлений,
образ пересобран): 126 проверок, 0 отказов; тест `jafari-team-agent --test packaging`,
`cargo clippy -p jafari-team-server --all-targets -D warnings` и `cargo test -p
jafari-team-server --lib` (155) — зелёные. Отметки в `RELEASE_CHECKLIST.md` не ставились —
это решение ведущего.

## 42 + D-36. Агент под systemd (`agent-systemd.sh`)

Контейнеры Rocky Linux 9 и Debian 12 с systemd в роли PID 1 (`--privileged --cgroupns=private`,
`/run` в tmpfs) и штатным OpenSSH. Агент поставлен **пакетом** (rpm через `dnf install`, deb
через `apt-get install`), сервер подключён **командой из админки** (`installCommand` из
`POST …/servers/{id}/enroll`, три строки с here-document и `systemctl enable --now`), к ней
добавлен `--ca-file` — так §9.1 велит для внутреннего УЦ.

Проверено на обоих:

- после установки пакета служба `enabled`, но не запущена (`ConditionPathExists` — до `enroll`
  делать нечего); после команды из админки — `active`;
- `systemd-analyze security jafari-team-agent`: **2.5 OK** на обоих (полный вывод — в
  `logs/<дистрибутив>-analyze-security.txt`). Оставшиеся пункты — ожидаемые для агента,
  работающего от root: `User=` (root), `CAP_KILL`, `CAP_DAC_*`, `CAP_CHOWN|FOWNER`,
  `ProtectProc=`/`ProcSubset=` (полный `/proc` нужен намеренно), `PrivateNetwork=`,
  `PrivateUsers=`, `AF_NETLINK`/`AF_UNIX`/`AF_INET*`, `IPAddressDeny=`, `UMask=`;
  `systemd-analyze verify` замечаний к юниту не имеет;
- агент применил набор: ключ CA пользователей, метки, KRL, сертификат хоста; `sshd -t`
  проходит; `sshd -T` показывает командные настройки; `jafari-team-agent status` — код 0;
- **перечитывание `sshd` из песочницы**: в журнале юнита `sshd` (Rocky) / `ssh` (Debian) есть
  `Reloading`/`Reloaded` от systemd, в журнале агента ни ошибок, ни предупреждений —
  `systemctl reload` через `AF_UNIX` при `ProtectSystem=strict`, фильтре системных вызовов и
  наборе из пяти возможностей работает;
- события входа читаются из **journald** (`_UID=0`, `_COMM=sshd`): `sshd.accepted` в журнале
  пространства привязан к участнику;
- вход участника по сертификату под `deploy` проходит, хост узнаётся по сертификату хоста;
- **отключение участника** (`active: false`) при интервале опроса 5 с: новый вход тем же
  сертификатом отклоняется через 3–4 с; обе открытые сессии (команда без терминала и сессия
  с терминалом `-tt`) разорваны через 3 с (`Connection … closed by remote host`), в журнале
  `sshd.terminated` с причиной `key SHA256:… revoked; SIGTERM`, затем `sshd.rejected`;
- после разрыва команда сессии с терминалом завершилась (SIGHUP), а команда, запущенная **без
  терминала**, продолжила работать сиротой. Это совпадает с замыслом («завершается соединение
  SSH, а не всё, что из него запущено»), но в ADMIN_GUIDE этот случай не был назван —
  дописан в §9.1;
- `systemctl restart jafari-team-agent` — служба снова исправна.

Наблюдения:

- Между отключением и применением KRL (до одного интервала опроса) `sshd` ещё принимает
  отозванный сертификат — в журнале видно 4 входа за эти секунды. Это ожидаемо и описано
  («отзыв доходит за интервал опроса»).
- **SELinux:** в контейнере его не включить (ядро WSL2 без SELinux, `getenforce` нет).
  Поведение агента на RHEL 9 с SELinux в режиме enforcing **не проверено**: контекст
  `/etc/ssh/jafari-team/*` и запуск `journalctl`/`systemctl` из `unconfined_service_t` нужно
  проверить на ВМ.
- systemd < 247 (Ubuntu 20.04: `ProtectProc`/`ProcSubset` — неизвестные ключи) не проверялся;
  обычная ВМ вместо контейнера — тоже; `install.sh` без пакета здесь не запускался.

D-36 в `OPEN_DETAILS.md` обновлён: проверенное перечислено, открытым остаётся только это.

## 43. Team Server бинарником под systemd (`server-systemd.sh`)

Чистый Debian 12 с systemd, PostgreSQL 17 — отдельный контейнер, nginx с TLS — ровно пример
§5. Сценарий **вырезает оба блока `bash` из §3.3 самого руководства** и выполняет их как
есть (только `journalctl -f` сделан не бесконечным), так что расхождение текста и
действительности снова поймается. Бинарник и собранная админка взяты из образа этого клона и
положены по путям, которые подразумевает руководство (`target/release/…`,
`apps/team-admin/dist`).

Что не работало по написанному и исправлено в ADMIN_GUIDE §3.3:

- `install -m 0755 jafari-team-server /usr/local/bin/` — из корня клона такого файла нет:
  `cargo build --release` кладёт его в `target/release/`. Теперь строка с этим путём, а
  сборка админки названа командой (`pnpm install --frozen-lockfile && pnpm --dir
  apps/team-admin build`).
- «`JAFARI_TEAM_LISTEN` оставьте по умолчанию» — но копируемый `.env.example` задаёт
  `0.0.0.0:8080` (значение для контейнера), и сервер слушал бы все адреса мимо прокси.
  Теперь сказано закомментировать строку; заодно — что строки только для Compose сервер не
  читает.

Проверено после этого:

- `init` от пользователя службы (`sudo -u jafari-team env $(…) jafari-team-server init`)
  печатает адрес входа, начальный пароль и оба CA; `systemctl enable --now` — служба
  `active`, перед стартом `ExecStartPre=… migrate` завершился с кодом 0;
- процесс работает от `jafari-team`, слушает только `127.0.0.1:8080`, снаружи доступен
  через nginx (`/readyz` — 200, `/` — веб-админка);
- вход владельца через nginx (начальный пароль из `init` → смена → TOTP), участник,
  политика, выпуск сертификата (`alice@acme/…`, проверен `ssh-keygen -L`);
- `systemctl restart` — сессия участника жива, новый сертификат выдан; **перезапуск всей
  машины** (`docker restart`) — служба поднялась сама, CA и сессии те же, владелец входит
  снова; цепочка журнала цела; ошибок в журнале службы нет;
- `systemd-analyze security jafari-team-server`: **1.3 OK** (оставшиеся пункты:
  `RemoveIPC=`, `RootDirectory=`, `AF_UNIX`/`AF_INET*`, `ProcSubset=`, `PrivateNetwork=`,
  `PrivateUsers=`, `DeviceAllow=`, `IPAddressDeny=`); `systemd-analyze verify` — без
  замечаний.

Замечание без исправления: в §3.3 `env $(grep … | xargs)` на время `init` показывает секрет
сервера в списке процессов. Для одной команды на свежей машине это терпимо; можно вместо
этого задать `JAFARI_TEAM_SECRET_FILE`.

## 40. Вход через Keycloak (`oidc.sh`)

Keycloak 26.0.8 по HTTPS (сертификат тестового УЦ), настройка **по шагам §6.2** через
`kcadm.sh`: realm, клиент `jafari-team-server` с аутентификацией клиента и только Standard
flow, адрес возврата, PKCE S256, mapper Group Membership на собственном scope клиента
(`groups`, без полного пути, в ID-токене). Владелец сохраняет издателя, клиента, секрет,
`groupsClaim` и автосоздание через `PUT /api/v1/admin/settings` (таблица §6).

- Издатель `http://…` не на обратной петле отклоняется (400) — как сказано в §6.
- Секрет клиента в ответе настроек не показывается; `meta.oidcEnabled` — `true`.
- **Веб-админка:** alice (заранее добавлена владельцем администратором) входит через
  Keycloak — код авторизации с PKCE, возврат на `/auth/oidc/callback`, cookie сессии;
  учётка связана с IdP, роль `admin`, группы IdP `[devops]` пришли; админский API доступен;
  в журнале `member.login` с методом `oidc`.
- **Terminal:** настоящий клиент ядра (`jafari-core` пример `team_e2e` — тот же код, что у
  Desktop и CLI) начинает вход; «браузер» открывает его страницу, идёт по ссылке единого
  входа в Keycloak, возвращается и вводит код из Terminal. bob (не приглашён) создан
  автоматически участником, его группа `interns` пришла и по политике на группу IdP дала
  сертификат `env-dev`; в каталоге Terminal — разрешённый сервер; в журнале `member.create`
  с `by: oidc auto-provision`.
- Отключённый в Team Server участник через IdP не входит.

Исправлено: комментарий в `deploy/team-server/docker-compose.dev.yml` предлагал для Team
Server в контейнере издателя `http://keycloak:8081/…` — сервер его не примет (http разрешён
только для localhost/127.0.0.1). Дописано в ADMIN_GUIDE §5, как Team Server доверяет
внутреннему УЦ IdP и SIEM: системное хранилище для службы, `SSL_CERT_FILE` с полным набором
корней для образа (проверено: без этого — `UnknownIssuer`, с ним — работает).

Не проверено: команда `jafari team login` CLI — ей нужен системный keychain (Secret Service),
которого в контейнере и в WSL нет; вместо неё вход Terminal проверен тем же ядром через
`team_e2e`. Entra ID и Okta (§6.1, §6.3) — только по тексту.

## 45. Экспорт в SIEM (`siem.sh`)

- **syslog по TLS** (rsyslog, gtls, порт 6514). Образ как есть доверяет только системным
  корням: экспорт к сертификату тестового УЦ **отклонён** (`SIEM export failed
  error=TLS: invalid peer certificate: UnknownIssuer`), до приёмника не дошло ничего. С
  `SSL_CERT_FILE` (системные корни + тестовый УЦ) накопившиеся записи пришли, затем вход
  владельца (`member.login`), неудачный вход (`member.login.failed`), выпуск
  (`certificate.issue`) и отзыв (`certificate.revoke`).
- Формат совпадает с API.md §5.6: `<PRI>1 <RFC 3339> srv-ts jafari-team-server - <kind> -
  <AuditRecord JSON>`, кадрирование по длине; PRI 110/109/108 — facility 13 и важность
  6 (выпуск), 5 (отзыв), 4 (неудачный вход); в теле `seq`, `kind`, `source`, `hash` (64 hex),
  серийный номер. Пропусков в `seq` нет.
- Приёмник с сертификатом **другого** УЦ — отклонён тем же `UnknownIssuer`, ничего не
  получил; после возврата верной цели всё, что накопилось, пришло без пропусков.
- **webhook** по HTTPS: `POST` с `Content-Type: application/json`, тело `{space, records[]}`,
  `Authorization: Bearer <токен>`; токен в ответе настроек не показывается. Приёмник с
  сертификатом чужого УЦ отклонён.
- **Подписи тела у webhook нет** — подлинность только TLS и bearer-токен; записано в §11.

Исправлено в коде:

- ошибка webhook в журнале сервера была `request: error sending request` — без причины;
  теперь с цепочкой причин (`…: client error (Connect): invalid peer certificate:
  UnknownIssuer`), адрес по-прежнему не пишется (`siem.rs`, тест `error_chain_keeps_the_causes`);
- журнал сервера в текстовом формате содержал цветовые escape-последовательности и в
  `docker logs`, и в journald; теперь цвет только при выводе в терминал (`main.rs`).

В ADMIN_GUIDE §11 добавлено, какие ошибки видны в журнале и что записи при этом не теряются.

## 46. Без интернета и ручная подготовка (`offline.sh`)

**A. «Установка без интернета» (§15 → §3.1).** Образ этого клона и `postgres:17-bookworm`
сохранены `docker save … | gzip` (165 МБ) с файлом `sha256sum`. Машина без сети — Docker в
контейнере `docker:29-dind`, запущенном с `--network none` (маршрута по умолчанию нет, реестр
и GitHub недоступны). Там: `sha256sum -c`, `docker load`, затем §3.1 буквально —
`cp .env.example .env && chmod 600 .env`, заполнение, `docker compose up -d postgres`,
`docker compose run --rm team-server init …`, `docker compose up -d`. `migrate` завершился с
кодом 0, `team-server` — `healthy`, `/readyz` и `/api/v1/meta` отвечают, начать вход можно
(база принимает запись), порт опубликован только на `127.0.0.1`, Compose ничего не пытался
скачать. Шаг `helm package` из §15 не проверялся (Kubernetes — вне этих пунктов).

**B. «Вручную, без агента» (§9.2)** на чистом Debian 12 с systemd: шаги 1–4 и 6 как написано
(ключ CA из `GET /api/v1/admin/cas`, файл меток, пустой KRL, четыре строки в
`sshd_config.d/`, `sshd -t && systemctl reload sshd` — в Debian `sshd` — псевдоним
`ssh.service`, команда работает). Вход участника по сертификату проходит, в журнале `sshd`
есть идентификатор сертификата (`LogLevel VERBOSE`). После отзыва сервер без агента вход
ещё принимает (как и сказано в §9.2), а после того как KRL из `GET …/servers/{id}/prepare`
положен на место — отклоняет.

Исправлено: §9.2 шаг 3 утверждал, что выгрузки списка отзыва для серверов без агента нет
(D-20), хотя с Ф3 она есть (`GET …/prepare`, поле `krl`) — текст обновлён, с командой.

## Прочие исправления

- Подсказка после установки пакета агента (`postinstall.sh`) и пример
  `JAFARI_TEAM_AGENT_INSTALL_COMMAND` в `.env.example` показывали токен подключения в
  командной строке (`--token <token>`), вопреки §9.1 — теперь `--token-stdin`.
- Комментарий юнита агента (и его копия в `install.sh`) больше не говорит, что юнит не
  запускался на настоящем systemd.

## Что не покрыто

- SELinux в режиме enforcing (RHEL 9) — нужна ВМ.
- systemd < 247 (Ubuntu 20.04) и Ubuntu 22.04 — не запускались; Debian 12 и Rocky 9 — да.
- Контейнер с systemd — не ВМ: другие ограничения cgroup и устройств; на обычной ВМ стоит
  повторить хотя бы `agent-systemd.sh`-шаги вручную.
- `install.sh` и комплект `deploy/single-host` (`setup-server.sh`, теперь в `packaging/team-agent/`) — здесь агент ставился
  пакетом.
- CLI `jafari team login` без Secret Service; Entra ID и Okta.
- Kubernetes/Helm-часть §15.
