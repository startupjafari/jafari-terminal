# Командный режим: IPC клиента (Tauri-команды, события, ошибки)

Этот документ — контракт между Rust-ядром Jafari Terminal и интерфейсом (React) для
командного режима. Архитектура — [ARCHITECTURE.md](ARCHITECTURE.md), угрозы —
[THREAT_MODEL.md](THREAT_MODEL.md).

Правила те же, что у остального IPC: аргументы — camelCase, результат — типы из
`@jafari-terminal/shared-types` (генерируются `ts-rs`, руками не правятся), ошибка —
`ErrorPayload { code, message, details? }`. Интерфейс различает ошибки **по `code`**,
текст `message` — английский, для журнала и диагностики.

Секреты (ключ устройства, токен сессии, сам сертификат) через IPC не проходят никогда:
интерфейс видит только состояние.

## Модель состояния

`TeamStatus` — всё, что нужно интерфейсу; читается командой `team_status` (локально, без
сети) и приходит в событии `teamStatusChanged`.

| Поле | Значение |
|---|---|
| `mode` | `personal` — установка не принадлежит пространству; `team` — принадлежит (в том числе когда сессия истекла) |
| `state` | `signedOut` · `signingIn` (идёт вход в браузере) · `signedIn` · `needsSignIn` (пространство известно, сессия закончилась — показать «Войдите снова») |
| `available`, `unavailableReason` | можно ли на этой машине включить командный режим. Нужен системный keychain (ключ устройства хранится только там); в Portable Mode и без keychain — `false` |
| `space` | `{ serverUrl, spaceId, space, spaceName }` |
| `member` | `{ id, login, email, displayName, role }` (`role`: `owner`/`admin`/`auditor`/`member`) |
| `device` | `{ id, name, status, fingerprint }`; `status`: `pending` (ждёт одобрения администратором) · `active` · `disabled` |
| `certificate` | `{ serial, keyId, principals, validAfter, validBefore, renewAfter, state }`, `state`: `valid`/`expired`; `null` — сертификата нет |
| `sessionExpiresAt` | Unix-секунды; `null`, если не вошли |
| `personalServersAllowed` | политика пространства: можно ли держать личные серверы. **Применяет интерфейс** (скрывает личные профили/создание), ядро личные данные не трогает. В личном режиме всегда `true` |
| `login` | `TeamLoginInfo` идущего входа или `null` |
| `online` | `true`/`false` — ответил ли Team Server на последний запрос; `null` — в этом запуске ещё не обращались |
| `lastSyncAt` | Unix-секунды последней успешной синхронизации каталога и доверия |
| `lastError` | последняя ошибка синхронизации/сертификата (`ErrorPayload`) или `null` |
| `pendingEvents` | сколько событий ждёт отправки в журнал пространства |
| `openSessions` | сколько командных сессий открыто в этом процессе |
| `capabilities` | `TeamCapabilities` (Ф2): `{ openAdmin, approveAccess, requestAccess }` — какие кнопки показывать. Все `false`, если не `signedIn` |
| `access` | `TeamAccessSummary` (Ф2): `{ pendingMine, awaitingMyDecision, activeGrants, nextGrantEnd, checkedAt }` — счётчики для значков; нули до первой проверки в этом запуске (`checkedAt = null`) |

`capabilities`:

- `openAdmin` — роль `owner`, `admin` или `auditor`: показать кнопку «Управление командой»
  (`team_open_admin`);
- `approveAccess` — роль `owner`/`admin`, либо участнику уже приходили запросы на решение
  (политика назвала его одобряющим): показать «Запросы на одобрение» (`team_access_inbox`);
- `requestAccess` — Team Server умеет доступ по запросу (Ф2): показать «Запросить доступ»
  (`team_access_requestable`, `team_access_request`). У сервера Ф1 — `false`.

Все времена в командном режиме — **Unix-секунды** (как в контракте Team Server), в отличие
от миллисекунд в остальном IPC.

Как читать сочетания:

- `signedIn` + `device.status = pending` — вошли, но подключаться нельзя: «Устройство ждёт
  одобрения администратора». Ядро само перепроверяет раз в 30 с; кнопка «Проверить» —
  `team_refresh`.
- `signedIn` + `online = false` + `certificate.state = valid` — офлайн: к командным
  серверам можно подключаться, пока сертификат действует (`validBefore`).
