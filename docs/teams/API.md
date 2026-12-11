# API Jafari Team Server (v1)

Справочник сверен с кодом Ф1–Ф3 (2026-12-11): контракт — крейт `crates/jafari-team-proto`
(`src/lib.rs`, дополнения сервера `src/server_ext.rs`, Ф2 — `phase2.rs`, `handoff.rs`, Ф3 —
`gateway.rs`, `webauthn.rs`, `phase3_client.rs`, страницы списков — `listing.rs`;
`API_VERSION = 1`), HTTP-методы и права — маршрутизатор
Team Server (`crates/jafari-team-server/src/http/mod.rs`) и его обработчики. Методы записаны
в комментариях к константам маршрутов в `jafari-team-proto` — это первоисточник; при
расхождении прав крейт и сервер, а не этот файл.

## 1. Общие правила

| Что | Как |
|---|---|
| Формат | JSON, поля в `camelCase`, перечисления — строчными буквами (`"production"`, `"admin"`) |
| Время | Unix-секунды (число) |
| Идентификаторы | Непрозрачные строки |
| Версия | Префикс `/api/v1`; `GET /api/v1/meta` возвращает `apiVersion`. Terminal сверяет его при входе в команду и при другом значении не входит (`team.api_version`); агент и шлюз версию не сверяют (CHANGELOG, «Совместимость версий») |
| Транспорт | Сервер говорит обычным HTTP за обратным прокси с TLS либо сам принимает HTTPS (`JAFARI_TEAM_TLS_CERT`/`_KEY`, §8.2). Клиенты принимают только `https://` (угроза T8); `http://` — только для адреса обратной петли (разработка и тесты) |
| Тело запроса | `Content-Type: application/json`, не больше 1 МиБ |
| Списки | Без `?page=` списки отвечают простым массивом JSON целиком, кроме журнала и сессий шлюза: они отвечают `Page<T>` — `{ "items": [...], "next": "..." \| null }`, следующая страница — `?cursor=<next>`. С `?page=` списки администрирования отвечают одной страницей `Paged<T>` (§1.4) |
| Заголовки ответа | `Cache-Control: no-store` на `/api/*`, `/auth/*` и `/login`; строгая CSP; HSTS, когда публичный адрес — `https` |
| TypeScript | Типы генерируются из контракта в `packages/shared-types/src/generated/team/` (`cargo test -p jafari-team-proto`, ADR-0007) |

### 1.1. Кто как представляется

| Кто | Чем | Откуда токен |
|---|---|---|
| Сотрудник (Terminal, CLI) | `Authorization: Bearer <токен сессии>` (`jts_…`) | Поток входа, §3 |
| Веб-админка | Та же сессия в cookie `jts_session` (`HttpOnly`, `SameSite=Strict`, `Secure` при https) **и** заголовок CSRF | Вход в браузере |
| Агент на сервере | `Authorization: Bearer <токен агента>` (`jta_…`) | `POST /api/v1/agent/enroll` |
| Никто | — | `meta`, начало и опрос входа, страница входа, локальный вход |

Токен агента действует только для своего сервера и не даёт выпускать сертификаты (TD-012).

**CSRF.** Запрос, который представился **cookie** и не является `GET`/`HEAD`/`OPTIONS`, обязан
нести заголовок `x-csrf-token`. Значение — из `GET /api/v1/auth/csrf` или из поля `csrfToken`
ответа локального входа. Без него или с неверным — `403 forbidden`. Запросам с `Bearer`
заголовок не нужен: браузер такой токен сам не подставляет.

### 1.2. Роли

| Роль | Значение | Что может |
|---|---|---|
| Владелец | `owner` | Всё. Только он: меняет настройки пространства (`PUT …/admin/settings`); создаёт, изменяет, отключает владельцев и администраторов, назначает и снимает эти роли, сбрасывает им пароль |
| Администратор | `admin` | Маршруты `/api/v1/admin/*`, кроме перечисленного выше; настройки пространства читает, но не меняет |
| Участник | `member` | Свои устройства, сертификаты, каталог доступных серверов |
| Аудитор | `auditor` | Читает журнал, проверку цепочки и присутствие; ничего не меняет |

В пространстве всегда остаётся хотя бы один действующий владелец (`409 conflict`); свою роль
изменить и себя отключить нельзя (`403 forbidden`).

Аудитор, кроме журнала и присутствия, читает (без изменений): запросы доступа, ожидающие
изменения, уведомления, аварийные сертификаты, шлюзы, их настройки, сессии и записи (включая
скачивание записи), режим шлюза сервера и счётчики `GET /api/v1/admin/counts` — см. столбец
«Кто» в §6–§9.

### 1.3. Ошибки

Любой ответ не 2xx несёт тело `ApiError`:

```json
{ "code": "device_pending", "message": "this device waits for an administrator's approval" }
```

`message` — текст на английском; клиенты показывают свой перевод по `code`.

| `code` | HTTP | Когда |
|---|---|---|
| `unauthorized` | 401 | Нет токена, токен неверен, сессия истекла или отозвана, участник отключён; неверные почта, пароль или код при локальном входе |
| `forbidden` | 403 | Роль не позволяет это действие; нет или неверен заголовок CSRF; локальные учётки выключены |
| `not_found` | 404 | Объекта или маршрута нет |
| `invalid` | 400 (413 — тело больше 1 МиБ) | Запрос не прошёл проверку: не JSON, не те поля, недопустимое значение |
| `conflict` | 409 | Противоречие с текущим состоянием: имя занято, объект ещё используется, запрос входа уже отвечен или истёк |
| `device_pending` | 403 | Устройство ждёт подтверждения администратором |
| `device_disabled` | 403 | Устройство отключено |
| `no_access` | 403 | Ни одна политика не даёт участнику меток, либо политики ограничивают адрес источника непересекающимися сетями |
| `proof_rejected` | 403 | Доказательство владения ключом устройства не принято (§4) |
| `rate_limited` | 429 + `Retry-After` | Слишком много попыток входа (§3.1) |
| `device_mismatch` | 403 | Сессия привязана к другому устройству (§6.9) |
| `handoff_disabled` | 403 | Пропуск в веб-админку из Terminal выключен в пространстве (§6.10) |
| `not_ready` | 503 | Сервер не готов: база недоступна или её схема не та, что знает этот бинарник |
| `internal` | 500 | Ошибка сервера; подробности только в журнале сервера |

### 1.4. Страницы списков

Контракт — `crates/jafari-team-proto/src/listing.rs`, разбор — `jafari-team-server/src/http/listing.rs`.
Список без `?page=` отвечает как раньше — целиком (на это опираются Terminal, CLI и выпадающие
списки админки). С `?page=` сервер применяет фильтры списка, поиск и сортировку ко **всему**
списку и только потом отрезает страницу.

**`ListParams`** (строка запроса) — `page` (с 1; есть — ответ страницей), `limit` (по умолчанию
25, не больше 200), `q` (поиск: каждое слово, без учёта регистра, должно встретиться в одном из
полей строки), `sort` (столбец этого списка; другой — `400 invalid`), `dir` (`asc` | `desc`).
**`Paged<T>`** — `items`, `total` (строк после фильтров и поиска), `page` (номер за концом
списка сдвигается на последнюю страницу), `limit`, `unfiltered` (строк до фильтров и поиска),
`counts` (счётчики по меткам по всему списку до фильтров — для плиток над таблицей).

| Список | Свои фильтры | `sort` |
|---|---|---|
| `GET /api/v1/admin/members` | `role`, `active` | `name`, `role`, `status`, `seen` |
| `GET /api/v1/admin/devices` | `memberId`, `status` | `name`, `member`, `status`, `cert` |
| `GET /api/v1/devices` (свои) | `status` | `name`, `status`, `cert` |
| `GET /api/v1/me/webauthn` (свои ключи) | — | `name`, `added`, `used` |
| `GET /api/v1/admin/groups` | — (строки страницы — `ServerGroupRow`: `id`, `name`, `principal`, `servers`, `policies`) | `name`, `principal`, `servers`, `policies` |
| `GET /api/v1/admin/servers` | `environment`, `id` | `name`, `access`, `agent` |
| `GET /api/v1/admin/policies` | `state` (`enabled`, `disabled`, `onRequest`) | `name`, `mode` |
| `GET /api/v1/admin/revocations` | `kind` | `target`, `at`, `krl` |
| `GET /api/v1/admin/presence` | — | `member`, `server`, `since`, `heartbeat` |
| `GET /api/v1/admin/cas` | — | `kind`, `state`, `created` |
| `GET /api/v1/access/requests`, `GET /api/v1/admin/access-requests` | `status`, `memberId`, `id` (и `scope` у первого) | `requested`, `member`, `status`, `expires`, `decided`, `until` |
| `GET /api/v1/admin/break-glass` | `state` (`valid`, `expired`, `revoked`) | `label`, `issued`, `used` |
| `GET /api/v1/admin/gateways` | `id` | `name`, `state`, `seen`, `live` |
| `GET /api/v1/admin/audit` | `AuditQuery` (кроме `cursor`, `limit`) | `at`, `seq` |
| `GET /api/v1/admin/gateway-sessions`, `GET /api/v1/admin/recordings` | `GatewaySessionQuery` (кроме `cursor`, `limit`) | `started` |

Метки `counts` каждого списка перечислены в комментариях `listing.rs` рядом с его фильтрами.
Журнал и сессии шлюза листаются в самой базе (смещением), остальные списки — в памяти сервера.
Уведомления (`GET /api/v1/admin/notifications`) страниц не имеют.

## 2. Маршруты

Столбец «Доступ»: **—** без входа, **У** любой вошедший участник, **А** администратор или
владелец, **В** только владелец, **А+Ау** администратор, владелец или аудитор, **Аг** агент.
Указан основной метод. Сервер дополнительно принимает: `PUT` и `PATCH` взаимозаменяемо на
всех маршрутах изменения (`…/members/{id}`, `…/groups/{id}`, `…/servers/{id}`,
`…/policies/{id}`, `…/settings`, `…/gateways/{id}`) — тело в обоих случаях полное, кроме
`MemberPatch`; `GET` для `certificates/nonce`; `PUT` для `presence`; `POST` для
`audit/verify`. Списки администрирования принимают `?page=` (§1.4).

### 2.1. Сведения о сервере и вход

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/meta` | — | → `Meta` |
| POST | `/api/v1/auth/login/start` | — | `LoginStartRequest` → `LoginStartResponse` |
| POST | `/api/v1/auth/login/poll` | — (секрет — `pollToken`) | `LoginPollRequest` → `LoginPollResponse` |
| GET | `/login[?login=<loginId>][&lang=ru\|kk\|en]` | — | Страница входа и подтверждения, которую отдаёт сам сервер (§3.2) |
| POST | `/api/v1/auth/local` | — | `LocalLoginRequest` → `LocalLoginResponse` (200 для любого шага; неверные данные — 401) |
| POST | `/api/v1/auth/local/password` | — (текущий пароль, при подключённом TOTP — и код) | `LocalPasswordChangeRequest` → 204 |
| POST | `/api/v1/auth/login/approve` | У, **только сессия браузера (cookie)** | `LoginApproveRequest` → 204; `approve: false` — отказ |
| GET | `/api/v1/auth/csrf` | У | → `CsrfToken` |
| GET | `/auth/oidc/start[?login=<loginId>]` | — | Перенаправление к IdP клиента |
| GET | `/auth/oidc/callback` | — | Возврат от IdP |
| POST | `/api/v1/auth/logout` | У | → 204; сессия завершена, cookie сброшена |
| GET | `/api/v1/me` | У | → `Me` |

### 2.2. Участник

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/devices` | У | → `Device[]` — свои устройства |
| POST | `/api/v1/devices` | У | `RegisterDeviceRequest` → `Device` |
| POST | `/api/v1/certificates/nonce` | У | тело не читается → `CertNonce` |
| POST | `/api/v1/certificates` | У | `CertificateRequest` → `IssuedCertificate` |
| GET | `/api/v1/servers` | У | → `AccessibleServer[]` |
| GET | `/api/v1/trust` | У | → `Trust` |
| POST | `/api/v1/events` | У | `ClientEvents` (до 1000 событий) → 204 |
| POST | `/api/v1/presence` | У | `PresenceReport` (до 200 сессий) → 204 |

Регистрация устройства: имя — 1–32 символа из букв, цифр, `-`, `_`, `.`; платформа —
`windows`, `macos` или `linux`; ключ — только ed25519. Повтор с **тем же ключом** от того же
участника возвращает уже существующее устройство (безопасный повтор запроса). `409 conflict`:
ключ уже принадлежит другому участнику или отключённому устройству; у участника уже есть
устройство с таким именем; устройств больше 50.

