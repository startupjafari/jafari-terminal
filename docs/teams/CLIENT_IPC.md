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
| `team_connect` | `serverId: string`, `osUser: string`, `cols: number`, `rows: number`, `onOutput: Channel` | `SessionInfo` | Открывает терминал на командном сервере под одним из разрешённых пользователей ОС. Аналог `session_open_ssh` |

| `team_access_requestable` | — | `RequestableAccess[]` | Ф2. Что участник может попросить: политики «по запросу», под которые он подходит, с их окружениями, группами и пределом срока. Сеть |
| `team_access_requests` | — | `AccessRequest[]` | Ф2. Свои запросы, новые первыми, свежие с Team Server. Если разрешение за это время началось или закончилось, ядро сразу обновляет каталог и сертификат |
| `team_access_request` | `input: AccessRequestInput` | `AccessRequest` | Ф2. Попросить доступ: ровно одно из `environment` и `groupId`, `durationSecs` (5 минут … предел политики), `reason` (1–500 символов; пробелы по краям обрезаются). Проверки формы — до сети (`validation.invalid`) |
| `team_access_cancel` | `id: string` | `AccessRequest` | Ф2. Отозвать свой запрос, пока он `pending` (иначе `team.conflict`) |
| `team_access_inbox` | — | `AccessRequest[]` | Ф2. Запросы других, ожидающие решения этого участника (`status = pending`), новые первыми |
| `team_access_decide` | `id: string`, `approve: boolean`, `comment?: string` | `AccessRequest` | Ф2. Одобрить или отклонить. Комментарий до 500 символов. Свой запрос решить нельзя (`team.forbidden`), уже решённый — `team.conflict` |
| `team_open_admin` | — | `TeamAdminOpened` | Ф2, «Управление командой». Сам открывает системный браузер с веб-админкой: при роли с админкой и включённом пропуске — **уже вошедшей** (одноразовый пропуск на 30 с), иначе — на её странице входа. Адрес в интерфейс не возвращается |

`TeamCatalog = { servers: AccessibleServer[], syncedAt: number | null }`,
`AccessibleServer = { id, name, host, port, environment, group?, osUsers, notes? }`
(тип контракта Team Server, `@jafari-terminal/shared-types` → `team`).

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
(тип `CoreEvent`). Командный режим добавляет три:

| `type` | Данные | Когда |
|---|---|---|
| `teamStatusChanged` | `{ status: TeamStatus }` | начало/отмена/завершение входа, выход, 401 от сервера, одобрение/отключение устройства, новый сертификат, сервер стал (не)доступен, изменилась очередь событий; также если состояние изменил другой процесс (CLI) — не позже чем через 20 с |
| `teamCatalogChanged` | — | изменился кэш каталога или доверие (в том числе очищен при выходе): перечитать `team_servers` |
| `teamAccessChanged` | — | Ф2: изменились свои запросы (создан, решён, отменён, истёк), началось или закончилось разрешение, изменились запросы, ожидающие решения участника: перечитать `team_access_requests` / `team_access_inbox`. Счётчики приходят и в `teamStatusChanged` (`access`) |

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
`team connect <сервер> [--user <пользователь ОС>]` · `team logout`; с Ф2 — `team admin`
(«Управление командой») и `team access offer|list|request|cancel|inbox|approve|deny` — см.
[docs/user/CLI.md](../user/CLI.md). CLI и Desktop используют одно состояние (каталог
данных и keychain): вход в одном виден в другом.