- `signedIn` + `certificate.state = expired` (или `null`) + `online = false` — подключиться
  нельзя, пока Team Server недоступен; `lastError.code` — `team.certificate_expired` /
  `team.unreachable`.
- `needsSignIn` — Team Server ответил 401 (сессия отозвана или истекла; срок сессии по
  умолчанию 12 часов, продления нет). Ядро стирает токен и сертификат, ключ устройства и
  адрес пространства остаются. Каталог скрыт, подключения отклоняются с `team.signed_out`;
  повторный вход тем же участником сохраняет устройство (повторное одобрение не требуется).
  `lastError.code`: `team.signed_out` (401) или `team.device_mismatch` (Ф2: сессия
  привязана к другому устройству этого участника — например, ключ устройства пропал из
  keychain и создан заново; войти снова на этом устройстве).
- Ф2: администратор **отключил устройство**. Team Server завершает сессии этого устройства,
  поэтому клиент сначала видит обычный 401 → `needsSignIn` (`team.signed_out`): причину
  сервер до входа не сообщает. После повторного входа — `signedIn` + `device.status =
  disabled` + `certificate = null` + `lastError.code = team.device_disabled`: показать
  «Устройство отключено администратором». Если клиент узнал об отключении, пока сессия ещё
  действовала (список устройств или ответ `device_disabled`), он сразу стирает сертификат и
  **больше не предлагает его** для подключения, даже без связи с Team Server; подключение
  тогда отклоняется с `team.device_disabled`. Когда устройство снова включат, следующая
  синхронизация (`team_refresh` или фон) принесёт сертификат.

## Команды

| Команда | Аргументы | Результат | Что делает |
|---|---|---|---|
| `team_status` | — | `TeamStatus` | Текущее состояние. Локально, без сети |
| `team_login_start` | `serverUrl: string` | `TeamLoginInfo` | Проверяет адрес и версию API (`/api/v1/meta`), начинает вход. Вернёт `verificationUrl` (открыть в браузере) и `userCode` — показать крупно с текстом «Введите этот код в браузере»: с Ф2 страница входа код **не показывает**, человек вводит его сам после входа. Повторный вызов заменяет незавершённый вход |
| `team_login_open_browser` | — | `void` | Открывает страницу идущего входа в системном браузере. Адрес берётся из ядра, а не из аргументов |
| `team_login_wait` | — | `TeamStatus` | Ждёт подтверждения в браузере (опрос с интервалом сервера), затем завершает вход: участник, регистрация устройства, доверие, каталог, первый сертификат. Долгий вызов — до `expiresAt`. Один ожидающий на вход |
| `team_login_cancel` | — | `void` | Отменяет идущий вход; `team_login_wait` завершится ошибкой `team.login_cancelled` |
| `team_logout` | — | `TeamStatus` | Закрывает командные сессии, сообщает серверу (если доступен) и удаляет с машины ключ устройства, токен, сертификат, кэш каталога, доверие и очередь событий. Личные данные не затрагиваются. Работает и без связи с сервером |
| `team_servers` | `refresh?: boolean` | `TeamCatalog` | Каталог командных серверов из кэша; `refresh: true` — сначала синхронизация (её ошибка возвращается как ошибка команды, кэш остаётся) |
| `team_refresh` | — | `TeamStatus` | Синхронизация сейчас: участник, устройство, доверие, каталог, сертификат |
| `team_renew_certificate` | — | `TeamStatus` | Запросить новый сертификат сейчас |
| `team_connect` | `serverId: string`, `osUser: string`, `via?: TeamVia`, `cols: number`, `rows: number`, `onOutput: Channel` | `SessionInfo` | Открывает терминал на командном сервере под одним из разрешённых пользователей ОС. Дальше — обычная сессия (см. «Командная сессия»). Ф3: `via` (`"auto"` по умолчанию, `"direct"`, `"gateway"`) — каким путём идти к серверу с `access = both`; сервер `gateway` всегда идёт через шлюз (см. «Серверы за шлюзом») |