### 2.3. Администратор

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/members` | А | → `Member[]` |
| POST | `/api/v1/admin/members` | А (роли `owner`/`admin` — В) | `MemberInput` → `Member` |
| GET | `/api/v1/admin/members/{id}` | А | → `Member` |
| PATCH | `/api/v1/admin/members/{id}` | А (если участник или новая роль — `owner`/`admin` — В) | `MemberPatch` → `Member` |
| POST | `/api/v1/admin/members/{id}/reset-credentials` | А (для `owner`/`admin` — В) | `ResetCredentialsRequest` → `Member` |
| GET | `/api/v1/admin/devices[?memberId=&status=]` | А | → `Device[]` |
| POST | `/api/v1/admin/devices/{id}/approve` | А | без тела → `Device` |
| POST | `/api/v1/admin/devices/{id}/disable` | А | без тела → `Device` |
| GET | `/api/v1/admin/groups` | А | → `ServerGroup[]` |
| POST | `/api/v1/admin/groups` | А | `ServerGroupInput` → `ServerGroup` |
| GET | `/api/v1/admin/groups/{id}` | А | → `ServerGroup` |
| PUT | `/api/v1/admin/groups/{id}` | А | `ServerGroupInput` → `ServerGroup` |
| DELETE | `/api/v1/admin/groups/{id}` | А | → 204; 409, пока на группу ссылаются серверы или политики |
| GET | `/api/v1/admin/servers` | А | → `TeamServer[]` |
| POST | `/api/v1/admin/servers` | А | `TeamServerInput` → `TeamServer` |
| GET | `/api/v1/admin/servers/{id}` | А | → `TeamServer` |
| PUT | `/api/v1/admin/servers/{id}` | А | `TeamServerInput` → `TeamServer` |
| DELETE | `/api/v1/admin/servers/{id}` | А | → 204 |
| POST | `/api/v1/admin/servers/{id}/enroll` | А | без тела → `EnrollmentToken` (одноразовый, 1 час) |
| GET | `/api/v1/admin/policies` | А | → `Policy[]` |
| POST | `/api/v1/admin/policies` | А | `PolicyInput` → `Policy` |
| GET | `/api/v1/admin/policies/{id}` | А | → `Policy` |
| PUT | `/api/v1/admin/policies/{id}` | А | `PolicyInput` → `Policy` |
| DELETE | `/api/v1/admin/policies/{id}` | А | → 204 |
| GET | `/api/v1/admin/revocations` | А | → `Revocation[]` |
| POST | `/api/v1/admin/revocations` | А | `RevocationRequest` → `Revocation` |
| GET | `/api/v1/admin/audit` | А+Ау | параметры `AuditQuery` → `Page<AuditRecord>`, от новых к старым; `limit` 1–500, по умолчанию 100 |
| GET | `/api/v1/admin/audit/verify` | А+Ау | → `AuditVerification` |
| GET | `/api/v1/admin/presence` | А+Ау | → `PresenceEntry[]` |
| GET | `/api/v1/admin/cas` | А | → `CaInfo[]` (открытые ключи обоих CA) |
| GET | `/api/v1/admin/settings` | А | → `SpaceSettings` (секреты пустые) |
| PUT | `/api/v1/admin/settings` | **В** | `SpaceSettings` → `SpaceSettings` |

Маршрута удаления участника нет: участника отключают (`MemberPatch.active = false`), его
записи в журнале остаются.

### 2.4. Агент на целевом сервере

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| POST | `/api/v1/agent/enroll` | — (секрет — одноразовый `token`) | `AgentEnrollRequest` → `AgentEnrollResponse` |
| GET | `/api/v1/agent/bundle?configVersion=&krlVersion=` | Аг | → `AgentBundle`; **304 без тела**, если обе версии равны текущим |
| POST | `/api/v1/agent/events` | Аг | `AgentReport` (до 2000 событий) → 204 |

Агент только сам ходит к Team Server; входящих соединений к нему нет (TD-012).

- **304.** Агент передаёт версии, которые уже применил. Если хотя бы одна отличается (или не
  передана), приходит полный набор. Версии не убывают; агент отказывается применять набор с
  меньшей версией. `pollIntervalSecs` сервер отдаёт в пределах 5–3600 с (по умолчанию 30,
  `JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS`), агент приводит к тем же границам.
- **Повторное подключение** (`enroll` с новым токеном для того же сервера) заменяет токен
  прежнего агента.
- **Сертификат хоста** выпускается при подключении агента на 30 дней и перевыпускается при
  опросе, когда до конца остаётся меньше 10 дней. Имена в нём — из каталога (`host`), а не от
  агента (угроза T11).
- **Доставка событий — «не меньше одного раза».** Отчёт, ответ на который потерялся, агент
  отправит снова. Чтобы повтор не задвоил журнал, агент нумерует события подряд и передаёт
  `firstSeq` — номер первого события в отчёте; сервер пропускает номера, которые для этого
  сервера уже записал.
- **Вход в обход команды.** Принятый `sshd` вход, сделанный не по сертификату, выпущенному
  этим Team Server (пароль, личный ключ из `authorized_keys`, чужой CA), записывается в журнал
  отдельным видом `sshd.accepted.bypass` (§5.6).

## 3. Поток входа

Вход начинает Terminal или CLI, а завершает браузер. Пароль и код IdP в Terminal не вводятся.

1. Terminal: `GET /api/v1/meta` — проверяет `apiVersion`, узнаёт имя пространства и какие
   способы входа включены (`oidcEnabled`, `localLoginEnabled`).
2. Terminal: `POST /api/v1/auth/login/start` с `{ client: "terminal", clientVersion }`.
   Ответ: `pollToken` (секрет `jtp_…`, остаётся в Terminal), `verificationUrl`
   (`<публичный адрес>/login?login=<loginId>`), `userCode`, `expiresInSecs` (600),
   `pollIntervalSecs` (2).
3. Terminal открывает `verificationUrl` в системном браузере и показывает `userCode`. Клиент
   открывает адрес, только если он `https://` (или `http://` на обратной петле) и без
   вложенных учётных данных.
4. Браузер попадает на страницу `/login?login=<loginId>` (§3.2). **Код на странице не
   показывается** (Ф2): ссылку мог прислать кто угодно, и страница, которая сама знает код,
   позволила бы подтвердить чужой вход одним нажатием.
5. Человек сначала доказывает, кто он, одним из трёх способов:
   - **OIDC:** ссылка `/auth/oidc/start?login=<loginId>` → IdP клиента (Authorization Code +
     PKCE, TD-006) → `/auth/oidc/callback`;
   - **локальная учётка:** `POST /api/v1/auth/local` с `email`, `password`, `totp` и `login`
     (§3.1) → `confirm_required` и одноразовый `approvalToken` (`jtc_…`, 10 минут); сессия
     браузера при этом не создаётся;
   - **уже открытая сессия браузера.**

   Вход сам по себе **ничего не подтверждает**. Дальше — отдельный экран подтверждения: он
   называет программу и её версию, адрес, с которого начат вход, и время, и просит **ввести
   код, который показывает Terminal**. Подтверждение — `POST /api/v1/auth/login/approve` с
   `{ login, approve: true, userCode }` и либо cookie сессии с заголовком CSRF, либо
   `approvalToken`. Регистр, пробелы и дефис в коде не важны. Неверный код — `400 invalid`;
   пятый неверный код отклоняет запрос входа (запись `member.login.denied`). Отказ
   (`approve: false`) кода не требует. Один участник может дать не больше 20 ответов за
   10 минут (`429`).
6. Terminal раз в `pollIntervalSecs` вызывает `POST /api/v1/auth/login/poll` с `pollToken`.
   Ответ `status`: `pending` → ждать; `approved` → в ответе **один раз** приходит `session`;
   `denied` или `expired` → вход не состоялся. Сессия создаётся в момент этого опроса, и
   только если участник всё ещё действует.
7. Terminal кладёт `session.token` в системное хранилище ОС. `session.id` не секретен: он
   называет сессию в доказательстве устройства и в журнале.
8. `GET /api/v1/me` → участник, роль, срок сессии, разрешены ли личные серверы.

**Срок сессии.** Маршрута продления нет: после `session.expiresAt` вход повторяется через
браузер. Срок задаёт `SpaceSettings.sessionTtlSecs`: по умолчанию **12 часов** (43 200 с —
рабочий день), допустимо от 15 минут до 30 дней, меняет только владелец. Уменьшение срока
действует и на существующие сессии (Ф2): сессия старше нового срока заканчивается сразу. Когда сессия заканчивается (любой ответ
401), клиент переходит в состояние `needsSignIn`, **перестаёт пользоваться своим
сертификатом и стирает его и токен** у себя; ключ устройства и адрес пространства остаются,
поэтому повторный вход не требует новой регистрации устройства. Сервер при этом сертификат
не отзывает: он истекает по собственному сроку (срок политики); если нужно раньше — отзовите
явно. Пока Team Server просто недоступен (нет связи, а не 401), сохранённый сертификат
продолжает работать до своего истечения.

### 3.1. Локальная учётка: шаги

`POST /api/v1/auth/local` отвечает 200 с `LocalLoginResponse.status`:

| `status` | Что делать |
|---|---|
| `password_change_required` | Пароль начальный: сменить через `POST /api/v1/auth/local/password` (новый — от 12 символов, не равен текущему), затем повторить вход |
| `totp_enroll_required` | Второй фактор ещё не подключён: показать `totpEnrollment.secret` (Base32) и `otpauthUrl`, повторить запрос с `totp` — кодом из приложения. Секрет остаётся тем же, пока код его не подтвердит |
| `totp_required` | Повторить запрос с `totp` |
| `ok` | Вход выполнен: установлена cookie сессии, в ответе `csrfToken` |
| `confirm_required` | В запросе был `login`, учётные данные верны. Ничего ещё не подтверждено: показать экран подтверждения и отправить `LoginApproveRequest` с `approvalToken` и введённым кодом. Сессия браузера не создана |
| `approved` | С Ф2 не возвращается (вход сам ничего не подтверждает); значение оставлено в типе для старых клиентов |

Неверные почта, пароль или код — `401 unauthorized` (одинаково для несуществующей учётки).
Подбор ограничен:

- **по учётке:** пятая подряд ошибка блокирует её на 30 с, дальше срок удваивается до
  15 минут (`429 rate_limited` с `Retry-After`). Пятая ошибка существующей учётки — запись
  `member.login.lockout` и уведомление `login.lockout`;
- **по адресу:** после 50 неудачных входов за 10 минут адрес не может пробовать **новые**
  учётки. Пары «адрес + учётка», которые уже успешно входили с этого адреса за последние
  30 дней, не блокируются: офис за одним NAT не остаётся без входа из-за чужого подбора;
- **начатые входы** (`login/start`) не отклоняются вовсе: у одного адреса не больше 60
  ожидающих запросов, при превышении вытесняется самый старый (он отвечает `expired`).
  Раньше 120 запросов с адреса блокировали вход всем, кто за этим адресом.

Код TOTP нельзя использовать дважды. `POST /api/v1/auth/local/password` завершает все сессии
участника.

### 3.2. Страницы входа

Страница входа и подтверждения **одна** — `/login`, её отдаёт сам Team Server (без
встроенных скриптов, строгая CSP). Только на неё ведёт `verificationUrl`.

- Язык страницы — русский, казахский или английский: `?lang=ru|kk|en`, иначе лучший из трёх в
  `Accept-Language` браузера; браузер без этих языков получает английский, запрос без
  заголовка — русский (как веб-админка). На том же языке сообщения скрипта страницы и
  страницы единого входа (`/auth/oidc/*`).
- `/login?login=<loginId>`: показывает, какая программа просит вход («Программа»), с какого
  адреса («Адрес запроса») и когда («Начат»); **кода не показывает**. Без сессии браузера —
  форма локального входа (со сменой начального пароля и подключением TOTP) и ссылка единого
  входа; после входа или с уже открытой сессией — экран подтверждения: поле для кода из
  приложения, «Подтвердить» и «Отклонить». Истёкший или уже отвеченный запрос — страница
  «Срок запроса на вход истёк» (410).
- `/login` без `?login=`: если сервер отдаёт веб-админку (`JAFARI_TEAM_ADMIN_DIR`) —
  перенаправление на `/`; иначе простая форма входа.
- Веб-админка (SPA) имеет собственный экран входа в консоль — `/signin`: тот же пошаговый
  локальный вход (смена пароля → подключение TOTP → код). Подтверждения входов Terminal в
  админке нет.

## 4. Устройство и сертификат (доказательство владения ключом)

Сертификат выдаётся на **ключ устройства**, а не на человека (TD-007). Закрытая часть ключа
не покидает устройство; серверу нужно доказательство, что запрос пришёл от его владельца.

**Регистрация (один раз на устройство).**

1. Terminal создаёт ключ ed25519, закрытую часть кладёт в системное хранилище ОС.
2. `POST /api/v1/devices` с `{ name, platform, publicKey }` → `Device`.
3. Если пространство требует подтверждения (`requireDeviceApproval`), статус — `pending`:
   запрос сертификата ответит `device_pending`, пока администратор не вызовет
   `…/admin/devices/{id}/approve`.

