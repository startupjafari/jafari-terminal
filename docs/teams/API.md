# API Jafari Team Server (v1)

Справочник составлен чтением контракта — крейта `crates/jafari-team-proto` (`src/lib.rs`,
`API_VERSION = 1`). Контракт — единственный источник истины: его реализует Team Server и
вызывают Terminal, веб-админка и агент. При расхождении прав контракт, а не этот файл.

> **Чего в контракте нет.** Крейт задаёт пути и типы, но **не задаёт HTTP-методы** и не
> описывает несколько ответов. Методы ниже выведены из названий и типов; спорные помечены
> «(уточнить)». Все такие места собраны в [OPEN_DETAILS.md](OPEN_DETAILS.md) (D-09, D-10).

## 1. Общие правила

| Что | Как |
|---|---|
| Формат | JSON, поля в `camelCase`, перечисления — строчными буквами (`"production"`, `"admin"`) |
| Время | Unix-секунды (число) |
| Идентификаторы | Непрозрачные строки |
| Версия | Префикс `/api/v1`; `GET /api/v1/meta` возвращает `apiVersion` |
| Транспорт | Только HTTPS (угроза T8) |
| Списки | `Page<T>`: `{ "items": [...], "next": "..." \| null }`; следующая страница — `?cursor=<next>` |
| TypeScript | Типы генерируются из контракта в `packages/shared-types/src/generated/team/` (`cargo test -p jafari-team-proto`, ADR-0007) |

### 1.1. Кто как представляется

| Кто | Заголовок | Откуда токен |
|---|---|---|
| Сотрудник (Terminal, CLI) | `Authorization: Bearer <токен сессии>` | Поток входа, §3 |
| Веб-админка | Та же сессия в cookie `HttpOnly` | Вход в браузере |
| Агент на сервере | `Authorization: Bearer <токен агента>` | `POST /api/v1/agent/enroll` |
| Никто | — | `meta`, начало и опрос входа, страница входа |

Токен агента действует только для своего сервера и не даёт выпускать сертификаты (TD-012).

### 1.2. Роли

| Роль | Значение | Что может |
|---|---|---|
| Владелец | `owner` | Всё |
| Администратор | `admin` | Маршруты `/api/v1/admin/*` |
| Участник | `member` | Свои устройства, сертификаты, каталог доступных серверов |
| Аудитор | `auditor` | Читает журнал и присутствие, ничего не меняет |

### 1.3. Ошибки

Любой ответ не 2xx несёт тело `ApiError`:

```json
{ "code": "device_pending", "message": "Device is waiting for approval" }
```

`message` — текст на английском; клиенты показывают свой перевод по `code`.

| `code` | Когда |
|---|---|
| `unauthorized` | Нет токена, токен неверен или сессия истекла |
| `forbidden` | Роль не позволяет это действие |
| `not_found` | Объекта нет (или он не виден этой роли) |
| `invalid` | Запрос не прошёл проверку полей |
| `conflict` | Противоречие с текущим состоянием (например, имя занято) |
| `device_pending` | Устройство ждёт подтверждения администратором |
| `device_disabled` | Устройство отключено |
| `no_access` | Ни одна политика не даёт участнику меток — сертификат выпускать не на что |
| `proof_rejected` | Доказательство владения ключом устройства не принято (§4) |
| `rate_limited` | Слишком много запросов |
| `internal` | Ошибка сервера |

Соответствие кодов и HTTP-статусов контракт не фиксирует (D-09).

## 2. Маршруты

Столбец «Доступ»: **—** без входа, **У** любой вошедший участник, **А** администратор или
владелец, **А+Ау** ещё и аудитор, **Аг** агент.