| `team_access_requestable` | — | `RequestableAccess[]` | Ф2. Что участник может попросить: политики «по запросу», под которые он подходит, с их окружениями, группами и пределом срока. Сеть |
| `team_access_requests` | — | `AccessRequest[]` | Ф2. Свои запросы, новые первыми, свежие с Team Server. Если разрешение за это время началось или закончилось, ядро сразу обновляет каталог и сертификат |
| `team_access_request` | `input: AccessRequestInput` | `AccessRequest` | Ф2. Попросить доступ: ровно одно из `environment` и `groupId`, `durationSecs` (5 минут … предел политики), `reason` (1–500 символов; пробелы по краям обрезаются). Проверки формы — до сети (`validation.invalid`) |
| `team_access_cancel` | `id: string` | `AccessRequest` | Ф2. Отозвать свой запрос, пока он `pending` (иначе `team.conflict`) |
| `team_access_inbox` | — | `AccessRequest[]` | Ф2. Запросы других, ожидающие решения этого участника (`status = pending`), новые первыми |
| `team_access_decide` | `id: string`, `approve: boolean`, `comment?: string` | `AccessRequest` | Ф2. Одобрить или отклонить. Комментарий до 500 символов. Свой запрос решить нельзя (`team.forbidden`), уже решённый — `team.conflict` |
| `team_access_granted` | — | `AccessRequest[]` | Ф3. Действующие разрешения **других** участников, которые этот участник вправе завершить досрочно (он одобряющий по политике, администратор или владелец), новые первыми. Сервер Ф2 → `team.end_grant_unsupported` |
| `team_access_end_grant` | `id: string`, `comment?: string` | `AccessRequest` | Ф3. Завершить чужое действующее разрешение досрочно (статус станет `revoked`). Комментарий до 500 символов. Своё разрешение так не завершить (`team.forbidden`; для своего запроса есть `team_access_cancel`); уже не действует → `team.conflict` |
| `team_prepare_plan` | `sessionId: string`, `serverId: string` | `TeamPreparePlan` | Ф3, «Подготовить сервер» (владелец, администратор). По SSH-сессии **личного профиля** к серверу без агента: что будет записано и сделано и что мешает (`blockers`). Ничего не меняет |
| `team_prepare_apply` | `sessionId: string`, `serverId: string`, `sudo?: SudoChoice`, `confirmed: boolean` | `TeamPrepareOutcome` | Ф3. Применяет план с откатом (см. «Подготовить сервер»). `confirmed: false` → `team.prepare_not_confirmed`. Ход — событиями `teamPrepareProgress` |
| `team_open_admin` | — | `TeamAdminOpened` | Ф2, «Управление командой». Сам открывает системный браузер с веб-админкой: при роли с админкой и включённом пропуске — **уже вошедшей** (одноразовый пропуск на 30 с), иначе — на её странице входа. Адрес в интерфейс не возвращается |

`TeamCatalog = { servers: AccessibleServer[], syncedAt: number | null, routes: GatewayRoute[] }`,
`AccessibleServer = { id, name, host, port, environment, group?, osUsers, notes?, access?, recorded? }`
(типы контракта Team Server, `@jafari-terminal/shared-types` → `team`). Ф3: `access` —
`"direct"` (по умолчанию, если поля нет), `"gateway"` или `"both"`; `recorded` — сессии через
шлюз записываются; `routes` — маршруты участника через шлюз (`serverId`, `usernames`,
`gateways`, `recorded`, `allowSftp`), со старым Team Server — пустой список.

### Серверы за шлюзом (Ф3)

Решение «каким путём» принимает только ядро, по кэшу каталога (работает и без связи):

| `access` сервера | `via: "auto"` | `via: "direct"` | `via: "gateway"` |
|---|---|---|---|
| `direct` | напрямую | напрямую | `team.gateway_unavailable` |
| `both` | напрямую | напрямую | через шлюз |
| `gateway` | через шлюз | `team.gateway_only` | через шлюз |

- К серверу `gateway` ядро **никогда** не подключается напрямую — ни при каком `via`, ни при
  переподключении. Нет маршрута или ни один шлюз не подключён → `team.gateway_unavailable`
  до любого сетевого обмена. Кэш, который эта версия не смогла разобрать, считается «только
  через шлюз, маршрута нет».
- Через шлюз ядро подключается к адресу шлюза под именем `<пользователь ОС>%<сервер>` из
  маршрута, с тем же командным сертификатом; шлюз проверяется по сертификату хоста от host CA
  пространства на **свой** адрес (без «доверять ключу?»).