**Выпуск и продление сертификата.**

1. `POST /api/v1/certificates/nonce` → `{ nonce, expiresInSecs }`. Значение одноразовое,
   живёт 60 секунд и привязано к сессии. Тело запроса сервер не читает (клиент шлёт
   `{"deviceId": …}` — оно игнорируется).
2. Terminal подписывает ключом устройства сообщение

   ```
   jafari-team-device-proof-v1\n<id сессии>\n<id устройства>\n<nonce>
   ```

   в формате OpenSSH `SSHSIG`: пространство имён `jafari-team-device-proof-v1`, хеш SHA-512,
   результат — PEM `-----BEGIN SSH SIGNATURE-----` (`jafari_team_ca::sign_proof`).
3. `POST /api/v1/certificates` с `{ deviceId, nonce, proof }`.
4. Сервер проверяет: сессия жива; устройство принадлежит участнику и активно; nonce выдан
   этой сессии и ещё не использован; подпись сделана зарегистрированным ключом этого
   устройства (`verify_proof`). Затем по политикам собирает метки и срок и подписывает
   сертификат ключом CA пользователей.
5. Ответ `IssuedCertificate`: строка сертификата OpenSSH, `serial`, `keyId`
   (`<участник>@<пространство>/<устройство>/<серийный номер>`), `principals`, `validAfter`,
   `validBefore`, `renewAfter`.
6. После `renewAfter` (выпуск + ⅔ срока) Terminal повторяет шаги 1–5 заранее, не дожидаясь
   истечения.

**Несколько политик.** Сертификат один, поэтому всё, в чём подходящие участнику политики
расходятся, решается в строгую сторону (`crates/jafari-team-server/src/policy.rs`): метки —
объединение; срок — наименьший (в границах CA); проброс портов и агента — только если его
разрешают **все** подходящие политики; адреса источника — пересечение сетей политик, которые
их ограничивают. Если сети не пересекаются, сертификат не выдаётся (`no_access`), пока
администратор не поправит политики. Отказы записываются в журнал (`certificate.refused`).

Что это даёт: украденный токен сессии без ключа устройства сертификат не получит;
перехваченное доказательство нельзя повторить (nonce одноразовый) и нельзя использовать
в другой сессии или для другого устройства (они входят в подписанное сообщение).

Границы, которые проверяет сам CA (`jafari-team-ca`): срок сертификата пользователя от 15
минут до 12 часов; хотя бы одна метка; начало действия сдвинуто на 60 секунд назад (допуск
на расхождение часов).

## 5. Типы

Необязательное поле (`Option`) в JSON равно `null` или отсутствует.

### 5.1. Общие

**`Environment`** — `production`, `staging`, `development`, `testing`. Метки сертификата:
`env-prod`, `env-staging`, `env-dev`, `env-test`.

**`Role`** — `owner`, `admin`, `member`, `auditor`.

**`Meta`**

| Поле | Тип | Смысл |
|---|---|---|
| `apiVersion` | число | Версия API (сейчас 1) |
| `serverVersion` | строка | Версия Team Server |
| `spaceId` | строка | Идентификатор пространства |
| `space` | строка | Короткое имя, входит в `keyId` (`alice@<space>/…`) |
| `spaceName` | строка | Название для людей |
| `oidcEnabled` | да/нет | Вход через IdP включён |
| `localLoginEnabled` | да/нет | Локальные учётки включены |

### 5.2. Вход и участник

**`LoginStartRequest`** — `client` (`terminal`, `cli` или `web`), `clientVersion`.

**`LoginStartResponse`** — `pollToken`, `verificationUrl`, `userCode`, `expiresInSecs`,
`pollIntervalSecs`.

**`LoginPollRequest`** — `pollToken`.

**`LoginPollResponse`** — `status` (`pending`, `approved`, `denied`, `expired`), `session`
(`Session` или `null`; приходит один раз при `approved`).

**`Session`** — `id` (не секрет), `token` (секрет), `expiresAt`.

**`LocalLoginRequest`** — `email`, `password`, `totp` (необязательно), `login` (необязательно:
какой ожидающий вход Terminal/CLI подтверждает этот вход в браузере).

**`LocalLoginResponse`** — `status` (`ok`, `confirm_required`, `approved`, `totp_required`,
`totp_enroll_required`, `password_change_required`; §3.1), `totpEnrollment`
(`TotpEnrollment` или `null`), `csrfToken` (строка при `ok`, иначе `null`), `approvalToken`
(необязательно; при `confirm_required`), `webauthn` (необязательно, с Ф3: при
`totp_required`, если у учётки есть ключи безопасности; §8.3).

**`TotpEnrollment`** — `secret` (Base32 для ручного ввода), `otpauthUrl` (`otpauth://totp/…`
для QR-кода).

**`LocalPasswordChangeRequest`** — `email`, `currentPassword`, `newPassword`, `totp`
(обязателен, когда второй фактор уже подключён).

**`LoginApproveRequest`** — `login` (идентификатор ожидающего входа), `approve` (`false` —
отказать).

**`CsrfToken`** — `csrfToken`.

**`Member`**

| Поле | Тип | Смысл |
|---|---|---|
| `id` | строка | |
| `login` | строка | Короткое имя, входит в `keyId` (`alice`) |
| `email` | строка | |
| `displayName` | строка | |
| `role` | `Role` | |
| `active` | да/нет | `false` — отключён |
| `idpGroups` | строки | Группы из IdP; на них могут ссылаться политики |
| `createdAt` | время | |
| `lastSeenAt` | время или `null` | |

**`Me`** — `member` (`Member`), `sessionId`, `sessionExpiresAt`, `personalServersAllowed`
(разрешает ли пространство личные серверы на этом устройстве).

### 5.3. Устройства и сертификаты

**`DeviceStatus`** — `pending`, `active`, `disabled`.

**`Device`**

| Поле | Тип | Смысл |
|---|---|---|
| `id` | строка | |
| `memberId` | строка | Владелец |
| `name` | строка | Короткое имя, входит в `keyId` (`laptop-1`) |
| `platform` | строка | `windows`, `macos`, `linux` |
| `publicKey` | строка | Открытый ключ устройства, строка OpenSSH |
| `fingerprint` | строка | `SHA256:…` |
| `status` | `DeviceStatus` | |
| `createdAt` | время | |
| `lastCertificateAt` | время или `null` | Когда выдан последний сертификат |

**`RegisterDeviceRequest`** — `name`, `platform`, `publicKey`.

**`CertNonce`** — `nonce`, `expiresInSecs`.

**`CertificateRequest`** — `deviceId`, `nonce`, `proof` (PEM `SSH SIGNATURE`, §4).

**`IssuedCertificate`** — `certificate` (строка `ssh-ed25519-cert-v01@openssh.com AAAA…`),
`serial`, `keyId`, `principals`, `validAfter`, `validBefore`, `renewAfter`.

### 5.4. Каталог и политики

**`ServerGroup`** — `id`, `name`, `principal` (метка группы, например `grp-billing`).

**`ServerGroupInput`** — `name`, `principal` (необязательно; по умолчанию `grp-<имя>`; должна
начинаться с `grp-`). Метку нельзя сменить, пока её называют серверы.

**`OsUser`** — `user` (пользователь ОС на сервере), `principals` (с какими метками под ним
можно войти).

**`TeamServer`** (сервер глазами администратора)

| Поле | Тип | Смысл |
|---|---|---|
| `id` | строка | |
| `name` | строка | |
| `host` | строка | Адрес, по которому подключаются; он же вписан в сертификат хоста |
| `port` | число | |
| `environment` | `Environment` | |
| `groupId` | строка или `null` | |
| `osUsers` | `OsUser[]` | |
| `notes` | строка | |
| `agent` | `AgentState` | |
| `createdAt` | время | |

**`TeamServerInput`** — те же поля без `id`, `agent`, `createdAt`.

**`AgentState`** — `enrolled`, `lastSeenAt`, `krlVersion` (какую версию списка отзыва сервер
применил; меньше версии пространства — отзыв ещё не дошёл), `sshdVersion`,
`hostCertificate` (есть ли сертификат хоста).

**`AccessibleServer`** (сервер глазами участника — только то, чем он может пользоваться) —
`id`, `name`, `host`, `port`, `environment`, `group` (название или `null`), `osUsers` (имена
пользователей ОС, под которыми его пускают текущие политики), `notes`.

**`Trust`** — `hostCas` и `userCas` (открытые ключи CA; во время ротации — по два),
`krlVersion`.

**`Policy`** — «кто получает какие метки и на сколько»

| Поле | Тип | Смысл |
|---|---|---|
| `id` | строка | |
| `name` | строка | |
| `subjects` | `PolicySubjects` | К кому применяется |
| `environments` | `Environment[]` | Метки окружений |
| `groupIds` | строки | Группы серверов; пусто — без меток групп |
| `ttlSecs` | число | Срок сертификата |
| `permitPortForwarding` | да/нет | |
| `permitAgentForwarding` | да/нет | |
| `sourceAddresses` | строки | CIDR для `source-address`; пусто — откуда угодно |
| `enabled` | да/нет | |

**`PolicyInput`** — то же без `id`.

**`PolicySubjects`** — `memberIds`, `roles`, `idpGroups`. Участник подходит, если указан по
идентификатору, по роли или состоит в одной из групп IdP.

### 5.5. Администрирование

**`MemberInput`** — `login`, `email`, `displayName`, `role`, `initialPassword` (только для
локальных учёток; участник обязан его сменить).

**`MemberPatch`** — `displayName`, `role`, `active` (все необязательны). `active: false` —
отключение сотрудника: сессии завершаются, устройства и сертификаты отзываются.

**`ResetCredentialsRequest`** — `initialPassword` (от 8 символов). Задаёт локальной учётке
новый начальный пароль (его придётся сменить), снимает подключённый TOTP и завершает сессии —
на случай потерянного телефона или забытого пароля.

**`RevocationKind`** — `certificate` (один сертификат по серийному номеру), `device` (ключ
устройства: все когда-либо выданные ему сертификаты), `member` (все устройства участника).

**`RevocationRequest`** — `kind`, `target` (серийный номер десятичной строкой, id устройства
или id участника), `reason`.

**`Revocation`** — `id`, `kind`, `target`, `reason`, `byMemberId` (или `null`), `at`,
`krlVersion` (первая версия списка отзыва, где запись появилась).

**`CaInfo`** — `kind` (`user` или `host`), `publicKey`, `fingerprint`, `signer` (`file` —
ключ запечатан секретом сервера и лежит в PostgreSQL, файла с ключом нет, имя значения
историческое; `pkcs11` — ключ в HSM, с Ф3, §8.1),
`createdAt`, `active`. Закрытый ключ через API не отдаётся никогда.

**`EnrollmentToken`** — `token` (одноразовый секрет `jte_…`, срок 1 час), `expiresAt`,
`installCommand` — готовая команда для целевого сервера. С Ф2 токена **нет в командной
строке** (его видно в списке процессов и в истории оболочки): он подаётся агенту на
стандартный ввод. По умолчанию это три строки:

```text
sudo jafari-team-agent enroll --server <публичный адрес> --token-stdin <<'JAFARI_TEAM_ENROLL_TOKEN' && sudo systemctl enable --now jafari-team-agent
<token>
JAFARI_TEAM_ENROLL_TOKEN
```

Команда подключает сервер и запускает службу агента. Интерфейс должен показывать и копировать
её **целиком, с переводами строк**. Шаблон меняется настройкой сервера
`JAFARI_TEAM_AGENT_INSTALL_COMMAND` (подстановки `{server}` и `{token}`).

**`SpaceSettings`**

| Поле | Тип | Смысл |
|---|---|---|
| `spaceName` | строка | |
| `requireDeviceApproval` | да/нет | Новое устройство ждёт подтверждения |
| `personalServersAllowed` | да/нет | Можно ли держать личные серверы рядом с командными |
| `sessionTtlSecs` | число | Срок сессии: 900–2 592 000 с, по умолчанию 43 200 (12 ч) |
| `oidc` | `OidcSettings` или `null` | |
| `siem` | `SiemSettings` или `null` | |

**`OidcSettings`** — `issuer`, `clientId`, `clientSecret` (только запись: в ответах пусто;
пустое значение в запросе сохраняет прежнее), `groupsClaim` (имя поля ID-токена с группами,
обычно `groups`), `autoProvision` (создавать участника при первом входе с ролью `member` или
требовать приглашения).

**`SiemSettings`** — `kind` (`syslog` — RFC 5424 по TCP/TLS, или `webhook` — JSON POST),
`target` (`host:port` или URL), `tls`, `token` (только запись; bearer-токен для webhook).

### 5.6. Журнал и присутствие

**`ClientEvent`** — то, что Terminal сообщает о себе; в журнале помечается `client`
(«со слов клиента», угроза T12)