### 2.1. Сведения о сервере и вход

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/meta` | — | → `Meta` |
| POST | `/api/v1/auth/login/start` | — | `LoginStartRequest` → `LoginStartResponse` |
| POST | `/api/v1/auth/login/poll` | — (секрет — `pollToken`) | `LoginPollRequest` → `LoginPollResponse` |
| GET | `/login?login=<loginId>` | — | Страница браузера, завершающая вход |
| POST | `/api/v1/auth/local` | — | `LocalLoginRequest` → ответ не описан (D-10) |
| GET | `/auth/oidc/start` | — | Перенаправление к IdP клиента (параметры не описаны, D-10) |
| GET | `/auth/oidc/callback` | — | Возврат от IdP |
| POST | `/api/v1/auth/logout` | У | Завершает сессию |
| GET | `/api/v1/me` | У | → `Me` |

### 2.2. Участник

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| POST | `/api/v1/devices` | У | `RegisterDeviceRequest` → `Device` |
| GET | `/api/v1/devices` (уточнить) | У | → свои устройства |
| POST | `/api/v1/certificates/nonce` (уточнить метод) | У | → `CertNonce` |
| POST | `/api/v1/certificates` | У | `CertificateRequest` → `IssuedCertificate` |
| GET | `/api/v1/servers` | У | → список `AccessibleServer` |
| GET | `/api/v1/trust` | У | → `Trust` |
| POST | `/api/v1/events` | У | `ClientEvents` |
| POST | `/api/v1/presence` | У | `PresenceReport` |

### 2.3. Администратор

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| GET | `/api/v1/admin/members` | А | → `Page<Member>` |
| POST | `/api/v1/admin/members` | А | `MemberInput` → `Member` |
| GET | `/api/v1/admin/members/{id}` | А | → `Member` |
| PATCH | `/api/v1/admin/members/{id}` | А | `MemberPatch` → `Member` |
| GET | `/api/v1/admin/devices` | А | → список `Device` |
| POST | `/api/v1/admin/devices/{id}/approve` | А | → `Device` |
| POST | `/api/v1/admin/devices/{id}/disable` | А | → `Device` |
| GET | `/api/v1/admin/groups` | А | → список `ServerGroup` |
| POST | `/api/v1/admin/groups` | А | тип запроса в контракте не задан (D-10) → `ServerGroup` |
| PUT, DELETE | `/api/v1/admin/groups/{id}` (уточнить) | А | |
| GET | `/api/v1/admin/servers` | А | → список `TeamServer` |
| POST | `/api/v1/admin/servers` | А | `TeamServerInput` → `TeamServer` |
| GET, PUT, DELETE | `/api/v1/admin/servers/{id}` (уточнить) | А | `TeamServerInput` → `TeamServer` |
| POST | `/api/v1/admin/servers/{id}/enroll` | А | → `EnrollmentToken` |
| GET | `/api/v1/admin/policies` | А | → список `Policy` |
| POST | `/api/v1/admin/policies` | А | `PolicyInput` → `Policy` |
| PUT, DELETE | `/api/v1/admin/policies/{id}` (уточнить) | А | `PolicyInput` → `Policy` |
| GET | `/api/v1/admin/revocations` | А | → список `Revocation` |
| POST | `/api/v1/admin/revocations` | А | `RevocationRequest` → `Revocation` |
| GET | `/api/v1/admin/audit` | А+Ау | параметры `AuditQuery` → `Page<AuditRecord>` |
| GET | `/api/v1/admin/audit/verify` (уточнить метод) | А+Ау | → `AuditVerification` |
| GET | `/api/v1/admin/presence` | А+Ау | → список `PresenceEntry` |
| GET | `/api/v1/admin/cas` | А | → список `CaInfo` |
| GET | `/api/v1/admin/settings` | А | → `SpaceSettings` |
| PUT | `/api/v1/admin/settings` (уточнить метод) | А | `SpaceSettings` → `SpaceSettings` |

Контракт говорит: «admin (role admin/owner; audit also for auditor)». Какие именно действия
оставлены только владельцу (например, смена ролей или настройки OIDC), он не уточняет (D-10).

### 2.4. Агент на целевом сервере

| Метод | Путь | Доступ | Запрос → ответ |
|---|---|---|---|
| POST | `/api/v1/agent/enroll` | — (секрет — одноразовый `token`) | `AgentEnrollRequest` → `AgentEnrollResponse` |
| GET | `/api/v1/agent/bundle?configVersion=&krlVersion=` | Аг | → `AgentBundle`; **304**, если обе версии актуальны |
| POST | `/api/v1/agent/events` | Аг | `AgentReport` |

Агент только сам ходит к Team Server; входящих соединений к нему нет (TD-012).

## 3. Поток входа

Вход начинает Terminal или CLI, а завершает браузер. Пароль и код IdP в Terminal не вводятся.

1. Terminal: `GET /api/v1/meta` — проверяет `apiVersion`, узнаёт имя пространства и какие
   способы входа включены (`oidcEnabled`, `localLoginEnabled`).
2. Terminal: `POST /api/v1/auth/login/start` с `{ client: "terminal", clientVersion }`.
   Ответ: `pollToken` (секрет, остаётся в Terminal), `verificationUrl`, `userCode`,
   `expiresInSecs`, `pollIntervalSecs`.
3. Terminal открывает `verificationUrl` в системном браузере и показывает `userCode`.
4. Браузер: страница `/login?login=<loginId>` показывает **тот же** `userCode` — человек видит,
   что подтверждает именно свой вход.
5. Браузер проходит вход:
   - **OIDC:** `/auth/oidc/start` → IdP клиента (Authorization Code + PKCE, TD-006) →
     `/auth/oidc/callback`;
   - **локальная учётка:** `POST /api/v1/auth/local` с `email`, `password`, `totp` (если второй
     фактор уже подключён) и `login` — идентификатором ожидающего входа.
6. Terminal раз в `pollIntervalSecs` вызывает `POST /api/v1/auth/login/poll` с `pollToken`.
   Ответ `status`: `pending` → ждать; `approved` → в ответе **один раз** приходит `session`;
   `denied` или `expired` → вход не состоялся.
7. Terminal кладёт `session.token` в системное хранилище ОС. `session.id` не секретен: он
   называет сессию в доказательстве устройства и в журнале.
8. `GET /api/v1/me` → участник, роль, срок сессии, разрешены ли личные серверы.

Отдельного маршрута продления сессии в контракте нет: после `session.expiresAt` вход
повторяется. Срок задаёт `SpaceSettings.sessionTtlSecs`.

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

1. `POST /api/v1/certificates/nonce` → `{ nonce, expiresInSecs }`. Значение одноразовое.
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
6. После `renewAfter` Terminal повторяет шаги 1–5 заранее, не дожидаясь истечения.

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

**`RevocationKind`** — `certificate` (один сертификат по серийному номеру), `device` (ключ
устройства: все когда-либо выданные ему сертификаты), `member` (все устройства участника).

**`RevocationRequest`** — `kind`, `target` (серийный номер десятичной строкой, id устройства
или id участника), `reason`.

**`Revocation`** — `id`, `kind`, `target`, `reason`, `byMemberId` (или `null`), `at`,
`krlVersion` (первая версия списка отзыва, где запись появилась).

**`CaInfo`** — `kind` (`user` или `host`), `publicKey`, `fingerprint`, `signer` (`file` или
`pkcs11`), `createdAt`, `active`. Закрытый ключ через API не отдаётся никогда.

**`EnrollmentToken`** — `token` (одноразовый секрет), `expiresAt`, `installCommand` (готовая
команда для root-оболочки сервера).

**`SpaceSettings`**

| Поле | Тип | Смысл |
|---|---|---|
| `spaceName` | строка | |
| `requireDeviceApproval` | да/нет | Новое устройство ждёт подтверждения |
| `personalServersAllowed` | да/нет | Можно ли держать личные серверы рядом с командными |
| `sessionTtlSecs` | число | Срок сессии |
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

**`PresenceEntry`** — `memberId`, `memberLogin`, `deviceName`, `serverId`, `serverName`,
`environment`, `osUser`, `since`, `lastHeartbeatAt`.

**`AuditRecord`** — запись журнала (только дописывание, хеш-цепочка, TD-008)

| Поле | Тип | Смысл |
|---|---|---|
| `seq` | число | Порядковый номер |
| `at` | время | |
| `source` | строка | `server` (сделал сам Team Server), `agent` (сообщил `sshd` целевого сервера), `client` (сообщил Terminal) |
| `kind` | строка | `member.login`, `device.register`, `certificate.issue`, `certificate.revoke`, `policy.update`, `sshd.accepted`, `session.open`, `action` … |
| `memberId`, `memberLogin` | строка или `null` | |
| `deviceId` | строка или `null` | |
| `serverId`, `serverName` | строка или `null` | |
| `environment` | `Environment` или `null` | |
| `details` | объект | Подробности, зависят от `kind` |
| `hash` | строка | SHA-256 (hex) от хеша предыдущей записи и содержимого этой |

Полного списка значений `kind` контракт не даёт (D-15).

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
| `kind` | строка | `accepted`, `rejected`, `closed` |
| `osUser` | строка | |
| `keyId` | строка | `keyId` сертификата (`alice@acme/laptop-1/1001`); пусто, если вход не по сертификату команды |
| `serial` | число или `null` | |
| `sourceIp` | строка | |
| `reason` | строка | Причина отказа, если `sshd` её назвал |

**`AgentReport`** — `events` (`SshdEvent[]`), `configVersion`, `krlVersion`, `sshdOk`
(`sshd -t` прошёл после последней записи), `sshdVersion`, `agentVersion`, `error` (последняя
ошибка применения, пусто — всё хорошо).