- Перед каждым подключением и переподключением через шлюз ядро берёт у Team Server
  одноразовый билет подключения (`POST /api/v1/me/gateway-tickets`, API.md §9.6) на этот
  сервер, пользователя ОС и шлюз и само отвечает им на вопрос шлюза (`keyboard-interactive`
  с именем `jafari-gateway-ticket`; на другой вопрос билет не отдаётся). Билет нигде не
  показывается и не пишется в лог. Team Server старше билетов (`404`) — подключение идёт без
  билета. Не удалось получить билет → `team.gateway_ticket_unavailable` до подключения к
  шлюзу; шлюз не принял билет → `ssh.gateway_ticket_refused`.
- `SessionInfo.kind` такой сессии: `host`/`port`/`username` — по-прежнему сервера и
  пользователя ОС (вкладка называет сервер, а не шлюз), плюс `teamGateway: "<имя шлюза>"` и
  `teamRecorded: true`, если сессия записывается. Оба поля отсутствуют у прямой сессии.
  Они известны **сразу** в ответе `team_connect` (до подключения) и обновляются событием
  `sessionChanged`, если путь изменился при переподключении (администратор перевёл сервер за
  шлюз). Плашку «сессия записывается» показывать по `kind.teamRecorded`; до подключения — по
  `AccessibleServer.recorded` и `access` (`both` записывается только при `via: "gateway"`).
- SFTP через шлюз — только если маршрут разрешает (`GatewayRoute.allowSftp`); иначе открытие
  SFTP в такой сессии сразу отвечает `team.sftp_not_allowed`.
- Проверка «открывается ли порт SSH с этого компьютера» (межсетевой экран) для сессий через
  шлюз отвечает `notTestable`: сервер отсюда не набирается.
- `TeamStatus.capabilities.approveAccess` с Ф3 берётся из ответа сервера
  (`GET /api/v1/access/capabilities`): кнопка «Запросы на одобрение» видна одобряющему ещё до
  первого запроса. Со старым сервером — как в Ф2 (после первого адресованного запроса).

### «Подготовить сервер» (Ф3)

Для владельца и администратора: сервер **без агента**, к которому у человека уже есть свой
SSH-вход (личный профиль, открытая вкладка), начинает принимать сертификаты команды.

1. `team_prepare_plan(sessionId, serverId)` → `TeamPreparePlan`:
   `{ sessionId, serverId, serverName, address, access, opensshVersion, hostKeyFingerprint,
   alreadyPrepared, files: TeamPrepareFile[], commands: string[], verifyOsUser: string | null,
   rollbackSecs, warnings: TeamPrepareIssue[], blockers: TeamPrepareIssue[] }`.
   `files[i] = { path, mode, content, described }` — показать как есть (`described: true` —
   в `content` описание, а не текст файла: KRL и сертификат хоста). `commands` — шаги по
   порядку. `blockers` не пуст → кнопку «Применить» не давать, показать `message`.
   Коды `blockers`: `no_sshd`, `openssh_unknown`, `openssh_too_old` (нужен OpenSSH ≥ 8.2),
   `no_include` (в `sshd_config` нет `Include /etc/ssh/sshd_config.d/*.conf` — программа
   `sshd_config` не правит), `no_dropin_dir`, `no_host_key`, `agent_present`, `missing_tool`,
   `no_principals` (ни одна политика не даёт доступа к серверу), `no_access` (у самого
   администратора нет доступа к серверу в каталоге — пробный вход невозможен).
   Коды `warnings`: `already_prepared`, `address_differs` (сессия подключена к другому
   адресу, чем в каталоге: сертификат хоста и пробный вход — на адрес каталога),
   `gateway_only`.
2. `team_prepare_apply(sessionId, serverId, sudo, confirmed: true)` → `TeamPrepareOutcome`
   `{ serverId, serverName, verifiedAs, verifiedViaGateway?, hostCertificateSerial,
   hostCertificateValidBefore, krlVersion }`. `sudo` — обычный `SudoChoice` серверных
   инструментов (`{mode:"none"}` для входа под root, `{mode:"nonInteractive"}`,
   `{mode:"password", password}`); пароль уходит только в stdin. Что происходит: подпись ключа
   хоста на Team Server → одним скриптом под root: снимок текущих файлов, сторож (таймер
   systemd или отсоединённый `sleep`, `rollbackSecs` = 180 с), запись файлов, `sshd -t`,
   проверка `sshd -T`, перезагрузка `sshd` → **второе подключение** с командным сертификатом
   под `verifyOsUser` (сертификат хоста проверяется по host CA) → подтверждение. Любая неудача
   возвращает прежние файлы (`sshd -t`, перезагрузка); если связь пропала — это делает сторож.