| Поле | Тип | Смысл |
|---|---|---|
| `at` | время | |
| `kind` | строка | `session.open`, `session.close`, `action` |
| `serverId` | строка | Сервер команды |
| `osUser` | строка | |
| `command` | строка | Идентификатор операции реестра (`service.restart` …) для `action` |
| `preview` | строка | Очищенный от секретов вид командной строки |
| `sudo` | да/нет | |
| `outcome` | строка | `ok`, `failed`, `cancelled`, `refused`; пусто для событий сессии |
| `exitCode` | число или `null` | |
| `durationMs` | число | |

**`ClientEvents`** — `deviceId`, `events`.

**`PresenceReport`** — `deviceId`, `sessions` (`OpenSession[]`: `serverId`, `osUser`, `since`).
Terminal шлёт его раз в 60 секунд и при изменении; сервер считает сессию открытой, пока
последнему сообщению меньше 150 секунд.

**`PresenceEntry`** — `memberId`, `memberLogin`, `deviceName`, `serverId`, `serverName`,
`environment`, `osUser`, `since`, `lastHeartbeatAt`.

**`AuditRecord`** — запись журнала (только дописывание, хеш-цепочка, TD-008)

| Поле | Тип | Смысл |
|---|---|---|
| `seq` | число | Порядковый номер |
| `at` | время | |
| `source` | строка | `server` (сделал сам Team Server), `agent` (сообщил `sshd` целевого сервера), `client` (сообщил Terminal) |
| `kind` | строка | См. таблицу видов ниже |
| `memberId`, `memberLogin` | строка или `null` | |
| `deviceId` | строка или `null` | |
| `serverId`, `serverName` | строка или `null` | |
| `environment` | `Environment` или `null` | |
| `details` | объект | Подробности, зависят от `kind` |
| `hash` | строка | SHA-256 (hex) от хеша предыдущей записи и содержимого этой |

Виды записей (`kind`) по источникам:

| Источник | Виды |
|---|---|
| `server` | `space.init`, `ca.create`, `settings.update`; `member.create`, `member.update`, `member.activate`, `member.deactivate`, `member.revoke`, `member.credentials.reset`, `member.password.change`, `member.totp.enroll`; `member.login`, `member.login.failed`, `member.login.denied`, `member.logout`, `session.create`; `device.register`, `device.approve`, `device.revoke`; `certificate.issue`, `certificate.refused`, `certificate.revoke`, `host_certificate.issue`; `group.create/update/delete`, `server.create/update/delete`, `policy.create/update/delete`; `agent.enroll_token.create`, `agent.enroll`, `agent.enroll.failed` |
| `agent` | `sshd.accepted` — вход по сертификату этого Team Server (запись привязана к участнику и устройству по серийному номеру и `keyId`); **`sshd.accepted.bypass`** — `sshd` принял вход, сделанный **не** по такому сертификату (в `details.reason` — `no certificate: <способ>` от агента); `sshd.rejected` — `sshd` отказал сертификату (отозванный сертификат `sshd` называет только отпечатком ключа, без `keyId` и номера — тогда запись привязывается к устройству по этому отпечатку: «предъявлен ключ этого устройства»); `sshd.closed`; `agent.error` — агент начал сообщать об ошибке применения настроек |
| `client` | `session.open`, `session.close`, `action` — со слов Terminal |

`details` событий `sshd.*`: `reportedAt`, `osUser`, `keyId`, `serial`, `sourceIp`, `reason`.
Журнал не чистится: срок хранения — на стороне вашей PostgreSQL и SIEM.

**Экспорт в SIEM** (`SiemSettings`) идёт по порядку, «не меньше одного раза»: при сбое пачка
(до 200 записей) отправляется снова с растущей паузой до 5 минут; записи, сделанные до
настройки экспорта, уйдут после неё.

- `syslog`: RFC 5424 по TCP (при `tls: true` — TLS, доверие — системные корневые
  сертификаты), кадрирование по длине (RFC 6587). Строка:
  `<PRI>1 <время RFC 3339> <имя хоста из публичного адреса> jafari-team-server - <kind> - <AuditRecord как JSON>`;
  facility 13 (log audit), важность: 4 — отказы и ошибки (`*.failed`, `*.refused`,
  `*.denied`, `sshd.rejected`, `agent.error`), 5 — изменения доступа (отзывы, политики,
  настройки, CA, `member.update`, `member.deactivate`), 6 — остальное.
- `webhook`: `POST` JSON `{ "space": "<короткое имя>", "records": [AuditRecord, …] }`, при
  заданном `token` — `Authorization: Bearer <token>`.

**`AuditQuery`** (строка запроса) — `memberId`, `serverId`, `kind`, `source`, `environment`,
`from`, `to`, `cursor`, `limit`.

**`AuditVerification`** — `ok`, `records` (сколько записей проверено), `brokenAt` (первый
номер, где хеш не сошёлся, или `null`), `headHash`.

### 5.7. Агент

**`AgentEnrollRequest`** — `token`, `hostname`, `hostPublicKey` (открытый ключ хоста ed25519),
`sshdVersion`, `agentVersion`.

**`AgentEnrollResponse`** — `serverId`, `agentToken`.

**`AgentBundle`** — всё, что агент записывает на свой сервер

| Поле | Тип | Смысл |
|---|---|---|
| `configVersion` | число | Версия настроек |
| `userCas` | строки | Строки файла `TrustedUserCAKeys` |
| `osUsers` | `OsUser[]` | Содержимое `AuthorizedPrincipalsFile` по пользователям ОС |
| `hostCertificate` | строка или `null` | Сертификат хоста, когда ключ хоста известен |
| `krlVersion` | число | Версия списка отзыва |
| `krl` | строка | Base64 двоичного KRL для `RevokedKeys` |
| `pollIntervalSecs` | число | Как часто спрашивать снова |

**`SshdEvent`** — то, что записал `sshd`, разобранное агентом; достоверный след входов

| Поле | Тип | Смысл |
|---|---|---|
| `at` | время | |
| `kind` | строка | `accepted`, `rejected`, `closed` (прочие значения сервер пропускает) |
| `osUser` | строка | |
| `keyId` | строка | `keyId` сертификата (`alice@acme/laptop-1/1001`); пусто, если вход не по сертификату команды |
| `serial` | число или `null` | |
| `sourceIp` | строка | |
| `reason` | строка | Причина отказа, если `sshd` её назвал. Для **принятого** входа не по сертификату команды агент пишет сюда `no certificate: <способ>` (`password`, `publickey` …) |

**`AgentReport`** — `events` (`SshdEvent[]`), `firstSeq` (необязательно: номер первого события
в `events`; события нумеруются подряд, сервер пропускает уже записанные номера),
`configVersion`, `krlVersion`, `sshdOk` (`sshd -t` прошёл после последней записи),
`sshdVersion`, `agentVersion`, `error` (последняя ошибка применения, пусто — всё хорошо).

## 6. Ф2: контроль

Всё в этом разделе — дополнение контракта v1 (`crates/jafari-team-proto/src/phase2.rs`, типы
TypeScript — `packages/shared-types/src/generated/team/`). Клиент Ф1 продолжает работать с
сервером Ф2; что для него изменилось в поведении — §6.9.

Обозначения ролей — как в §2: У — любой участник, А — администратор и владелец, В — только
владелец, Ау — администратор, владелец и аудитор.

### 6.1. Живость и готовность

| Метод | Путь | Кто | Ответ |
|---|---|---|---|
| GET | `/healthz` | — | `200`, текст `ok`: процесс жив. Базу не трогает |
| GET | `/readyz` | — | `200` `Health` `{ "status": "ok" }`, когда база отвечает и её схема **ровно та**, которую знает этот бинарник; иначе `503` `{ "status": "unavailable" }`. Подробностей анонимному вызову не сообщает |

Сервер **отказывается стартовать**, если схема базы новее, чем он знает (базу уже обновил
более новый выпуск), — так же как и при схеме старее.

### 6.2. Доступ по запросу

Политика с `requiresApproval: true` сама ничего не даёт. Участник, подходящий под неё, просит
одно из её окружений или одну из её групп на время и с причиной; решает другой человек.

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/access/requestable` | У | → `RequestableAccess[]`: что можно попросить |
| GET | `/api/v1/access/requests` | У | `?scope=mine` (по умолчанию) — свои запросы; `?scope=approve` — ожидающие, которые вызывающий вправе решить → `AccessRequest[]` |
| POST | `/api/v1/access/requests` | У | `AccessRequestInput` → `AccessRequest` |
| POST | `/api/v1/access/requests/{id}/cancel` | автор запроса | → `AccessRequest`; только пока `pending` |
| POST | `/api/v1/access/requests/{id}/decide` | А или участник из `approverMemberIds` политики; **никогда не автор** (`403`) | `AccessDecision` → `AccessRequest` |
| GET | `/api/v1/admin/access-requests` | Ау | `?status=&memberId=&id=` → `AccessRequest[]` |
| POST | `/api/v1/admin/access-requests/{id}/revoke` | А | `CommentRequest` → `AccessRequest`: досрочно прекращает действующее разрешение |

Правила:

- длительность — от 5 минут до `maxRequestSecs` политики (0 = 8 часов), но не больше 7 дней;
  причина — 1–500 символов;
- нерешённый запрос истекает через `SecuritySettings.accessRequestTtlSecs` (по умолчанию
  24 часа);
- одобренный запрос добавляет метку (`env-prod`, `grp-…`) в сертификаты участника до
  `grantExpiresAt`. **Сертификат не переживает разрешение:** его срок — наименьшее из срока
  политики и остатка разрешения; когда до конца осталось меньше минуты, разрешение уже не
  учитывается. Каталог серверов участника (`GET /api/v1/servers`) показывает такие серверы,
  пока разрешение действует;
- досрочное прекращение (`revoke`) закрывает выдачу новых сертификатов. Уже выданный
  сертификат живёт до своего срока (не дольше разрешения); если нужно немедленно — отзовите
  сертификат или устройство (§2.3);
- журнал: `access.request.create`, `.approved`, `.denied`, `.cancelled`, `.expired`,
  `.revoked`; выпуск сертификата по разрешению несёт в `details` `accessRequests` (номера
  запросов) и `clampedToGrant`.

**`RequestableAccess`** — `policyId`, `policyName`, `environments`, `groups` (`ServerGroup[]`),
`maxDurationSecs`.
**`AccessRequestInput`** — ровно одно из `environment` и `groupId`; `durationSecs`; `reason`.
**`AccessRequest`** — `id`, `memberId`, `memberLogin`, `policyId`, `policyName`, `environment`,
`groupId`, `principal`, `durationSecs`, `reason`, `status` (`pending`, `approved`, `denied`,
`cancelled`, `expired`, `revoked`), `createdAt`, `expiresAt`, `decidedByMemberId`,
`decidedByLogin`, `decidedAt`, `comment`, `grantExpiresAt`.
**`AccessDecision`** — `approve`, `comment` (до 500 символов). **`CommentRequest`** — `comment`.

### 6.3. «Четыре глаза»

Выключено по умолчанию (`SecuritySettings.fourEyes`). Когда включено, перечисленные вызовы не
применяются сразу: они отвечают **`202 Accepted`** с телом `PendingChange` вместо обычного
`200`, а применяет изменение второй администратор или владелец.

| Вызов Ф1 | Когда ждёт второго человека |
|---|---|
| `POST /api/v1/admin/policies`, `PUT /api/v1/admin/policies/{id}` | Итоговая политика включена и даёт `production` (в том числе через группу с серверами PROD) |
| `PUT /api/v1/admin/servers/{id}` | У сервера PROD меняются пользователи ОС, пользователи «разбить стекло» или окружение |
| `PATCH /api/v1/admin/members/{id}` | Роль становится `admin` или `owner` |
| `POST /api/v1/admin/members/{id}/reset-credentials` | Сброс у администратора или владельца, либо полный сброс (пароль и второй фактор) |
| `PUT /api/v1/admin/settings/security` | Всегда, пока правило включено (в том числе его выключение) |
| `POST /api/v1/admin/cas/{id}/emergency-retire` (1.0.0) | Всегда, пока правило включено |

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/pending-changes` | Ау | `?status=` → `PendingChange[]` |
| POST | `/api/v1/admin/pending-changes/{id}/approve` | А, **не автор** | `CommentRequest` → `PendingChange` (применено) |
| POST | `/api/v1/admin/pending-changes/{id}/reject` | А, не автор | `CommentRequest` → `PendingChange` |
| POST | `/api/v1/admin/pending-changes/{id}/cancel` | автор | → `PendingChange` |

Изменение применяется при одобрении тем же кодом и с теми же проверками, что и прямой вызов,
**от имени автора**: если автор к этому моменту отключён или потерял роль — `409`, изменение
не применяется. Ожидающее изменение истекает через `pendingChangeTtlSecs` (7 дней). Пока
правило включено, сервер не даёт остаться меньше чем с двумя действующими
администраторами/владельцами. Журнал: `change.proposed`, `.approved`, `.rejected`,
`.cancelled`, `.expired`. Интерфейс обязан обрабатывать `202` у перечисленных вызовов.

