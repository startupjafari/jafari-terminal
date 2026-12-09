# API Jafari Team Server (v1)

Справочник сверен с кодом Ф1: контракт — крейт `crates/jafari-team-proto` (`src/lib.rs` и
дополнения сервера `src/server_ext.rs`, `API_VERSION = 1`), HTTP-методы и права — маршрутизатор
Team Server (`crates/jafari-team-server/src/http/mod.rs`) и его обработчики. Методы записаны
в комментариях к константам маршрутов в `jafari-team-proto` — это первоисточник; при
расхождении прав крейт и сервер, а не этот файл.

## 1. Общие правила

| Что | Как |
|---|---|
| Формат | JSON, поля в `camelCase`, перечисления — строчными буквами (`"production"`, `"admin"`) |
| Время | Unix-секунды (число) |
| Идентификаторы | Непрозрачные строки |
| Версия | Префикс `/api/v1`; `GET /api/v1/meta` возвращает `apiVersion` |
| Транспорт | Сам сервер говорит обычным HTTP и стоит за обратным прокси с TLS. Клиенты принимают только `https://` (угроза T8); `http://` — только для адреса обратной петли (разработка и тесты) |
| Тело запроса | `Content-Type: application/json`, не больше 1 МиБ |
| Списки | Все списки, кроме журнала, — простой массив JSON без страниц. Журнал — `Page<T>`: `{ "items": [...], "next": "..." \| null }`; следующая страница — `?cursor=<next>` |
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
| `internal` | 500 | Ошибка сервера; подробности только в журнале сервера |

## 2. Маршруты

Столбец «Доступ»: **—** без входа, **У** любой вошедший участник, **А** администратор или
владелец, **В** только владелец, **А+Ау** администратор, владелец или аудитор, **Аг** агент.
Указан основной метод. Сервер дополнительно принимает: `PUT` и `PATCH` взаимозаменяемо на
всех маршрутах изменения (`…/members/{id}`, `…/groups/{id}`, `…/servers/{id}`,
`…/policies/{id}`, `…/settings`) — тело в обоих случаях полное, кроме `MemberPatch`; `GET`
для `certificates/nonce`; `PUT` для `presence`; `POST` для `audit/verify`.

### 2.1. Сведения о сервере и вход

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/meta` | — | → `Meta` |
| POST | `/api/v1/auth/login/start` | — | `LoginStartRequest` → `LoginStartResponse` |
| POST | `/api/v1/auth/login/poll` | — (секрет — `pollToken`) | `LoginPollRequest` → `LoginPollResponse` |
| GET | `/login[?login=<loginId>]` | — | Страница входа и подтверждения, которую отдаёт сам сервер (§3.2) |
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
4. Браузер попадает на страницу `/login?login=<loginId>` (§3.2). Она показывает **тот же**
   `userCode`, взятый сервером из базы, — человек видит, что подтверждает именно свой вход.
5. Человек подтверждает одним из трёх способов:
   - **OIDC:** ссылка `/auth/oidc/start?login=<loginId>` → IdP клиента (Authorization Code +
     PKCE, TD-006) → `/auth/oidc/callback`;
   - **локальная учётка:** `POST /api/v1/auth/local` с `email`, `password`, `totp` и `login` —
     вход и подтверждение одним шагом (§3.1); сессия браузера при этом не создаётся;
   - **уже открытая сессия браузера:** кнопки «Approve» / «Deny» →
     `POST /api/v1/auth/login/approve` с `{ login, approve }` и заголовком CSRF.
6. Terminal раз в `pollIntervalSecs` вызывает `POST /api/v1/auth/login/poll` с `pollToken`.
   Ответ `status`: `pending` → ждать; `approved` → в ответе **один раз** приходит `session`;
   `denied` или `expired` → вход не состоялся. Сессия создаётся в момент этого опроса, и
   только если участник всё ещё действует.
7. Terminal кладёт `session.token` в системное хранилище ОС. `session.id` не секретен: он
   называет сессию в доказательстве устройства и в журнале.
8. `GET /api/v1/me` → участник, роль, срок сессии, разрешены ли личные серверы.

**Срок сессии.** Маршрута продления нет: после `session.expiresAt` вход повторяется через
браузер. Срок задаёт `SpaceSettings.sessionTtlSecs`: по умолчанию **12 часов** (43 200 с —
рабочий день), допустимо от 15 минут до 30 дней, меняет только владелец; новое значение
действует для сессий, созданных после изменения. Когда сессия заканчивается (любой ответ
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
| `approved` | В запросе был `login`: ожидающий вход Terminal/CLI подтверждён, сессия браузера не создана |

Неверные почта, пароль или код — `401 unauthorized` (одинаково для несуществующей учётки).
Подбор ограничен: пятая подряд ошибка по одной учётке блокирует её на 30 с, дальше срок
удваивается до 15 минут; с одного адреса — не больше 50 неудачных входов и 120 начатых входов
за 10 минут; ответ — `429 rate_limited` с `Retry-After`. Код TOTP нельзя использовать дважды.
`POST /api/v1/auth/local/password` завершает все сессии участника.

### 3.2. Страницы входа

Страница входа и подтверждения **одна** — `/login`, её отдаёт сам Team Server (без
встроенных скриптов, строгая CSP). Только на неё ведёт `verificationUrl`.

- `/login?login=<loginId>`: показывает клиент, его версию и `userCode` из базы. Без сессии
  браузера — форма локального входа («Sign in and approve», со сменой начального пароля и
  подключением TOTP) и ссылка единого входа; с сессией — «Approve» и «Deny». Истёкший или уже
  отвеченный запрос — страница «This sign-in request has expired» (410).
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

**`LocalLoginResponse`** — `status` (`ok`, `approved`, `totp_required`,
`totp_enroll_required`, `password_change_required`; §3.1), `totpEnrollment`
(`TotpEnrollment` или `null`), `csrfToken` (строка при `ok`, иначе `null`).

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

**`CaInfo`** — `kind` (`user` или `host`), `publicKey`, `fingerprint`, `signer` (в Ф1 всегда
`file`: ключ запечатан секретом сервера и лежит в PostgreSQL; `pkcs11` зарезервировано),
`createdAt`, `active`. Закрытый ключ через API не отдаётся никогда.

**`EnrollmentToken`** — `token` (одноразовый секрет `jte_…`, срок 1 час), `expiresAt`,
`installCommand` — готовая команда для целевого сервера. По умолчанию
`sudo jafari-team-agent enroll --server <публичный адрес> --token <token> && sudo systemctl enable --now jafari-team-agent`
(подключает сервер и запускает службу агента); шаблон меняется
настройкой сервера `JAFARI_TEAM_AGENT_INSTALL_COMMAND` (подстановки `{server}` и `{token}`).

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