Событие `teamPrepareProgress`: `{ progress: { sessionId, serverId, step } }`, `step`
(`TeamPrepareStep`): `check` → `certificate` → `apply` → `verify` → `confirm` → `done`;
при неудаче пробного входа `verify` → `rollback` → `failed`; любая ошибка заканчивается
`failed`.

Через сессию командного сервера подготовка не идёт (`team.prepare_needs_personal_session`):
сессия, которая сама зависит от этих файлов, не должна их заменять. Срок сертификата хоста —
30 дней: показать `hostCertificateValidBefore` и предложить повторить подготовку заранее
(повтор обновляет все файлы; прежние хранятся до успешного пробного входа).

### Вход: последовательность для интерфейса

1. `team_login_start({ serverUrl })` → показать `spaceName`, `userCode` с текстом «Введите
   этот код в браузере» (страница его не показывает и попросит ввести), кнопку «Открыть
   браузер» (`team_login_open_browser`) и сам адрес для копирования.
2. Сразу вызвать `team_login_wait()` и ждать. Отмена пользователем — `team_login_cancel()`.
3. Успех → `TeamStatus` (`state = signedIn`). Дальше смотреть `device.status`: `pending` —
   экран ожидания одобрения; `active` — каталог (`team_servers`).
4. Ошибки `team_login_wait`: `team.login_denied`, `team.login_expired`,
   `team.login_cancelled`; сетевые сбои во время ожидания ядро переживает само.

Адрес сервера: `https://…` (схема по умолчанию — https); `http://` принимается только для
loopback (`127.0.0.1`, `localhost`, `::1`) — для разработки.

### Доступ по запросу (Ф2): последовательность для интерфейса

Типы контракта (`@jafari-terminal/shared-types` → `team`): `RequestableAccess = { policyId,
policyName, environments, groups: ServerGroup[], maxDurationSecs }`, `AccessRequestInput = {
environment: Environment | null, groupId: string | null, durationSecs, reason }`,
`AccessRequest = { id, memberId, memberLogin, policyId, policyName, environment, groupId,
principal, durationSecs, reason, status, createdAt, expiresAt, decidedByMemberId,
decidedByLogin, decidedAt, comment, grantExpiresAt }`, `status`: `pending` · `approved` ·
`denied` · `cancelled` · `expired` · `revoked`. Разрешение действует, пока `status =
approved` и `grantExpiresAt` в будущем; после конца разрешения запрос остаётся `approved`.

1. Кнопка «Запросить доступ» видна при `capabilities.requestAccess`. Форма —
   `team_access_requestable()` (пусто → «Нет политик, по которым можно попросить доступ»).
2. `team_access_request({ input })` → запрос `pending`; `access.pendingMine` растёт.
3. **Ничего вручную обновлять не нужно.** Пока есть ожидающий запрос или действующее
   разрешение, ядро проверяет свои запросы раз в 30 с. Когда запрос одобрен, оно получает
   новый каталог и сертификат с меткой разрешения (сервер ограничивает срок сертификата
   концом разрешения) и шлёт `teamAccessChanged`, `teamCatalogChanged` и
   `teamStatusChanged`. Когда разрешение заканчивается (срок или досрочное прекращение) —
   то же в обратную сторону: сертификат без метки, каталог без серверов разрешения. Конец по
   сроку ядро замечает само, без сети.
4. Одобряющим (`capabilities.approveAccess`) ядро проверяет входящие раз в 60 с;
   `access.awaitingMyDecision` — значок. Список — `team_access_inbox()`, решение —
   `team_access_decide({ id, approve, comment })`.
5. Сервер Ф1 (без доступа по запросу): все `team_access_*` → `team.access_unsupported`,
   `capabilities.requestAccess = false`, фон ничего не спрашивает.

### «Управление командой» (Ф2)

Кнопка видна при `capabilities.openAdmin`. `team_open_admin()` → `TeamAdminOpened = {
signedIn, reason }`:

- `signedIn: true` — браузер открыт с одноразовым пропуском, админка откроется вошедшей;
- `signedIn: false` — открыта страница входа админки; `reason`: `team.handoff_disabled`
  (владелец выключил пропуск в пространстве), `team.forbidden` (у роли нет админки),
  `team.signed_out` (сессия Terminal закончилась), `team.handoff_unsupported` (Team Server
  старше Ф2). Интерфейс может показать подсказку «Войдите в браузере».