**`PendingChange`** — `id`, `kind` (`policy.create`, `policy.update`, `server.update`,
`member.role`, `member.credentials.reset`, `settings.security`, `ca.emergency_retire`), `summary` (строка на
английском), `targetId`, `authorMemberId`, `authorLogin`, `createdAt`, `expiresAt`, `status`
(`pending`, `approved`, `rejected`, `cancelled`, `expired`), `decidedByMemberId`,
`decidedByLogin`, `decidedAt`, `comment`, `change` (предложенное тело исходного вызова без
секретов).

### 6.4. Настройки безопасности и диагностика

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/settings/security` | А | → `SecuritySettings` |
| PUT | `/api/v1/admin/settings/security` | В | `SecuritySettings` → `SecuritySettings` или `202 PendingChange` |
| GET | `/api/v1/admin/diagnostics` | А | → `ServerDiagnostics` |

**`SecuritySettings`** — `fourEyes`; `pendingChangeTtlSecs` (1 час — 30 дней, по умолчанию
7 дней); `accessRequestTtlSecs` (5 минут — 7 дней, 24 часа); `revocationLagSecs` (1 минута —
1 день, 5 минут); `agentSilenceSecs` (1 минута — 7 дней, 10 минут); `breakGlassTtlDays`
(1–90, 30); `notifyWebhook` (`NotifyWebhook` или `null`); `adminHandoff` (пропуск в
веб-админку из Terminal, §6.10; в ответах есть всегда, по умолчанию `true`; отсутствует в
запросе — значение не меняется). Отдельно от `SpaceSettings`, чтобы старая админка, сохраняя
`SpaceSettings` целиком, не могла их сбросить.
**`NotifyWebhook`** — `url` (`https://…`; `http://` только на обратной петле), `token`
(только для записи: в ответах пуст; пустой в запросе с тем же `url` — сохранить прежний).
**`ServerDiagnostics`** — `serverVersion`, `schemaVersion`, `publicUrlHttps`,
`insecureHttpOverride`, `trustedProxyHops`, `proxyWarnings` (строки на английском: признаки
того, что `JAFARI_TEAM_TRUSTED_PROXY_HOPS` не соответствует развёртыванию), `localLoginEnabled`,
`scimEnabled`, `fourEyes`, `laggingServers`, `unreadNotifications`, `pendingChanges`,
`pendingAccessRequests`.

### 6.5. Ротация CA

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| POST | `/api/v1/admin/cas/rotate` | В | `CaRotateRequest` `{ "kind": "user" \| "host" }` → `CaInfo[]`. `409`, пока прежняя ротация этого вида не завершена |
| POST | `/api/v1/admin/cas/{id}/retire` | В | → `CaInfo[]`. `409` с причиной, пока CA ещё нужен |
| POST | `/api/v1/admin/cas/{id}/emergency-retire` | В | `CaEmergencyRetireRequest` → `CaEmergencyRetired` или `202 PendingChange` («четыре глаза»). `400` — пустая причина или отпечаток другого CA; `409` — CA подписывает или уже выведен (1.0.0, D-46) |

`GET /api/v1/admin/cas` теперь возвращает все CA, включая прежние: у `CaInfo` появились `id`,
`state` (`signing` — подписывает; `trust-only` — прежний, ему ещё доверяют; `retired`),
`retiredAt`, `neededUntil` (когда истекает последний подписанный им сертификат), `blockers`
(почему его пока нельзя вывести; пусто — можно). `active` = `state == "signing"`.

Во время ротации `Trust.userCas`/`hostCas` и `AgentBundle.userCas` содержат оба ключа;
подписывает только новый; для CA хостов каждый подключённый сервер сразу получает сертификат
хоста от нового CA. Вывод (`retire`) отклоняется, пока жив хоть один сертификат прежнего CA
(включая сертификаты «разбить стекло») и, для CA хостов, пока не все подключённые серверы
применили новый сертификат хоста. KRL содержит раздел для каждого CA пользователей, включая
выведенные. Журнал: `ca.rotate.start`, `ca.retire`; уведомления `ca.rotation.started`,
`ca.rotation.retirable`, `ca.retired`.

С 1.0.0 (D-46): отозванные сертификаты вывод не держат — ни по серийному номеру, ни
отключённого устройства или отозванного участника (их ключ в KRL); `neededUntil` считается
без них. Для CA хостов вывод ждёт и подключённые шлюзы: начало ротации заставляет каждый шлюз
с сертификатом прежнего CA получить новый при следующем `GET /api/v1/gateway/config`,
`blockers` называет шлюзы, ещё не получившие его.

**Немедленный вывод** (`emergency-retire`) — при утечке ключа прежнего CA: выводит CA в
состоянии `trust-only` сразу, что бы его ни держало. Тело **`CaEmergencyRetireRequest`** —
`reason` (1–500 символов без управляющих, обязательна) и `fingerprint` (отпечаток выводимого
CA, как в `CaInfo.fingerprint`: вызывающий называет, что отключает). Ответ
**`CaEmergencyRetired`** — `cas` (все CA, как `GET /api/v1/admin/cas`), `overridden` (что ждал
бы обычный вывод, строки на английском), `manualServers` (имена серверов без агента: доверяют
прежнему CA или предъявляют его сертификат хоста, пока их не подготовят заново),
`resigned` (CA хостов: серверы и шлюзы, которым этот вызов назначил сертификат хоста от
подписывающего CA). Версия настроек агентов растёт, как при обычном выводе: агенты убирают CA
при следующем опросе. Журнал: `ca.retire.emergency` (в SIEM — severity 2, critical; в
`details` — `kind`, `caId`, `fingerprint`, `signingFingerprint`, `reason`, `overridden`,
`manualServers`, `resigned`, `by`); уведомление `ca.retired.emergency` (critical). При
«четырёх глазах» изменение `ca.emergency_retire` применяется от имени автора, только если он
всё ещё владелец (`409` иначе).

### 6.6. Уведомления

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/notifications` | Ау | `?unread=true&kind=&limit=` → `Notification[]`, новые первыми (`kind` — точное значение или префикс со `*`; `limit` 100, не больше 500) |
| POST | `/api/v1/admin/notifications/{id}/read` | А | → `Notification` |
| POST | `/api/v1/admin/notifications/read-all` | А | → 204 |

**`Notification`** — `id`, `at`, `kind`, `severity` (`info`, `warning`, `critical`), `title`
(строка на английском; клиент может показать свой текст по `kind`), `memberId`, `serverId`,
`details`, `read`, `readByLogin`, `readAt` (состояние «прочитано» общее для всех
администраторов), `delivery` (`none` — webhook не настроен; `pending`; `delivered`; `failed`).

| `kind` | Важность | Когда |
|---|---|---|
| `revocation.lag` | critical | Сервер не применил текущий список отзыва за `revocationLagSecs` после его изменения или агент молчит дольше `agentSilenceSecs`. Одно уведомление на сервер, пока отставание не устранено |
| `sshd.bypass` | warning | Вход на сервер в обход сертификатов команды (`sshd.accepted.bypass`) |
| `sshd.revoked_active` | critical | Агент сообщил, что сессия отозванного сертификата осталась открытой и завершить её не удалось |
| `agent.enforcement` | critical | Режим «только сертификаты» на сервере не действует (агент сообщил `not in effect: …`) |
| `agent.error` | warning | Агент сообщил ошибку. Повтор той же ошибки нового уведомления не создаёт (числа в тексте не учитываются) |
| `access.production_granted` | warning | Одобрен запрос доступа, достигающий PROD, либо сохранена постоянная политика, дающая PROD |
| `approval.pending` | info | Ждёт решения запрос доступа или изменение по правилу «четырёх глаз» |
| `login.lockout` | warning | Учётка заблокирована после пяти неудачных входов |
| `member.credentials.reset` | warning; critical при полном | Сброс учётных данных; «полный» — пароль и второй фактор |
| `member.login.after_reset` | critical | Первый вход после полного сброса |
| `ca.rotation.started`, `ca.rotation.retirable`, `ca.retired` | warning / info | Шаги ротации CA |
| `ca.retired.emergency` | critical | Прежний CA выведен немедленно (утечка ключа, §6.5) |
| `breakglass.issued`, `breakglass.revoked` | critical / warning | Выпуск и отзыв аварийного сертификата |
| `breakglass.used` | critical | Аварийный сертификат использован для входа |
| `settings.four_eyes` | warning | Правило «четырёх глаз» выключено, в том числе командой `disable-four-eyes` |

**Доставка.** Если задан `notifyWebhook`: `POST <url>` с `Authorization: Bearer <token>` и
телом `{ "space": "<slug>", "notification": Notification }`. Запись в очередь делается в
той же транзакции, что и само событие; при ошибке — повторы с растущими паузами около суток,
затем `failed`. **Почты нет:** сервер не содержит SMTP-клиента; для почты, чата и дежурных
систем используйте их входящие webhook.

### 6.7. «Разбить стекло»

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/break-glass` | Ау | → `BreakGlassCertificate[]` |
| POST | `/api/v1/admin/break-glass` | В | `BreakGlassInput` → `BreakGlassIssued` |
| POST | `/api/v1/admin/break-glass/{id}/revoke` | В | `CommentRequest` → `BreakGlassCertificate` |

Аварийный сертификат подписывается CA пользователей на **открытый ключ, который приносит
владелец** (закрытую часть сервер не видит никогда), несёт единственную метку `break-glass`
и `key id` вида `break-glass@<пространство>/<метка>/<серийный номер>`. Сертификат
показывается **один раз** и на сервере не хранится. Срок — `ttlDays` (1–90; по умолчанию
`breakGlassTtlDays`, 30). Метка `break-glass` зарезервирована: её не даёт ни одна политика и
её нельзя вписать в `osUsers` сервера. Сервер принимает её только для пользователей ОС из
`TeamServer.breakGlassUsers` — по умолчанию список пуст, то есть аварийный доступ на сервере
выключен. Отзыв попадает в KRL. Журнал: `breakglass.issued`, `breakglass.revoked`,
`breakglass.used` (со слов `sshd` через агента).

**`BreakGlassInput`** — `publicKey` (строка OpenSSH, ed25519), `label` (буквы, цифры, `-`,
`_`, `.`; до 32), `ttlDays` (необязательно).
**`BreakGlassCertificate`** — `id`, `serial`, `keyId`, `label`, `fingerprint`,
`issuedByMemberId`, `issuedByLogin`, `issuedAt`, `validBefore`, `revokedAt`, `revokedByLogin`,
`lastUsedAt`. **`BreakGlassIssued`** — `certificate` (строка сертификата OpenSSH), `info`.

### 6.8. SCIM 2.0

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/scim` | А | → `ScimStatus` |
| POST | `/api/v1/admin/scim/token` | В | → `ScimTokenIssued`: создаёт токен или заменяет действующий (показывается один раз, хранится только хеш) |
| DELETE | `/api/v1/admin/scim/token` | В | → 204: выключает SCIM |

**`ScimStatus`** — `enabled`, `baseUrl` (`<публичный адрес>/scim/v2`), `tokenCreatedAt`,
`tokenLastUsedAt`, `users`, `groups`. **`ScimTokenIssued`** — `token` (`jtscim_…`), `baseUrl`,
`createdAt`.

Маршруты поставщика (RFC 7643/7644), `Authorization: Bearer <токен SCIM>`, тела
`application/scim+json`, ошибки — объекты ошибок SCIM (`schemas`, `status`, `scimType`,
`detail`):

| Метод | Путь | Что |
|---|---|---|
| GET | `/scim/v2/ServiceProviderConfig`, `/scim/v2/Schemas[/{id}]`, `/scim/v2/ResourceTypes[/{id}]` | Описание возможностей: `patch` и `filter` поддерживаются; `bulk`, `sort`, `etag`, `changePassword` — нет |
| GET | `/scim/v2/Users` | `?filter=userName eq "…"` (также `externalId eq`), `startIndex`, `count` → ListResponse |
| POST | `/scim/v2/Users` | → `201` User; занятый `userName` — `409 uniqueness` |
| GET, PUT, PATCH | `/scim/v2/Users/{id}` | → User |
| DELETE | `/scim/v2/Users/{id}` | → `204`: участник **отключается** (не стирается) и скрывается от SCIM |
| GET, POST | `/scim/v2/Groups` | `?filter=displayName eq "…"`; `POST` → `201` Group |
| GET, PUT, PATCH, DELETE | `/scim/v2/Groups/{id}` | → Group / `204` |

Соответствие:

- User — это участник. `userName` — почта (или первая из `emails`); логин выводится из её
  локальной части; `displayName` / `name` — отображаемое имя; `externalId` хранится. Роль
  всегда `member`: **SCIM не меняет роли** и не может отключить последнего действующего
  владельца. Участник, созданный раньше вручную или через OIDC, находится по `userName` и
  берётся под управление при первой записи поставщика;
- `active: false` и `DELETE` выполняют **то же, что отключение администратором**: сессии
  завершаются, устройства и сертификаты попадают в KRL. `active: true` включает обратно;
  `POST` с тем же `userName` после `DELETE` возвращает участника;
- Group — группа IdP: её `displayName` — то, что политики называют в `subjects.idpGroups`.
  Для участников под управлением SCIM группы из токена OIDC больше не перезаписывают группы
  SCIM;
- учтены особенности поставщиков: Entra ID шлёт `"op": "Replace"` и `"value": "False"`,
  проверяет соединение фильтром по несуществующему пользователю и удаляет участников группы
  списком `value`; Okta шлёт `replace` без `path` с объектом и пути вида
  `members[value eq "…"]`;
- журнал: источник `server`, виды `scim.user.create/update/deactivate/activate/delete`,
  `scim.group.create/update/delete`, `scim.token.create/rotate/delete`.

### 6.9. Изменения поведения маршрутов Ф1

Все изменения типов — только новые необязательные поля.

| Где | Что изменилось |
|---|---|
| Вход (§3) | Вход в браузере ничего не подтверждает сам; нужен код из приложения; страница код не показывает. `LocalLoginResponse.status` получил `confirm_required`, тип — `approvalToken`; `LoginApproveRequest` — `userCode`, `approvalToken`; `LoginStartResponse.userCode` показывается только в клиенте |
| Сессия и устройство | Сессия Terminal/CLI **привязывается к первому устройству**, которое она регистрирует или использует (`POST /devices`, `/certificates`, `/events`, `/presence`); другой `deviceId` → `403 device_mismatch`. `Me.deviceId` — привязанное устройство. Отключение или отзыв устройства завершает привязанные к нему сессии; уменьшение `sessionTtlSecs` завершает сессии старше нового срока |
| Сброс учётных данных | `ResetCredentialsRequest`: пустой `initialPassword` — пароль не менять; новое поле `resetTotp` (по умолчанию `false`). Второй фактор **больше не сбрасывается вместе с паролем**: одним вызовом администратор не получает вход от имени участника. Сброс обоих факторов (сразу или по очереди в течение 24 часов) — «полный»: уведомление, запись `member.login.after_reset` при первом входе, а с «четырьмя глазами» — второй одобряющий |
| Подключение агента | `installCommand` по умолчанию без токена в командной строке (§5.5) |
| Каталог | `TeamServer` / `TeamServerInput`: `enforceCertificatesOnly`, `breakGlassUsers`. `AgentState`: `lastError`, `appliedConfigVersion`, `expectedConfigVersion`, `expectedKrlVersion`, `sshdOk`, `agentVersion`, `lagging`, `lagReason` (`krl` / `silent`), `enforcement`, `enforcementAt` |
| Политики | `Policy` / `PolicyInput`: `requiresApproval`, `approverMemberIds`, `maxRequestSecs` |
| CA | `CaInfo`: `id`, `state`, `retiredAt`, `neededUntil`, `blockers` |
| Агент | `AgentBundle.enforceCertificatesOnly` (последнее поле); метка `break-glass` в `osUsers` пакета для `breakGlassUsers`. Номера событий агента ограничены: номер, опережающий часы сервера (Unix-миллисекунды) больше чем на сутки — как первый или как скачок больше 1 000 000, — и откат больше чем на 100 000 не принимаются молча — запись `agent.sequence_jump` / `agent.sequence_reset` и уведомление `agent.error`. Новые виды событий: `terminated` → `sshd.terminated`; `revoked-active` → `sshd.revoked_active` и уведомление; `enforcement` → `agent.enforcement` (только при изменении состояния). Событие `accepted` с причиной `unverified log line (…)` записывается с `details.unverified = true` и **не приписывается** участнику и устройству (заявленные значения — в `claimedMemberId` / `claimedDeviceId`) |
| Публичный адрес | Сервер отказывается стартовать с `http://` в `JAFARI_TEAM_PUBLIC_URL`, если это не обратная петля. Обход — только `JAFARI_TEAM_DANGEROUSLY_ALLOW_PLAIN_HTTP_PUBLIC_URL=true` (закрытые стенды); он виден в `ServerDiagnostics.insecureHttpOverride` и в журнале запуска |
| Ошибки | Новые коды `device_mismatch`, `not_ready` (§1.3) |
| Журнал | Новые виды: `member.login.verified` (личность подтверждена для ожидающего входа), `member.login.denied` (отказ или неверный код), `member.login.lockout`, `member.login.after_reset`, `settings.security.update`, `access.request.*`, `change.*`, `ca.rotate.start`, `ca.retire`, `breakglass.*`, `scim.*`, `sshd.terminated`, `sshd.revoked_active`, `agent.enforcement`, `agent.sequence_jump`, `agent.sequence_reset`, `secret.rotate` (команда `rotate-secret`), `session.handoff` (§6.10) |

### 6.10. Пропуск в веб-админку («Управление командой», TD-029)

Контракт — `crates/jafari-team-proto/src/handoff.rs`.

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| POST | `/api/v1/auth/handoff` | Ау; **только** bearer-сессия Terminal/CLI (не cookie браузера и не сессия, открытая пропуском) | — → `HandoffTicket` |
| GET | `/auth/handoff?ticket=<пропуск>` | — (переход браузера) | `303` на `/` (админка) или на `/login`, если админка не отдаётся этим сервером; с cookie `jts_session`, если пропуск годен |

- Пропуск — 256 случайных бит с префиксом `jth_`, живёт **30 секунд**, хранится только
  хешем, привязан к выпустившей сессии и гасится **при первом предъявлении**, чем бы оно ни
  кончилось. Негодный (неизвестный, использованный, просроченный, сессия Terminal закончилась,
  роль уже не та, пропуск выключен) — тот же `303` без cookie: человек попадает на обычную
  страницу входа.
- Сессия, которую открывает пропуск, — **отдельная** сессия админки (обычный срок,
  `client = web-handoff`), привязанная к устройству сессии Terminal: отключение или отзыв
  устройства её завершает. Она не может подтверждать входы Terminal/CLI (`403`) и выпускать
  пропуски.
- Ответ на `GET` не кешируется (`Cache-Control: no-store`) и не отдаёт `Referer`
  (`Referrer-Policy: no-referrer`); журнал запросов сервера пишет только шаблон маршрута,
  пропуск не попадает ни в журнал сервера, ни в журнал аудита.
- Ограничения частоты: выпуск — 20 пропусков на участника за 10 минут, предъявление — 30
  попыток с адреса за 10 минут (`429`).
- Пропуск выключен (`SecuritySettings.adminHandoff = false`) → выпуск отвечает
  `403 handoff_disabled`; клиенты открывают обычный адрес админки.
- Журнал: `session.handoff` (выпущен), `member.login` с `details.method = "handoff"`,
  `fromSessionId`, `fromClient`, `deviceId` (вход), `member.login.failed` с
  `method = "handoff"` и `reason` (`unknown_or_used`, `expired`, `session_ended`, `role`,
  `handoff_disabled`).

**`HandoffTicket`** — `url` (открыть в системном браузере сразу; это секрет, пока пропуск
жив: не показывать, не писать в журналы, не передавать в веб-представление),
`expiresInSecs`.

## 7. Ф3: шлюз и запись сессий

Всё в этом разделе — дополнение контракта v1: `crates/jafari-team-proto/src/gateway.rs`, типы
TypeScript — `packages/shared-types/src/generated/team/` (экспорт через
`packages/shared-types/src/team.ts`), таблицы — миграция `0005_gateway.sql`. Сервер без
настроек шлюза ведёт себя как раньше: `access = direct`. Клиенты Ф1/Ф2 и агент без изменений
продолжают работать.

Обозначения ролей — как в §6. Г — запрос шлюза: `Authorization: Bearer <токен шлюза>`
(`jtg_…`, выдаётся при подключении шлюза, на сервере хранится только хеш).

### 7.1. Как устроена сессия через шлюз

```text
Terminal / ssh ──SSH, сертификат участника──▶ jafari-team-gateway ──SSH, сертификат сессии──▶ сервер
       имя пользователя «<пользователь ОС>%<сервер>» (или «<пользователь ОС>@<сервер>»)
```

1. Шлюз принимает **только** сертификаты пользователей CA пространства (тип, подпись CA,
   срок). Ключи без сертификата и пароли не принимаются. С TD-042 сертификат — только первый
   шаг: затем шлюз спрашивает одноразовый **билет подключения**, который участник взял у
   Team Server (§9.6).
2. На каждое подключение шлюз вызывает `POST /api/v1/gateway/sessions`. Сервер забирает и
   сверяет билет (§9.6), затем заново проверяет: сертификат выдан этим сервером (серийный номер и `key id` совпадают с выданным),
   участник активен, устройство его и активно, ключ совпадает, сертификат и устройство не
   отозваны, `source-address` сертификата пускает адрес клиента, сервер найден (по id, затем по
   имени) и доступен через шлюз, пользователь ОС доступен **и по меткам сертификата, и по
   действующей сейчас политике** (с учётом одобренных запросов доступа), адреса источника
   политики пускают клиента.
3. В ответ — **сертификат сессии** на ключ, который шлюз создал для этой одной сессии:
   - одна метка `gw-<16 hex SHA-256(id сервера)>-<пользователь ОС>` — её принимает только этот
     пользователь на этом сервере;
   - критическая опция `source-address` = адреса выхода шлюза (`egressAddresses`);
   - `key id` = `gw:<id сессии>:<логин>:<устройство>`;
   - срок — 5 минут (только чтобы войти); PTY — как в сертификате участника; без
     перенаправлений портов и агента.
4. Шлюз подключается к серверу с этим сертификатом и проверяет **сертификат хоста** CA хостов
   пространства на адрес из каталога (как Terminal, без доверия при первом подключении).
5. Длительность самой сессии ограничивает шлюз: `deadline` = наименьшее из конца сертификата
   участника, конца разрешения по запросу и `maxSessionSecs`. Меньше 60 секунд — отказ
   (`expiring`).

Метки `gw-…` выдаёт только этот путь: обычная выдача сертификатов (§4) их никогда не включает,
а в каталоге их задать нельзя (`400`). Поэтому на сервере с `access = gateway`, где в
`AuthorizedPrincipalsFile` только метки `gw-…`, сертификат участника не открывает вход в
обход шлюза.