Ошибки команды: `team.not_signed_in` (личный режим), `team.browser_unavailable` (браузер не
открылся; адрес **не** показывать — в нём одноразовый пропуск; предложить открыть
`space.serverUrl` вручную), сетевые `team.unreachable` / `team.tls` / `team.server_error`.
Сам адрес с пропуском в интерфейс не попадает никогда.

### Командная сессия

`team_connect` возвращает обычный `SessionInfo`; с его `id` работают **все** существующие
команды: `session_write/resize/close/reconnect`, SFTP, серверные инструменты (Docker,
сервисы, логи, …). Отличия:

- `kind = { type: "ssh", profileId: "team:<serverId>:<osUser>", profileName: <имя сервера>,
  host, port, username, viaJump: false, teamServerId: "<serverId>" }`. Признак командной
  сессии — наличие `teamServerId`. `profileId` — не строка таблицы профилей: команды
  профилей (`profile_get` и т. п.) с ним вернут `not_found`.
- Вопросов пользователю нет: ни пароля, ни «доверять ключу хоста?». Хост проверяется по
  host-сертификату, подписанному host CA пространства; голый ключ или чужой сертификат —
  отказ `ssh.team_host_untrusted` **без** предложения довериться (в `details` нет `token`).
- `session_reconnect(id)` — аргумент `credentials` игнорируется; сертификат при
  необходимости обновляется перед каждым (пере)подключением, права перепроверяются по
  каталогу.
- Окружение сервера (`production` → подтверждения опасных действий) берётся из каталога.
- В локальную историю подключений и в `known_hosts` командная сессия ничего не пишет.
- Сохранённые туннели (`tunnel_*`) привязаны к личным профилям и для командных серверов
  недоступны (Ф1).

Ошибки подключения приходят как у любой SSH-сессии: `SessionInfo.state = "error"`,
`SessionInfo.error`. Ошибки проверки до подключения (`team.server_not_found`,
`team.os_user_not_allowed`, `team.signed_out`, `team.not_signed_in`) возвращает сама
команда `team_connect`.

## События

Все события ядра идут одним Tauri-событием `jafari-terminal://core-event` с полем `type`
(тип `CoreEvent`). Командный режим добавляет четыре:

| `type` | Данные | Когда |
|---|---|---|
| `teamStatusChanged` | `{ status: TeamStatus }` | начало/отмена/завершение входа, выход, 401 от сервера, одобрение/отключение устройства, новый сертификат, сервер стал (не)доступен, изменилась очередь событий; также если состояние изменил другой процесс (CLI) — не позже чем через 20 с |
| `teamCatalogChanged` | — | изменился кэш каталога или доверие (в том числе очищен при выходе): перечитать `team_servers` |
| `teamAccessChanged` | — | Ф2: изменились свои запросы (создан, решён, отменён, истёк), началось или закончилось разрешение, изменились запросы, ожидающие решения участника: перечитать `team_access_requests` / `team_access_inbox`. Счётчики приходят и в `teamStatusChanged` (`access`) |
| `teamPrepareProgress` | `{ progress: TeamPrepareProgress }` | Ф3: «Подготовить сервер» перешла к следующему шагу (`progress.step`) |

Изменения командных сессий приходят обычными `sessionChanged` / `sessionClosed`.

## Коды ошибок

### Командный режим (`team.*`)