### 7.2. Маршруты

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/gateways` | Ау | → `Gateway[]` |
| POST | `/api/v1/admin/gateways` | А | `GatewayInput` → `Gateway` (`gateway.create`) |
| GET | `/api/v1/admin/gateways/{id}` | Ау | → `Gateway` |
| PUT | `/api/v1/admin/gateways/{id}` | А | `GatewayInput` → `Gateway` (`gateway.update`; при смене адреса сертификат хоста шлюза перевыпускается) |
| DELETE | `/api/v1/admin/gateways/{id}` | А | → `204` (`gateway.delete`); токен шлюза перестаёт действовать, шлюз завершает свои сессии |
| POST | `/api/v1/admin/gateways/{id}/enroll` | А | → `EnrollmentToken` (§5.5): одноразовый токен подключения на 1 час, показывается один раз; `installCommand` подаёт его через стандартный ввод |
| GET | `/api/v1/admin/gateway-settings` | Ау | → `GatewaySettings` |
| PUT | `/api/v1/admin/gateway-settings` | **В** | `GatewaySettings` → `GatewaySettings` (`gateway.settings.update`) |
| GET | `/api/v1/admin/servers/{id}/gateway` | Ау | → `ServerGatewayInfo` |
| PUT | `/api/v1/admin/servers/{id}/gateway` | А | `ServerGatewaySettings` → `ServerGatewayInfo` (`server.gateway.update`); смена `access` увеличивает версию настроек — агент перепишет файлы меток |
| POST | `/api/v1/admin/servers/{id}/host-certificate` | А | `HostCertificateRequest` → `HostCertificateIssued` (`server.host_certificate.sign`): сертификат хоста на 30 дней для сервера **без агента**; с подключённым агентом — `409` (агент делает это сам) |
| GET | `/api/v1/admin/gateway-sessions` | Ау | `GatewaySessionQuery` в строке запроса → `Page<GatewaySession>` |
| GET | `/api/v1/admin/gateway-sessions/{id}` | Ау | → `GatewaySession` |
| POST | `/api/v1/admin/gateway-sessions/{id}/terminate` | А | `TerminateRequest` → `GatewaySession` (`gateway.session.terminate_requested`); шлюз завершает сессию на следующем опросе (≤ 5 с) |
| GET | `/api/v1/admin/recordings` | Ау | то же, только записанные сессии → `Page<GatewaySession>` |
| GET | `/api/v1/admin/recordings/{id}` | Ау | → `GatewaySession` |
| GET | `/api/v1/admin/recordings/{id}/cast` | Ау | → поток `application/x-asciicast` (asciicast v2) с `Content-Disposition: attachment`. **Сначала** записывается `recording.download`, потом отдаются данные; цепочка проверяется на ходу, при несовпадении поток обрывается. Удалённая по сроку хранения запись — `404` |
| GET | `/api/v1/gateway/routes` | У | → `GatewayRoute[]`: серверы, куда участнику можно через шлюз, и имена пользователя для `ssh` |
| POST | `/api/v1/gateway/enroll` | токен подключения | `GatewayEnrollRequest` → `GatewayEnrollResponse` (`gateway.enroll` / `gateway.enroll.failed`). Токен одноразовый, сгорает при любом исходе; сервер подписывает сертификат хоста шлюза на адрес шлюза |
| GET | `/api/v1/gateway/config` | Г | → `GatewayConfig`; сертификат хоста шлюза продлевается, когда до конца меньше 10 дней |
| POST | `/api/v1/gateway/sessions` | Г | `GatewaySessionRequest` → `GatewaySessionGrant` (`gateway.session.started`) или `403 no_access` (`gateway.session.refused` с причиной) |
| PUT | `/api/v1/gateway/sessions/{id}/chunks/{seq}` | Г | тело — байты куска (1 байт … 512 КиБ), заголовок `x-jafari-recording-chain` → `RecordingChunkAck` |
| POST | `/api/v1/gateway/sessions/{id}/events` | Г | `GatewaySessionEvent` → `204` (`gateway.session.denied_request`, первые 50 на сессию; дальше только счётчик) |
| POST | `/api/v1/gateway/sessions/{id}/end` | Г | `GatewaySessionEnd` → `GatewaySession` (`gateway.session.ended` или `.terminated`); повтор безвреден |
| POST | `/api/v1/gateway/heartbeat` | Г | `GatewayHeartbeat` → `GatewayHeartbeatReply` |

Шлюз видит только свои сессии: чужой `id` — `404`.

Причины отказа в `gateway.session.refused` (`details.reason`): `not an OpenSSH certificate`,
`not a user certificate`, `not signed by a user CA of this space, or not valid now`,
`unsupported critical option`, `unknown_certificate`, `member_disabled`, `unknown_device`,
`key_mismatch`, `device_disabled`, `revoked`, `source_address`, `unknown_server`,
`direct_only`, `no_policy`, `no_access`, `expiring`, а с TD-042 — `ticket_missing`,
`ticket_unknown`, `ticket_expired`, `ticket_mismatch` (§9.6).

### 7.3. Запись

Формат — [asciicast v2](https://docs.asciinema.org/manual/asciicast/v2/): первая строка —
заголовок (`version`, `width`, `height`, `timestamp`, `title`, `env.TERM`), дальше события
`[секунды, код, данные]`:

| Код | Что |
|---|---|
| `o` | всё, что сервер отправил (stdout и stderr всех каналов сессии) |
| `i` | нажатия клавиш — **только** при `recordInput = true` |
| `r` | новый размер терминала, `"<cols>x<rows>"` |
| `m` | отметка: `exec: <команда>`, `sftp started`, `sftp ended: <N> bytes from the target` |

Содержимое SFTP не записывается, только отметки и объём. Байты, не являющиеся UTF-8,
заменяются на U+FFFD (многобайтный символ, разрезанный между пакетами, собирается).

Цепочка кусков:

```text
chain(0) = hex(SHA-256("jafari-recording-v1\n" ‖ id сессии))
chain(n) = hex(SHA-256(chain(n-1) ‖ "\n" ‖ байты куска n))
```

Шлюз шлёт ожидаемое `chain(n)` в заголовке, сервер сверяет (`409` при расхождении), хранит
кусок с этим значением. Повтор того же куска с теми же байтами — `200`; другие байты под тем
же номером, пропуск номера или кусок после конца — `409`; сверх `maxRecordingBytes` — `413`
(шлюз завершает сессию с причиной `recording_limit`). При завершении сервер сам пересчитывает
цепочку и SHA-256 всей записи и пишет в запись журнала `gateway.session.ended` / `.terminated`:
`recordingChunks`, `recordingBytes`, `recordingChain`, `recordingSha256`, `gatewayAgrees`
(совпал ли счёт шлюза) или `recordingBroken` (номер первого не совпавшего куска). Скачанный
файл проверяется командой `sha256sum` по журналу.

Хранение: куски — `bytea` в PostgreSQL (`gateway_recording_chunks`). Записи старше
`retentionDays` (считая от конца сессии) удаляет фоновая задача раз в 10 минут; метаданные
сессии остаются (`recordingPurged = true`), в журнале — `recording.purged`.

### 7.4. Отзыв и живые сессии

Шлюз раз в `pollIntervalSecs` (5 с) отправляет `GatewayHeartbeat` со списком своих живых
сессий. В ответе `terminate` — сессии, которые надо завершить, с причиной:

| Причина | Когда |
|---|---|
| `admin` | администратор вызвал `…/terminate` |
| `deadline` | прошёл `deadline` |
| `member_disabled` | участник отключён |
| `device_disabled` | устройство отключено |
| `revoked` | сертификат участника или ключ устройства в списке отзыва |
| `access_removed` | политика или разрешение больше не дают этого пользователя на этом сервере, либо сервер переведён в `direct` или удалён |
| `unknown_session` | сервер не знает такой сессии этого шлюза |

Живая по базе сессия, которую шлюз не называет дольше 60 секунд, закрывается сервером с
причиной `lost`.

Причины в `GatewaySessionEnd.reason`, которые ставит шлюз: `closed` (клиент вышел),
`target_closed`, `deadline`, `idle`, `stalled` (клиент или сервер не принимают данные минуту),
`recording_unavailable` (Team Server недоступен дольше `unreachableGraceSecs`),
`recording_limit`, `recording_rejected`, `server_unreachable`, `gateway_removed`, `shutdown`,
`target_unavailable`, `bad_session_certificate`, а также причины из таблицы выше.

### 7.5. Типы

**`ServerAccess`** — `direct` (по умолчанию), `gateway`, `both`.
**`ServerGatewaySettings`** — `access`, `recordSessions` (`false`), `allowSftp` (`false`); все
поля необязательны.
**`ServerGatewayInfo`** — `serverId`, `settings`, `principals` (`OsUser[]`: что будет в файлах
меток сервера), `usernames` (что набирать в `ssh`, например `deploy%web-01`), `agent`
(подключён ли агент).
**`HostCertificateRequest`** — `hostPublicKey` (строка OpenSSH ed25519).
**`HostCertificateIssued`** — `certificate`, `serial`, `validBefore`.
**`GatewaySettings`** — `recordInput` (`false`), `retentionDays` (90; 1–3650),
`maxRecordingBytes` (256 МиБ; 1 МиБ – 4 ГиБ), `maxSessionSecs` (12 ч; 300–86 400),
`idleTimeoutSecs` (3600; 0 = без ограничения или 60–86 400), `unreachableGraceSecs` (60;
10–600).
**`Gateway`** — `id`, `name`, `address` (`host[:port]`, порт по умолчанию 22), `egressAddresses`,
`enrolled`, `hostCertificate`, `createdAt`, `lastSeenAt`, `version`, `liveSessions`.
**`GatewayInput`** — `name` (1–64), `address`, `egressAddresses` (1–32 адреса или CIDR).
**`GatewayEnrollRequest`** — `token`, `hostname`, `hostPublicKey`, `version`.
**`GatewayEnrollResponse`** — `gatewayId`, `gatewayToken`.
**`GatewayConfig`** — `gatewayId`, `name`, `address`, `hostCertificate`, `userCas`, `hostCas`,
`settings`, `pollIntervalSecs`, `maxChunkBytes`.
**`GatewaySessionRequest`** — `certificate` (сертификат участника, как предъявлен), `osUser`,
`target` (имя или id сервера), `clientAddress`, `sessionPublicKey`, `ticket` (билет
подключения, §9.6).
**`GatewayTarget`** — `serverId`, `name`, `host`, `port`, `environment`.
**`GatewaySessionGrant`** — `sessionId`, `certificate`, `serial`, `principal`, `target`,
`deadline`, `record`, `recordInput`, `allowSftp`, `permitPty`, `idleTimeoutSecs`,
`memberLogin`, `deviceName`.
**`RecordingChunkAck`** — `seq`, `chain`, `bytes` (всего сохранено).
**`GatewaySessionEvent`** — `kind` (`direct-tcpip`, `direct-streamlocal`, `forwarded-tcpip`,
`tcpip-forward`, `streamlocal-forward`, `x11`, `agent`, `subsystem`, `env`, `pty`,
`channel-limit`), `detail` (до 200 символов).
**`GatewaySessionEnd`** — `reason`, `terminated`, `chunks`, `bytes`, `chain`, `sha256`.
**`GatewayHeartbeat`** — `sessions`, `version`, `refusals` (§9.5). **`GatewayHeartbeatReply`** — `terminate`
(`GatewayTermination[]`: `sessionId`, `reason`), `pollIntervalSecs`.
**`GatewaySessionStatus`** — `live`, `ended`, `terminated`.
**`GatewaySession`** — `id`, `gatewayId`, `gatewayName`, `memberId`, `memberLogin`, `deviceId`,
`deviceName`, `serverId`, `serverName`, `environment`, `osUser`, `clientAddress`,
`userCertSerial`, `sessionCertSerial`, `startedAt`, `deadline`, `endedAt`, `status`,
`endReason`, `recorded`, `recordInput`, `recordingBytes`, `recordingChunks`,
`recordingSha256`, `recordingPurged`, `terminateRequested`.
**`GatewaySessionQuery`** — `memberId`, `serverId`, `gatewayId`, `status`, `recorded`, `from`,
`to` (секунды Unix, по `startedAt`), `cursor` (из поля `next` ответа `Page`), `limit` (50; до
200). Порядок — сначала новые. С `?page=` — `Paged<GatewaySession>` (§1.4; сортировка только
`started`, счётчик `live`).
**`TerminateRequest`** — `reason` (до 500 символов).
**`GatewayRoute`** — `serverId`, `serverName`, `environment`, `access`, `recorded`, `osUsers`,
`usernames`, `gateways` (`GatewayEndpoint[]`: `id`, `name`, `address`; только подключённые шлюзы),
`allowSftp` (§9.1).

### 7.6. Журнал Ф3

`gateway.create`, `gateway.update`, `gateway.delete`, `gateway.enroll`,
`gateway.enroll.failed`, `gateway.host_certificate.issue`, `gateway.settings.update`,
`server.gateway.update`, `server.host_certificate.sign`, `gateway.session.started`,
`gateway.session.refused`, `gateway.session.denied_request`,
`gateway.session.terminate_requested`, `gateway.session.ended`,
`gateway.session.terminated`, `recording.download`, `recording.purged`,
`gateway.ticket.issued` (§9.6). Записи о сессиях
несут участника, устройство, сервер и окружение в своих полях, а в `details` — `sessionId`,
`gatewayId`, `osUser` и подробности.

Выдача сертификата сессии пишет и строку в таблицу сертификатов (как обычная выдача), поэтому
серийный номер сертификата сессии можно отозвать обычным образом (§2.3).

## 8. Ф3: ключи CA в HSM, собственный TLS, ключи безопасности

### 8.1. Ключи CA в HSM

Маршрутов не добавилось. `CaInfo.signer` — `file` (ключ запечатан секретом сервера в базе, не файл) или `pkcs11`
(ключ в HSM). Записи `ca.create` и `ca.rotate.start` получили в `details` поле `hsmKey`
(`token`, `label`, `id` — `CKA_ID` в hex, `alg`) или `null` для запечатанного ключа.

**Предел выдачи.** Выпуск сертификата пользователя (`POST /api/v1/certificates`), аварийного
сертификата и сертификата хоста агенту отвечает `429 rate_limited` с `Retry-After`, если CA
уже выдал в текущей минуте `JAFARI_TEAM_CA_ISSUE_LIMIT_PER_MINUTE` сертификатов. Перевыпуск
сертификатов хостов при ротации CA в предел не входит. При первом отказе в минуте — запись
`ca.issuance.limited` (`details`: `caId`, `kind`, `limitPerMinute`) и критическое
уведомление с тем же видом.

### 8.2. Собственный TLS

Маршрутов не добавилось. С `JAFARI_TEAM_TLS_CERT`/`_KEY` сервер принимает только HTTPS
(TLS 1.2/1.3, ALPN `http/1.1`) и всегда отправляет `Strict-Transport-Security`.

### 8.3. Ключи безопасности (WebAuthn)

Контракт — `crates/jafari-team-proto/src/webauthn.rs`. Байты (вызов, id ключа, данные
клиента, данные аутентификатора, подпись, объект аттестации) передаются в **base64url без
дополнения**.

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| POST | `/api/v1/auth/local/webauthn` | — | `WebauthnLoginRequest` → `LocalLoginResponse` (как после верного кода TOTP: `ok` с cookie или `confirm_required`; неверно — `401`, блокировка — `429`) |
| GET | `/api/v1/me/webauthn` | У | → `WebauthnKey[]` (свои ключи) |
| POST | `/api/v1/me/webauthn/register/start` | У; только cookie браузера, не сессия пропуска, только локальная учётка с подключённым TOTP | `WebauthnRegisterStart` `{ "totp": "123456" }` → `WebauthnRegistrationChallenge` |
| POST | `/api/v1/me/webauthn/register/finish` | Как выше | `WebauthnRegisterFinish` → `WebauthnKey` |
| DELETE | `/api/v1/me/webauthn/{id}` | У | → 204 |

**Вход.** `POST /api/v1/auth/local` без `totp` для учётки с ключами отвечает
`totp_required` и полем `webauthn` (`WebauthnLoginChallenge`: `publicKey` — параметры для
`navigator.credentials.get()`: `challenge`, `rpId`, `timeout`, `userVerification`,
`allowCredentials`). Браузер подписывает вызов ключом и отправляет ответ на
`/api/v1/auth/local/webauthn` с тем же `email` и, если вход подтверждает ожидающий вход
Terminal/CLI, тем же `login`. Код TOTP продолжает работать вместо ключа.

**Проверки сервера** (любая неудача — `401` и запись `member.login.failed` с
`reason = "webauthn"`, счётчик неудач учётки растёт как при неверном коде):

- вызов: 32 случайных байта, хранится хешем, **одноразовый** (снимается при первом
  предъявлении, верном или нет), живёт 5 минут, привязан к цели (`login` или `register`) и
  к ожидающему входу, для которого выдан; открытых вызовов на участника — не больше 5;
- данные клиента: `type` (`webauthn.get` / `webauthn.create`), `challenge`, `origin` — ровно
  источник `JAFARI_TEAM_PUBLIC_URL`; `crossOrigin: true` отклоняется;
- данные аутентификатора: хеш `rpId` = SHA-256 имени из `JAFARI_TEAM_PUBLIC_URL`, флаг
  присутствия (UP) обязателен, флаг проверки владельца (UV) — при
  `JAFARI_TEAM_WEBAUTHN_REQUIRE_UV=true`;
- подпись: ES256 (COSE −7, P-256) или EdDSA (COSE −8, Ed25519, строгая проверка);
- счётчик подписей: если ключ сообщает счётчик и он не больше сохранённого — отказ с
  `reason = "webauthn_counter"`, запись `member.webauthn.counter_regression` и уведомление
  того же вида (возможна копия ключа).

**Добавление.** `register/start` проверяет текущий код TOTP (неверный — `400`, растит счётчик
неудач), отказывает при 10 ключах (`409`) и отдаёт параметры для
`navigator.credentials.create()` (`rp`, `user`, `pubKeyCredParams` −8 и −7, `attestation:
"none"`, `authenticatorSelection` с `residentKey: "discouraged"`, `excludeCredentials`).
`register/finish` проверяет те же поля данных клиента и аутентификатора, требует данные
ключа (AT) и принимает форматы аттестации `none` и `packed`; **сама аттестация не
проверяется**. Тот же ключ дважды — `409`. Имя ключа — 1–64 символа.

**Сброс.** `POST /api/v1/admin/members/{id}/reset-credentials` с `resetTotp: true` удаляет все
ключи участника и его открытые вызовы (запись `member.webauthn.reset` с `keysRemoved`;
`member.credentials.reset` получил `details.webauthnKeysRemoved`). Новый начальный пароль
ключи не трогает.

**Журнал.** `member.webauthn.register` (`keyId`, `name`, `algorithm`, `userVerified`,
`attestation`, `sessionId`), `member.webauthn.remove` (`keyId`, `name`, `sessionId`),
`member.webauthn.counter_regression`, `member.webauthn.reset`. У `member.login` и
`member.login.verified` в `details` появилось `factor` — `totp` или `webauthn`.

**`WebauthnKey`** — `id`, `name`, `algorithm` (`ES256` или `EdDSA`), `userVerified`,
`createdAt`, `lastUsedAt` (или `null`).
**`WebauthnLoginRequest`** — `email`, `credential` (`id`, `response`: `clientDataJSON`,
`authenticatorData`, `signature`, `userHandle` — необязательно, не используется), `login`
(необязательно).
**`WebauthnRegisterFinish`** — `name`, `credential` (`id`, `response`: `clientDataJSON`,
`attestationObject`).

## 9. Ф3: Terminal через шлюз, подготовка сервера, дополнения контракта Ф2

Всё здесь **добавочно**: новые поля имеют значение по умолчанию, новые маршруты на старом
сервере отвечают `404`, и клиенты считают это «не поддерживается». Типы — в
`crates/jafari-team-proto/src/phase3_client.rs` (и добавленные поля в `lib.rs`, `phase2.rs`,
`gateway.rs`).

### 9.1. Каталог участника и маршруты через шлюз

- `AccessibleServer` (`GET /api/v1/servers`) получил `access` (`direct` | `gateway` | `both`;
  нет поля — `direct`) и `recorded` (сессии через шлюз записываются).
- `GatewayRoute` (`GET /api/v1/gateway/routes`) получил `allowSftp`.
- Terminal сводит оба ответа в свой кэш; из двух значений `access` побеждает более строгое
  (`gateway` > `both` > `direct`). К серверу `gateway` клиент напрямую не подключается никогда
  (CLIENT_IPC.md, «Серверы за шлюзом»).

### 9.2. Одобряющие

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/access/capabilities` | У | → `AccessCapabilities` `{ approver }`: владелец, администратор или участник, названный в `approverMemberIds` включённой политики с одобрением |
| GET | `/api/v1/access/requests?scope=granted` | У | → `AccessRequest[]`: одобренные, ещё действующие разрешения **других**, по политикам, где вызывающий — одобряющий |
| POST | `/api/v1/access/requests/{id}/end` | У (одобряющий) | `CommentRequest` → `AccessRequest` (`revoked`) |