| Код | Смысл / что показать |
|---|---|
| `team.keychain_unavailable` | на машине нет системного keychain (или Portable Mode) — командный режим недоступен |
| `team.invalid_url` | адрес сервера не разобран |
| `team.insecure_url` | `http://` для не-loopback адреса |
| `team.api_version` | сервер говорит на другой версии API — обновить Terminal или сервер |
| `team.unreachable` | сервер недоступен (DNS, отказ, тайм-аут) |
| `team.tls` | ошибка TLS/сертификата сервера |
| `team.server_error` | ответ 5xx |
| `team.rate_limited` | 429 — повторить позже |
| `team.protocol` | ответ сервера не соответствует контракту |
| `team.already_signed_in` | уже вошли (или установка принадлежит другому пространству) — сначала выйти |
| `team.login_not_started` | `team_login_wait`/`team_login_open_browser` без `team_login_start` |
| `team.login_denied` | вход отклонён в браузере |
| `team.login_expired` | вход не подтверждён вовремя |
| `team.login_cancelled` | отменён через `team_login_cancel` |
| `team.browser_unavailable` | браузер открыть не удалось — показать адрес для копирования |
| `team.not_signed_in` | установка не в пространстве (личный режим) |
| `team.signed_out` | сессия закончилась (401) — войти снова |
| `team.device_pending` | устройство ждёт одобрения администратором |
| `team.device_disabled` | устройство отключено администратором |
| `team.device_key_missing` | ключ устройства пропал из keychain — выйти и войти снова |
| `team.no_access` | политика не даёт участнику ни одного доступа |
| `team.proof_rejected` | сервер не принял подпись устройства (обычно — рассинхронизация; повторить, затем выйти/войти) |
| `team.forbidden` | 403 без уточнения |
| `team.certificate_expired` | сертификат истёк, а сервер недоступен — обновить нельзя |
| `team.certificate_unavailable` | сертификата ещё нет, а сервер недоступен |
| `team.server_not_found` | сервера нет в каталоге (доступ снят или каталог устарел) |
| `team.os_user_not_allowed` | этот пользователь ОС на сервере участнику не разрешён |
| `team.no_host_ca` | пространство не опубликовало host CA — серверы нечем проверить |
| `team.not_found`, `team.invalid`, `team.conflict` | 404/400/409 от сервера без более точного кода |
| `team.device_mismatch` | Ф2: сессия привязана к другому устройству этого участника — ядро заканчивает её (`needsSignIn`), войти снова |
| `team.access_unsupported` | Ф2: Team Server не умеет доступ по запросу (сервер Ф1) |
| `team.handoff_disabled` | Ф2: пропуск в админку выключен в пространстве (команда `team_open_admin` сама переходит на страницу входа, это значение приходит в `TeamAdminOpened.reason`) |
| `team.handoff_unsupported` | Ф2: Team Server без пропуска в админку (только в `TeamAdminOpened.reason`) |
| `team.gateway_only` | Ф3: сервер доступен только через шлюз, а запрошен прямой путь (`via: "direct"`) |
| `team.gateway_unavailable` | Ф3: нужен шлюз, а пройти нечем: у сервера нет шлюза (`via: "gateway"` для `direct`), в кэше нет маршрута (обновить каталог) или ни один шлюз не подключён |
| `team.sftp_not_allowed` | Ф3: передача файлов через шлюз для этого сервера не разрешена |
| `team.gateway_ticket_unavailable` | TD-042: Team Server не выдал билет подключения через шлюз (недоступен, отказал, лимит); `details.reason` — код ошибки Team Server (`team.unreachable`, `team.rate_limited`, …). К шлюзу не подключались |
| `team.end_grant_unsupported` | Ф3: Team Server не умеет досрочное завершение разрешения одобряющим (сервер Ф2) |
| `team.prepare_not_confirmed` | Ф3: `team_prepare_apply` без `confirmed: true` |
| `team.prepare_needs_personal_session` | Ф3: подготовка запущена из командной сессии — нужна сессия личного профиля |
| `team.prepare_agent_present` | Ф3: у сервера в каталоге есть агент — он готовит сервер сам |
| `team.prepare_unsupported` | Ф3: сервера нет в пространстве или Team Server старше подготовки серверов |
| `team.prepare_probe_failed` | Ф3: сервер не ответил на проверки (не POSIX-оболочка) |
| `team.prepare_blocked` | Ф3: в плане есть препятствия; `details.blockers: TeamPrepareIssue[]` |
| `team.prepare_bad_material` | Ф3: Team Server прислал то, что программа не станет писать на сервер (имя пользователя ОС, метка, ключ CA, KRL не прошли проверку) |
| `team.prepare_needs_root` | Ф3: нужен root — выбрать `sudo` |
| `team.prepare_busy` | Ф3: на сервере ждёт пробного входа другая подготовка — повторить через несколько минут |
| `team.prepare_no_snapshot` | Ф3: текущие файлы не удалось сохранить — ничего не изменено |
| `team.prepare_failed` | Ф3: сервер не принял файлы — ничего не изменено (`details.output`) |
| `team.prepare_rolled_back` | Ф3: изменение отменено. `details.step`: `apply` (`sshd -t` не принял конфигурацию, файлы не записались или настройки перекрыты в `sshd_config`; `details.output` — слова `sshd`), `verify` (пробный вход не удался; `details.reason`, `details.reasonCode`), `confirm`. `details.rollback`: `done` — прежние файлы уже на месте; `pending` — связь с сервером пропала, сервер вернёт их сам в течение 180 с |
| `team.prepare_verify_failed` | Ф3: только внутри `details.reasonCode`: пробный вход не уложился в 30 с или команда после входа не выполнилась |
| `validation.invalid` | Ф2: форма запроса доступа или решения не прошла проверку (`details.field`) |

Коды `ApiError.code` Team Server ядро переводит так: `unauthorized` → `team.signed_out`,
`device_pending`, `device_disabled`, `device_mismatch`, `handoff_disabled`, `no_access`,
`proof_rejected`, `rate_limited` → одноимённые `team.*`; остальные — по HTTP-статусу.

### SSH для командных серверов

| Код | Смысл |
|---|---|
| `ssh.team_host_untrusted` | хост не доказал принадлежность пространству. `details.reason` (`TeamHostReason`): `noCertificate` · `notHostCertificate` · `unknownAuthority` · `expired` · `wrongHost` · `badSignature`. Доверить вручную нельзя |
| `ssh.team_credential_invalid` | локальный сертификат/ключ устройства непригодны (повреждены или не пара) — `team_renew_certificate`, затем выйти/войти |
| `ssh.auth_failed` | сервер не принял сертификат: не настроен user CA, principal не разрешён для этого пользователя ОС, сертификат отозван |
| `ssh.gateway_ticket_refused` | TD-042: шлюз принял сертификат, но билет подключения не принят (истёк, использован, выдан на другое подключение) или шлюз спросил не билет. Переподключение берёт новый билет |

Остальные `ssh.*` (сеть, тайм-аут, обрыв) — как у личных сессий.

## Что ядро делает само (фон)

Запускается вместе с приложением; в личном режиме не делает **ни одного** сетевого запроса.

- каждые 5 минут — синхронизация участника, устройства, запросов доступа, доверия и каталога
  (пока устройство `pending` — каждые 30 с);
- Ф2: свои запросы доступа — раз в 30 с, пока какой-то ждёт решения или действует
  разрешение; входящие на решение — раз в 60 с у одобряющих; начало и конец разрешения —
  сразу новый каталог и сертификат;
- сертификат обновляется заранее, по `renewAfter`, и по требованию перед подключением;
- события `session.open`, `session.close`, `action` (действия серверных инструментов,
  уже очищенные от секретов) — **только для командных серверов** — складываются в очередь
  в SQLite и отправляются пачками; при недоступности сервера ждут и уходят позже;
- присутствие (список открытых командных сессий) — раз в минуту и при изменении (сервер
  считает сессию открытой, пока последнему сообщению меньше 150 с).

Действия на личных серверах в пространство не отправляются никогда (T18).

## CLI

`jafari team login <url>` (печатает страницу и код: «введите этот код в браузере») ·
`team status [--json]` · `team servers [--refresh] [--json]` ·
`team connect <сервер> [--user <пользователь ОС>] [--via auto|direct|gateway]` · `team logout`;
с Ф2 — `team admin` («Управление командой») и
`team access offer|list|request|cancel|inbox|approve|deny` — см.
[docs/user/CLI.md](../user/CLI.md). С Ф3: `team servers` показывает столбцы `VIA`
(`direct`, `gateway`, `direct, gateway`) и `RECORDED`; `team connect` сам идёт через шлюз,
где нужно, и перед сессией пишет в stderr «This session is recorded»;
`team access granted [--json]` и `team access end <id> [--comment …]` — досрочное завершение
чужого разрешения; `team prepare <профиль> --server <сервер команды> [--plan] [--yes]
[--no-sudo | --ask-sudo-password | --sudo-password-stdin] [--accept-host-key SHA256:…]
[--json]` — «Подготовить сервер»: печатает план (файлы целиком, шаги, препятствия),
спрашивает подтверждение (`--yes` — без вопроса; без терминала и без `--yes` — отказ),
применяет с откатом. По умолчанию `sudo -n`; пароль sudo — только с терминала без эха или
первой строкой stdin, аргументом его передать нельзя. CLI и Desktop используют одно состояние (каталог
данных и keychain): вход в одном виден в другом.