Завершить разрешение досрочно может тот же круг, что решает запросы этой политики (TD-020,
TD-040): владелец, администратор, участник из `approverMemberIds` политики **сейчас** — и
никогда сам получатель разрешения (`403`). Посторонний получает `404` (существование запроса
не раскрывается). Уже не действует → `409`. Журнал: `access.request.revoked` с
`details.via = "approver"` (у администраторского `…/revoke` — `"admin"`). Уже выданные
сертификаты доживают до своего срока (не дольше исходного конца разрешения); новые метку не
получают.

### 9.3. Дополнения Ф2

| Что | Где |
|---|---|
| `BreakGlassInput.justification` — обязательна при выдаче (1–500 символов, пустая → `400`), хранится, пишется в журнал (`details.justification`), видна в списке (`BreakGlassCertificate.justification`; у выданных раньше — пустая) | §6.7 |
| `Notification.auditSeq` — `seq` записи журнала о событии, о котором уведомление (`null` для состояний, которые сервер заметил сам) | §6.6 |
| `PendingChange.before` — снимок цели на момент предложения (как ответ её `GET`, без секретов; `null` для создания и для изменений, предложенных старым сервером) | §6.3 |
| `AccessRequest.groupName` — имя группы на момент запроса (`null` для окружения) | §6.2 |
| `GET /api/v1/admin/counts` (Ау) → `AdminCounts` `{ pendingChanges, changesAwaitingMe, unreadNotifications, approvalInbox }` — счётчики для значков админки одним запросом, только чтение | — |

### 9.4. Подготовка сервера без агента

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/servers/{id}/prepare` | А | → `ServerPreparation` |
| POST | `/api/v1/admin/servers/{id}/host-certificate` | А | `HostCertificateRequest` → `HostCertificateIssued` (§7.2) |

`ServerPreparation = { serverId, serverName, host, port, access, userCas: string[],
principals: OsUser[], krl (base64), krlVersion }` — ровно то, что записал бы агент для
текущего режима доступа сервера: ключи CA пользователей, файлы меток по пользователям ОС,
список отзыва. Только открытые данные. Сервер с агентом → `409`. Оба маршрута принимают и
браузерную сессию (cookie + CSRF для `POST`), и сессию Terminal (`Authorization: Bearer`,
без cookie CSRF не нужен); роль проверяется одинаково. Terminal использует их в «Подготовить
сервер» (CLIENT_IPC.md); применение, откат и пробный вход — на стороне Terminal.

### 9.5. Отказы шлюза до обращения к серверу

`GatewayHeartbeat.refusals: GatewayRefusal[]` — входы, которые шлюз отклонил сам (пароль,
простой ключ, не пользовательский сертификат, чужой CA, слишком много попыток): `{ at,
clientAddress, username, reason, fingerprint?, keyId?, count }`, не больше 50 записей в одном
сообщении (остальное шлюз складывает в счётчики). Сервер пишет по записи журнала
`gateway.login.refused` на элемент, но не больше 200 на шлюз за 10 минут; сверх того — одна
запись `gateway.login.refused.suppressed` со счётчиком, когда окно закрывается. Ни клиент,
который долбит шлюз, ни сам шлюз журнал не переполнят.

### 9.6. Билет подключения через шлюз (TD-042, ADR-0042)

Шлюз не может доказать Team Server, что владелец сертификата подключается **сейчас**: russh не
отдаёт обработчику подпись клиента и идентификатор сессии. Поэтому доказывает сам участник —
напрямую Team Server, своей сессией устройства, а шлюз только передаёт ответ.

| Метод | Путь | Кто | Тело → ответ |
|---|---|---|---|
| POST | `/api/v1/me/gateway-tickets` | У (сессия приложения с устройством) | `GatewayTicketRequest` → `GatewayTicket` (`gateway.ticket.issued`) |

1. Перед подключением через шлюз клиент просит билет: `{ serverId, osUser, gatewayId? }`
   (`serverId` — id или имя сервера; `gatewayId` — `GatewayEndpoint.id` из маршрута, можно не
   указывать, если подключённый шлюз один). Ответ: `{ ticket, ticketId, gatewayId, gatewayName,
   gatewayAddress, username, expiresAt, expiresInSecs }`. Билет `jgt_…` — 256 случайных бит,
   живёт **60 секунд**, годится **один раз**, на сервере хранится только хеш. Привязан к
   участнику, устройству сессии, серверу, пользователю ОС и шлюзу.
   - Выдаётся только bearer-сессии приложения, привязанной к устройству (Terminal, CLI или
     клиент API, зарегистрировавший своё устройство). Браузерная сессия, сессия без устройства →
     `403`; отключённое устройство → `403 device_disabled`.
   - Сервер и пользователь ОС должны быть в маршрутах участника сейчас (как в
     `GET /api/v1/gateway/routes`), иначе `404`. Неизвестный шлюз или несколько шлюзов без
     `gatewayId` → `400`.
   - Не больше 120 билетов на участника за 10 минут (`429`); у одной сессии одновременно не
     больше 10 неиспользованных, лишние старые удаляются.
2. Шлюз принимает сертификат участника только как первый шаг входа (SSH «частичный успех»,
   RFC 4252 §5.1) и спрашивает билет через `keyboard-interactive`: имя запроса
   `jafari-gateway-ticket`, одна строка без эха. Terminal отвечает сам. Обычный `ssh` показывает
   строку — в неё вставляют билет.
3. Шлюз передаёт ответ в `GatewaySessionRequest.ticket` (`POST /api/v1/gateway/sessions`).
   Team Server **сначала** забирает билет (удаляет запись, держа блокировку строки, — из двух
   одновременных запросов с одним билетом, в том числе на разных репликах, его получит один;
   билет сгорает при любом исходе запроса) и сверяет его с участником и устройством
   сертификата, сервером, пользователем ОС и шлюзом. Только потом идут остальные проверки
   (§7.1). Отказы — `403 no_access` и запись `gateway.session.refused` с причиной:

| `details.reason` | Когда |
|---|---|
| `ticket_missing` | билета нет (или пустая строка) |
| `ticket_unknown` | такого билета нет: выдуман, уже использован или удалён |
| `ticket_expired` | прошло 60 секунд |
| `ticket_mismatch` | выдан не на это подключение; `details.ticketMismatch` — `member`, `device`, `gateway`, `server` или `osUser` |

В записях `gateway.ticket.issued`, `gateway.session.started` и отказов есть `ticketId` —
несекретный номер билета, чтобы связать выдачу с сессией. Сам билет не попадает ни в
журнал, ни в лог сервера, ни в один ответ, кроме ответа на выдачу.

`GatewayEndpoint` (в `GatewayRoute.gateways`) получил `id`. Запрос сессии без поля `ticket`
(шлюз до TD-042) отклоняется с `ticket_missing`: обновляйте шлюз вместе с Team Server.
Настройки «пускать без билета» нет.

