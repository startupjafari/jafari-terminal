# Модель угроз Jafari Terminal Teams

Нулевой этап, 2026-12-09; состояние защит сверено с кодом Ф1–Ф3 (§5–§8), угрозы построенного позже — §9, тесты и ручные проверки по каждой угрозе — §10 (2026-12-11). Краткое изложение для заказчика — [SECURITY.md](SECURITY.md). Главное: **ключ CA пользователей = вход на все серверы клиента**.
Компрометация Team Server по последствиям равна компрометации всей инфраструктуры клиента,
поэтому защиты строятся так, чтобы ни один человек и ни один узел не мог незаметно выдать
себе доступ.

## 1. Активы

| Актив | Почему ценен |
|---|---|
| Закрытый ключ CA пользователей | Любой сертификат → вход на любой сервер с доверием CA |
| Закрытый ключ CA хостов | Подмена серверов (MITM) для всех сотрудников |
| Политики и роли | Изменение = выдача себе доступа на PROD |
| Учётные записи, токены, ключи устройств | Вход от чужого имени |
| Журнал | Доказательная база расследований; его правка скрывает атаку |
| Список отзыва (KRL) | Его подавление оставляет доступ уволенному |
| Шлюз: токен шлюза, ключ хоста (Ф3) | Токен — право просить сертификаты сессий; ключ хоста — подмена шлюза для сотрудников |
| Записи сессий (Ф3) | Содержат всё, что выводилось на экран, а с `recordInput` — и набранные пароли |

## 2. Нарушители

1. Внешний атакующий из интернета или из сети клиента.
2. Рядовой сотрудник, желающий доступ сверх роли.
3. **Злонамеренный или скомпрометированный администратор** пространства.
4. Уволенный сотрудник, пытающийся сохранить доступ.
5. Укравший ноутбук или получивший контроль над устройством сотрудника.
6. Скомпрометированный целевой сервер (и агент на нём).
7. Скомпрометированный узел Team Server или его база данных.
8. Цепочка поставки: подменённая сборка Team Server, агента или Terminal.
9. Скомпрометированный шлюз SSH (Ф3).

## 3. Угрозы и защиты

| # | Угроза | Защита | Этап |
|---|---|---|---|
| T1 | Кража ключа CA с диска Team Server | Ключи CA в HSM/PKCS#11, не экспортируемые (Ф3, по желанию); без HSM — шифрование ключом из секрета окружения, права 0600, отдельный пользователь процесса | Ф1, Ф3 |
| T2 | Team Server взломан и выдаёт сертификаты «себе» | Каждая выдача — событие журнала с хеш-цепочкой и немедленной отправкой во внешнюю SIEM; лимиты срока и меток на уровне HSM-политики (Ф3); метки PROD только через одобрение второго человека (Ф2) | Ф1–Ф3 |
| T3 | Администратор выдаёт себе PROD и стирает следы | Журнал только дописывается, хеш-цепочка, экспорт в SIEM вне контроля администраторов пространства; роль «Аудитор» отдельно от «Администратора»; изменения политик PROD — правило «четырёх глаз» | Ф1–Ф2 |
| T4 | Уволенный сохраняет доступ | SCIM-деактивация → отключение и KRL ≤ 30 с; короткий срок сертификатов; ключи серверов не выдаются вовсе | Ф1–Ф2 |
| T5 | Украденный ноутбук | Ключ устройства в системном хранилище (не файл); короткий сертификат; отключение устройства админом → KRL; повторный вход через SSO по политике; привязка к `source-address` (по желанию) | Ф1–Ф2 |
| T6 | Копирование сертификата и ключа на другую машину | Ключ устройства неэкспортируемый, где ОС позволяет; аппаратные ключи FIDO2 `sk-ssh-ed25519` | Ф3 |
| T7 | Сотрудник подбирает себе метку | Метки задаёт только политика на Team Server; сервер сверяет метки с `AuthorizedPrincipalsFile` для конкретного пользователя ОС | Ф1 |
| T8 | MITM между Terminal и Team Server | Только HTTPS (TLS 1.2+); по желанию закрепление сертификата Team Server при входе в пространство | Ф1 |
| T9 | Подмена целевого сервера | Сертификаты хостов от CA хостов пространства; Terminal не предлагает доверить неизвестный ключ для серверов команды | Ф1 |
| T10 | Подавление KRL (агент отключён, сервер не обновляет список) | Агент сообщает «последнее обновление»; Team Server поднимает тревогу при отставании; короткий срок сертификатов как второй рубеж | Ф2 |
| T11 | Скомпрометированный агент | Агент только забирает данные (не принимает команды извне), его токен ограничен одним сервером; он не может выдавать сертификаты | Ф2 |
| T12 | Подделка журнала, отправляемого клиентом | События клиента помечены как «со слов клиента»; достоверный след — события `sshd` через агента и записи шлюза | Ф1–Ф3 |
| T13 | Недоступность Team Server → нельзя работать | Действующие сертификаты работают до конца срока; продление заранее; HA; процедура «разбить стекло» с громким событием | Ф1–Ф2 |
| T14 | Захват учётки через пароль | Вход через SSO клиента; локальные учётки — только с TOTP/WebAuthn; блокировка подбора | Ф1 |
| T15 | Подменённые сборки | Воспроизводимые сборки, подпись релизов, SBOM, закреплённые зависимости (как ADR-0011 Terminal) | Ф1 |
| T16 | Утечка секретов в журналы | Очистка как в Terminal (`logging.rs` `redact`); журнал хранит метаданные, не вывод команд | Ф1 |
| T17 | Ротация CA ломает доступ | Два CA одновременно в `TrustedUserCAKeys` на период перекрытия; процедура и тест ротации | Ф2 |
| T18 | Командный режим утекает в личный (кэш каталога, ключ устройства остаются после выхода) или личные серверы попадают в журнал пространства | Выход из пространства стирает ключ устройства, токен, сертификат, кэш каталога и очередь событий; события личных серверов не отправляются в журнал пространства | Ф1 |

## 4. Остаточные риски

- Содержимое сессий записывается только через шлюз (Ф3, §8); для прямых подключений известно,
  кто и куда вошёл и какие операции Terminal выполнил, но не каждая команда в оболочке.
- Администратор с правами root на машине Team Server без HSM технически может прочитать ключ
  CA. Для крупных клиентов HSM — обязательная рекомендация.
- Внешнего пентеста Team Server, агента, шлюза и клиентской части Terminal не было
  (на 2026-12-11); все проверки в §10 — собственные.

## 5. Состояние защит после Ф1

Столбец «Этап» выше — план. Что из защит этапа Ф1 в коде есть, а чего нет:

| # | Сделано в Ф1 | Не сделано |
|---|---|---|
| T1 | Ключи CA запечатаны секретом сервера (XChaCha20-Poly1305) и лежат в PostgreSQL; процесс без привилегий | HSM/PKCS#11. Тот, у кого есть база и секрет сервера, читает ключ CA |
| T2, T3 | Каждая выдача и каждое изменение — запись журнала с хеш-цепочкой; экспорт в SIEM (syslog, webhook); настройки экспорта меняет только владелец; роль «Аудитор» | Одобрение вторым человеком, «четыре глаза», ограничения на уровне HSM |
| T4 | Отключение участника завершает сессии и отзывает устройства (KRL); агент забирает KRL раз в 30 с; короткие сертификаты | SCIM: отключение в IdP само в Team Server не приходит |
| T5 | Ключ устройства в системном хранилище; отключение устройства → KRL; `source-address` по политике | — |
| T7, T9 | Метки только из политики; сертификаты хостов, Terminal не доверяет голому ключу сервера команды | — |
| T8 | Клиент и агент принимают только `https://` (кроме обратной петли); TLS завершает прокси клиента | Собственный TLS в сервере; закрепление сертификата в Terminal (у агента есть `--ca-file`) |
| T10 | Агент сообщает применённые версии; ошибка агента — запись `agent.error` | Тревога при отставании (Ф2) |
| T11 | Агент только забирает данные; токен на один сервер; имена в сертификате хоста задаёт каталог | — |
| T12 | События клиента помечены источником `client`; входы от `sshd` — источником `agent`; вход в обход сертификатов команды — отдельный вид `sshd.accepted.bypass` | Шлюз и запись сессий (Ф3) |
| T13 | Сертификаты работают до конца срока, продление после ⅔ срока; узлы без состояния | «Разбить стекло» (TD-014) |
| T14 | Локальные учётки только с TOTP; блокировка подбора по учётке и по адресу; Argon2id | WebAuthn |
| T15 | Закреплённые зависимости, cargo-deny; образы подписаны cosign без ключа, с аттестациями происхождения и SBOM; `SHA256SUMS.txt` выпуска (пакеты агента) подписан так же (D-22) | Воспроизводимые сборки Team Server; подпись самих пакетов deb/rpm |
| T16 | Журнал доступа сервера не содержит строки запроса и заголовков; секреты в ответах пустые | — |
| T18 | Выход стирает командные данные; события личных серверов не отправляются | — |

## 6. Состояние защит после Ф2

| # | Сделано в Ф2 | Остаётся |
|---|---|---|
| T2, T3 | Доступ по запросу: метка появляется только после одобрения другим человеком и на ограниченное время, сертификат не переживает разрешение. Правило «четырёх глаз» (выключено по умолчанию) для политик PROD, серверов PROD, ролей администратора и сброса учётных данных: автор не одобряет своё, изменение применяется от имени автора и только пока он администратор | Взломанный процесс Team Server подписывает что угодно: эти защиты — от взломанной или недобросовестной учётки, не от взлома сервера (HSM-ограничения — Ф3). Команда `disable-four-eyes` доступна тому, у кого есть машина сервера |
| T4 | SCIM 2.0: `active=false` и `DELETE` выполняют то же отключение, что и администратор; SCIM не меняет роли и не трогает последнего владельца | Задержка самого IdP; токен SCIM — один на пространство |
| T5 | Сессия Terminal привязана к устройству; отключение или отзыв устройства завершает его сессии; уменьшение срока сессии действует на существующие. Клиент перестаёт предлагать сертификат, как только узнаёт, что устройство отключено (из списка устройств или ответа `device_disabled`), даже без связи с Team Server; сессия, привязанная к другому устройству (`device_mismatch`), заканчивается локально | Изменённый клиент может пользоваться уже выданным сертификатом до его срока (SECURITY §6) |
| T10 | Сервер сам отмечает отстающие серверы (список отзыва не применён, агент молчит) и поднимает критическое уведомление; состояние агента в каталоге | Помешать подавлению нельзя; серверы без агента |
| T11 | Номера событий агента ограничены (скачок, первый номер, откат) — взломанный агент не может «сжечь» нумерацию и заглушить будущие события; непроверенные строки журнала не приписываются участнику | Взломанный агент по-прежнему может молчать о входах на своём сервере |
| T13 | «Разбить стекло»: аварийный сертификат на ключ владельца, показывается один раз, включается по серверам, использование — критическое уведомление | Общий секрет; виден только со слов агента |
| T14 | Подтверждение входа: отдельный экран, код вводится вручную, вход ничего не подтверждает сам, лимит ответов; раздельный сброс пароля и второго фактора; блокировка подбора не запирает общий адрес; уведомление о блокировке | Социальная инженерия (код, продиктованный жертвой); WebAuthn |
| T17 | Ротация CA: оба CA доверены в период перекрытия, подписывает новый, вывод прежнего отклоняется, пока он нужен; KRL покрывает все CA; смена секрета сервера одной транзакцией | В окне перекрытия прежний (возможно, утёкший) ключ ещё действует — при утечке его выводят немедленно (T40, с 1.0.0) |
| T19 (новая) | **Фишинг потока входа**: злоумышленник начинает вход у себя и присылает жертве ссылку. Страница не показывает код и не подтверждает вход по одному лишь входу в учётку; для подтверждения нужен код, который видит только начавший вход | Жертва, которую убедили ввести присланный код |
| T20 (новая) | **Захват учётки администратором через сброс**: сброс пароля не сбрасывает второй фактор и наоборот; полный сброс — критическое уведомление и отметка первого входа, с «четырьмя глазами» — второй одобряющий | Без «четырёх глаз» администратор может сделать два сброса подряд — это видно, но не предотвращено |
| T21 (новая) | **Утечка токена подключения агента** через список процессов и историю оболочки: команда по умолчанию подаёт токен на стандартный ввод | Администратор, набравший `--token` вручную |
| T22 (новая) | **Открытый HTTP**: сервер не стартует с `http://` публичным адресом вне обратной петли без явного обхода | Обход существует и виден в диагностике |
| T23 (новая) | **Отказ в обслуживании входа**: начатые входы вытесняются, а не блокируют адрес; блокировка по адресу не касается уже входивших пар «адрес + учётка» | Целенаправленная блокировка одной учётки подбором (до 15 минут за раз, с уведомлением) |
| T24 (новая) | **Старый бинарник на новой схеме**: сервер не стартует и не считается готовым, если схема базы не та, что он знает | — |
| T25 (новая) | **Вход в веб-админку из Terminal** («Управление командой», TD-029): пропуск в адресе мог бы дать сессию админки тому, кто его перехватит. Пропуск — 256 бит, 30 секунд, хранится хешем, гасится при первом предъявлении, привязан к выпустившей сессии Terminal; выдаётся только bearer-сессии Terminal ролей владелец/администратор/аудитор; адрес не кешируется, без `Referer`, не попадает в журналы и в интерфейс Terminal; открытая им сессия админки не подтверждает входы и не выпускает пропуски (Terminal не продлевает себя через браузер) и завершается вместе с устройством; ограничение частоты выпуска и предъявления; владелец может выключить пропуск | За 30 секунд жизни адрес может прочитать расширение браузера или программа с доступом к истории браузера того же пользователя ОС — тот, кто предъявит его первым, получит сессию админки этого человека. Такой нарушитель обычно уже может читать cookie браузера, но выключение пропуска (`adminHandoff = false`) убирает и этот путь |

## 7. Состояние защит после Ф3 (HSM, TLS, ключи безопасности)

| Угроза | Что сделано | Что остаётся |
|---|---|---|
| T1 | Ключи CA по желанию в HSM через PKCS#11: создаются в токене неизвлекаемыми (`CKA_SENSITIVE`, не `CKA_EXTRACTABLE`); существующий ключ принимается только с этими атрибутами; при старте ключ сверяется с отпечатком CA. PIN — из файла или окружения, не из командной строки и не из TOML. Ротация создаёт новый ключ в токене | По умолчанию ключи по-прежнему запечатаны в базе. Проверено только с SoftHSM |
| T2 | Предел выдачи на каждый CA в минуту (общий для узлов, в базе); превышение — отказ, запись и критическое уведомление `ca.issuance.limited` | Взломанный процесс с доступом к HSM подписывает, обходя предел; ограничения на стороне HSM не настроены. HSM защищает от кражи ключа, не от злоупотребления |
| T8 | Собственный TLS по желанию: только TLS 1.2/1.3, ECDHE + AEAD, HSTS, обновление сертификата без перезапуска; с TLS сервер не стартует с `http://` адресом даже с обходом | Закрепление сертификата в Terminal не сделано |
| T14 | Ключи безопасности (WebAuthn) для локальных учёток: вызов хранится хешем, одноразовый, 5 минут, привязан к цели (вход или добавление) и к ожидающему входу; проверяются тип, источник (`origin`), хеш `rpId`, флаги присутствия и (по настройке) проверки владельца, подпись ES256/EdDSA, откат счётчика (отказ + запись + уведомление). Добавление ключа — только в браузерной сессии и с текущим кодом TOTP; сброс второго фактора удаляет ключи | TOTP остаётся рабочим рядом с ключом — фишинг кода возможен; аттестация не проверяется; собственная реализация без внешнего аудита |
| T32 (новая) | **SAML**: подпись XML — частый источник уязвимостей (обёртывание подписи, канонизация). Нативный SAML не делаем; SAML подключается через брокер OIDC (Keycloak и т. п.) | Безопасность входа через брокер — на брокере |
| T33 (новая): **Шлюз запрашивает сертификат сессии без настоящего подключения участника.** Шлюз видит открытые сертификаты подключавшихся и мог просить сессии на их имя | Одноразовый билет подключения (TD-042, ADR-0042): без свежего билета, который участник взял сессией приложения на своём устройстве на этот сервер, пользователя ОС и шлюз, Team Server сессию не открывает. Билет живёт 60 с, гасится один раз атомарно (и на двух узлах), в базе — только хеш, в журнале — только `ticketId`; отказы `ticket_missing` / `ticket_unknown` / `ticket_expired` / `ticket_mismatch` — в журнале. Плюс всё из T26 | **Закрыто** (2026-12-12). Остаток: билет, который участник сам передал взломанному шлюзу, годится один раз в течение 60 с на ту же цель — это его собственное подключение, которое шлюз и так видит (T26). Доказательства владения ключом (подписи клиента) нет: russh его не отдаёт |
| T34 (новая): **«Подготовить сервер» как путь записи файлов под root**: подменённый или взломанный Team Server присылает метки, ключи CA и KRL, которые Terminal пишет на сервер | Имена пользователей ОС, метки, строки ключей и сертификат хоста проверяются до записи (символы, длина, одна строка); пути фиксированы в программе, имя файла меток перепроверяет и сам скрипт; данные идут в stdin, не в командную строку; `sshd_config` не правится; `sshd -t` и пробный вход до подтверждения, иначе откат; план показывает файлы целиком до применения | Взломанный Team Server и так выдаёт сертификаты на любые метки (SECURITY §3): подготовка не даёт ему больше, чем доверие к его CA, которое администратор этим действием и устанавливает |

Дополнительно к §4: внешнего пентеста не было; образ Team Server и чарт Helm на практике не
проверялись ([OPEN_DETAILS.md](OPEN_DETAILS.md)).

## 8. Ф3: шлюз и запись сессий

| # | Угроза | Защита | Остаётся |
|---|---|---|---|
| T26 (новая) | **Взломанный шлюз** выдаёт себя за сотрудников | Шлюз не держит ключей CA; каждое подключение разрешает Team Server с полной проверкой (участник, устройство, политика, разрешение по запросу, отзыв, `source-address` сертификата сотрудника); сертификат сессии — одна метка `gw-…` (один пользователь ОС на одном сервере), 5 минут, `source-address` = адреса шлюза, `key id` с номером сессии; каждая сессия и каждый отказ — в журнале Team Server; удаление шлюза отзывает токен | Видит и может менять всё, что идёт через него, в сессиях, которые сотрудники действительно открывают. Открыть сессию без сотрудника не может: нужен одноразовый билет, который выдаётся только приложению на устройстве сотрудника (T33, ADR-0042) |
| T27 (новая) | **Обход шлюза** (и записи) прямым подключением | Метки `gw-…` выдаёт только путь шлюза, в каталог их не вписать; в режиме `gateway` агент оставляет на сервере только метку шлюза; сертификат сессии работает только с адресов шлюза | Режим `both` сознательно оставляет прямой путь; личные ключи в `authorized_keys` и пароли — как в T7 (режим «только сертификаты») |
| T28 (новая) | **Утечка записей** | Чтение — владелец, администратор, аудитор; скачивание записывается до выдачи данных; срок хранения; нажатия клавиш по умолчанию не пишутся | Резервные копии базы содержат записи; человек с доступом к базе читает их без журнала |
| T29 (новая) | **Подмена или обрезка записи** | Куски сцеплены SHA-256, сервер сверяет каждый кусок; при завершении сервер сам пересчитывает цепочку и пишет SHA-256 всей записи в журнал с хеш-цепочкой; при скачивании цепочка проверяется снова | Взломанный шлюз может записывать не то, что было на самом деле (он и есть источник записи) |
| T30 (новая) | **Шлюз как туннель** в сеть серверов | `direct-tcpip`, `tcpip-forward`, UNIX-сокеты, агент и X11 отклоняются и пишутся в журнал (`gateway.session.denied_request`); переменные окружения — только `LANG`, `LC_*`; подсистемы — только `sftp` и только где разрешено | Команды, выполненные на сервере (например, `nc` оттуда), шлюз не ограничивает — это права пользователя ОС на сервере |
| T31 (новая) | **Отзыв не доходит до живой сессии** | Шлюз раз в 5 секунд сверяет живые сессии с Team Server (отзыв, отключение, конец разрешения, кнопка «Завершить»); сессия, о которой шлюз молчит минуту, закрывается на сервере как `lost`; записываемые сессии закрываются, если Team Server недоступен дольше `unreachableGraceSecs` | Незаписываемые сессии при недоступном Team Server живут до своего срока (не дольше сертификата сотрудника и `maxSessionSecs`) |

## 9. Угрозы, добавленные при подготовке 1.0.0 (2026-12-11)

То, что построено после Ф1 и не имело своей строки.

| # | Угроза | Защита | Остаётся |
|---|---|---|---|
| T35 | **Ошибка в собственной реализации WebAuthn** (проверка ключей безопасности написана в проекте, без готовой библиотеки: `crates/jafari-team-server/src/webauthn.rs`) | Только ES256 (−7) и EdDSA (−8, строгая проверка); тип и `origin` данных клиента — ровно публичный адрес, `crossOrigin` отклоняется; вызов сравнивается за постоянное время, хранится хешем, одноразовый, 5 минут, привязан к цели и ожидающему входу; хеш `rpId`; флаг присутствия всегда, проверки владельца — по настройке; лишние байты отклоняются; откат счётчика — отказ, запись и уведомление | Внешнего аудита нет; настоящие ключи и браузеры не проверялись (D-43); аттестация не проверяется; истечение вызова через 5 минут тестом со сдвигом времени не проверено |
| T36 | **Кража токена SCIM** | Токен хранится хешем, сравнивается за постоянное время, один на пространство, выдаёт и заменяет его только владелец, замена гасит прежний; SCIM не меняет роли и не отключает последнего владельца; отключение по SCIM — то же отключение, что у администратора (сессии, KRL); все действия — в журнале (`scim.*`) | Держатель токена может создавать участников, отключать их и **менять состав групп IdP**, на которые ссылаются политики (`subjects.idpGroups`): так он может дать доступ уже существующему участнику. Видно в журнале (`scim.group.update`), но не предотвращается |
| T37 | **Злоупотребление доступом по запросу** (самоодобрение, сговор, разрешение дольше нужного) | Автор не решает свой запрос (`403`), решают владелец, администратор или названные в политике одобряющие; разрешение ограничено временем, сертификат не переживает его конец; досрочное завершение — у тех же людей; всё в журнале, PROD — уведомление | Сговор двух человек. Досрочно завершённое разрешение не отзывает уже выданный сертификат (D-31): честный Terminal его выбрасывает, скопированный работает до своего срока |
| T38 | **Испорченный или старый список отзыва (KRL)**: `sshd` с непрочитанным файлом не пускает никого, а со старым — пускает отозванных | Агент разбирает KRL целиком и отклоняет мусор, обрезку и лишние байты; повреждённый раздел не читается наполовину; версия списка не убывает; ошибка в настройках `sshd` не задерживает новый KRL; отставание — уведомление `revocation.lag` (T10) | Серверы без агента получают KRL только повторной подготовкой (D-20). У кодировщика KRL в `jafari-team-ca` два собственных теста; остальное проверяется разбором агента и `ssh-keygen -Q` |
| T39 | **Внутренний CA установки на одну машину** (`deploy/single-host`): его ключ позволяет выдать сертификат TLS на адрес Team Server и перехватить вход сотрудников | CA создаётся на машине Team Server, ключ — `~/jafari-team/tls/ca.key` (0600, каталог 0700); CA ограничен расширением `nameConstraints` одним именем и одним адресом (`pathlen:0`), поэтому компьютеры, доверяющие ему, не доверяют им подписанному для других сайтов; на Windows его ставит в корневые `windows-setup.ps1` и убирает `-Remove` | Ключ CA не зашифрован и живёт 10 лет; кто управляет Docker или `sudo` на этой машине, тот получает и его, и секрет сервера (README установки об этом предупреждает). Автоматических тестов у `deploy/single-host` нет |
| T40 | **Утечка ключа CA пользователей или хостов** (копия базы с секретом, машина Team Server, ключ в HSM): посторонний выписывает себе сертификат на любой сервер или подменяет серверы. Ротация меняет подписывающий CA, но прежний остаётся доверенным, пока его сертификаты не истекут (D-46) | Немедленный вывод прежнего CA владельцем (`emergency-retire`: причина, отпечаток CA, «четыре глаза» при включённом правиле, журнал `ca.retire.emergency` critical, уведомление `ca.retired.emergency`): агенты убирают его из `TrustedUserCAKeys` за один опрос, серверы и шлюзы получают сертификат хоста от нового CA, Terminal сам заменяет сертификат выведенного CA. Отозванные сертификаты не держат обычный вывод | Серверы без агента доверяют прежнему CA до повторной подготовки; шлюзы и Terminal узнают о выводе за несколько минут (проверка сертификата сессии на Team Server — сразу); при «четырёх глазах» — время до одобрения. Самодельные сертификаты, принятые до вывода, видны только как `sshd.accepted.bypass` |

## 10. Чем проверена каждая угроза

Сверено с кодом `main` 2026-12-11 (чек-лист выпуска §5.1). Имена тестов проверены поиском по
исходникам. Сокращения путей: `srv/` — `crates/jafari-team-server/src/tests/`, `srv-src/` —
`crates/jafari-team-server/src/`, `ca/` — `crates/jafari-team-ca/src/`, `agent/` —
`crates/jafari-team-agent/`, `gw/` — `crates/jafari-team-gateway/src/`, `core/` —
`crates/jafari-core/`, `desktop/` — `apps/desktop/src/features/team/`; `run.sh`,
`gateway.sh` и `ca-leak.sh` — сквозные прогоны в `tests/teams-e2e/` (в кавычках — текст
проверки).

**Что не запускается в CI** (на 2026-12-14): тесты с HSM — только при установленном SoftHSM;
`agent/tests/sshd_e2e.rs` — только с `JAFARI_TEAM_AGENT_SSHD_E2E=1`; `gateway.sh` — вручную
(нужен Docker). С 2026-12-11 в CI идут тесты на PostgreSQL 13 и 17 (`srv/pg.rs` и весь набор
сервера, D-17), `run.sh` и `ca-leak.sh` (задание «Teams end-to-end»). Всё, что помечено ниже как проверенное только ими, в CI не
проверяется.

| # | Тесты | Сквозной прогон / вручную | Пробел |
|---|---|---|---|
| T1 | `srv-src/crypto.rs::seal_round_trips_and_binds_purpose`, `::short_secret_is_refused`; `srv/phase3.rs::sealed_backend_is_the_default_and_never_opens_an_hsm_row`, `::hsm_backed_cas_sign_rotate_and_survive_a_restart` (SoftHSM); `ca/pkcs11.rs::softhsm_generates_signs_finds_and_reconnects` (SoftHSM; отказ от извлекаемого ключа), `::config_debug_hides_the_pin` | Образ: шаг «Image runs as a non-root user» workflow `team-server-image.yml` (вручную и на теге выпуска) | Права файла секрета не проверяются; настоящие HSM — D-40 |
| T2 | `srv/access.rs::certificate_carries_exactly_what_the_policies_grant` (запись `certificate.issue`); `srv/phase3.rs::issuance_limit_refuses_and_raises_one_alarm_per_minute`; `srv/agent_siem.rs::siem_syslog_export_is_ordered_and_resumes`, `::siem_webhook_export_carries_the_token` | `run.sh`: «audit: certificate.issue with the key id…» | Ограничений на стороне HSM нет |
| T3 | `srv/access.rs::audit_chain_detects_tampering`, `::admin_api_role_matrix`; `srv/control.rs::four_eyes_changes_wait_for_a_second_administrator`; `srv/pg.rs::pg_full_flow_through_the_api` (запрет UPDATE/DELETE/TRUNCATE журнала), `::pg_concurrent_appends_form_one_chain` | `run.sh`: «audit: the hash chain verifies» | Запрет правки журнала в базе проверяется только на PostgreSQL — не в CI |
| T4 | `srv/scim.rs::entra_id_provisions_updates_and_offboards`, `::okta_provisions_updates_and_offboards` (KRL); `srv/access.rs::revocation_reaches_the_krl`; `agent/tests/team_server.rs::a_revoked_certificate_ends_its_live_session_and_no_other` | `run.sh`: «revocation list … applied by the agent … after the revocation» (измеряет «≤ 30 с») | Срок «≤ 30 с» измеряется только сквозным прогоном; SCIM на живых IdP — D-28 |
| T5 | `srv/hardening.rs::a_terminal_session_belongs_to_one_device`; `srv/access.rs::device_proof_cannot_be_replayed_or_borrowed`; `core/tests/team.rs::a_disabled_device_loses_its_certificate_and_is_told_after_signing_in_again`; `ca/lib.rs::source_address_is_a_critical_option` | `run.sh`: «a disabled device gets no new certificate» | Что ключ устройства лежит именно в хранилище ОС, автотестом не проверяется (`core/tests/team.rs::sign_out_wipes_the_team_and_only_the_team` проверяет лишь, что в базе приложения его нет) — ручная проверка чек-листа §5.4 |
| T6 | — | — | **Не сделано**: неизвлекаемого ключа устройства и ключей FIDO2 для SSH нет |
| T7 | `srv/access.rs::certificate_carries_exactly_what_the_policies_grant`; `srv-src/policy.rs::os_users_by_principal`; `agent/src/bundle.rs::hostile_names_and_lines_are_refused`; `core/src/team/gateway.rs::a_username_for_another_os_user_is_refused` | `run.sh`: «agent: principals of deploy», «an OS user outside the catalog is refused…» | — |
| T8 | `core/src/team/client.rs::server_addresses_are_normalised_and_https_is_required`; `agent/src/http.rs::plain_http_only_to_loopback_and_only_when_asked`; `agent/tests/team_server.rs::https_with_a_pinned_ca`; `srv-src/tls.rs::only_modern_suites_and_versions`; `srv/web.rs::security_headers_and_limits` (HSTS) | — | Закрепления сертификата Team Server в Terminal нет |
| T9 | `ca/lib.rs::host_certificate_trust`; `core/tests/team.rs::connecting_to_a_team_server_and_reporting_only_team_activity` (подмена → `ssh.team_host_untrusted`); `agent/src/bundle.rs::host_certificate_must_match_this_host_key`; `desktop/session.test.tsx` «…NO way to trust it (T9)» | `run.sh`: «prepare: before it, Terminal refuses the server…» | — |
| T10 | `srv/control.rs::a_server_behind_on_revocations_is_shown_and_reported`; `agent/tests/team_server.rs::a_stale_revocation_list_fails_status_and_is_reported`; `agent/src/apply.rs::never_lowers_the_revocation_list`, `::a_broken_sshd_config_does_not_hold_back_a_revocation` | — | — |
| T11 | `srv/agent_siem.rs::agent_enrols_fetches_bundles_and_reports` (токены не пересекаются, имена сертификата хоста — из каталога); `srv/hardening.rs::an_absurd_event_number_does_not_silence_a_server`; `agent/tests/team_server.rs::every_agent_request_carries_the_token_and_a_revoked_token_is_reported` | — | Молчание взломанного агента — принятый риск |
| T12 | `srv/access.rs::client_events_and_presence_only_for_team_servers`; `srv/agent_siem.rs::agent_enrols_fetches_bundles_and_reports` (`sshd.accepted.bypass`); `agent/src/sshlog.rs::a_forged_user_name_cannot_fake_a_certificate_login`, `::a_forged_line_cannot_replace_or_close_a_live_session` | `run.sh`: «…marked as the client's word (session.open)», «…recorded as sshd.accepted.bypass…» | — |
| T13 | `core/tests/team.rs::certificates_are_cached_renewed_and_work_offline_until_they_expire`; `srv/control.rs::break_glass_certificates_are_issued_once_used_loudly_and_revoked`; `srv/client3.rs::break_glass_says_why_and_the_reason_is_kept` | Чек-лист §5.4: «Helm, 2 пода; один под удалён…» | Отказоустойчивость (несколько узлов) автотестом не проверяется |
| T14 | `srv/login.rs::terminal_login_with_local_account_and_totp`, `::wrong_passwords_lock_the_account`; `srv-src/password.rs::totp_window_and_replay`, `::password_hash_round_trip`; `srv/oidc.rs::oidc_sign_in_provisions_links_and_refuses`; WebAuthn — T35 | Чек-лист §5.4: вход OIDC (Entra ID, Keycloak, Okta), локальная учётка со вторым фактором | Живые IdP — вручную |
| T15 | CI: `cargo deny`, `cargo test --locked`, `scripts/check-js-licenses.mjs`; `team-server-image.yml`: SBOM содержит крейты Rust, подпись проверяется командой ADMIN_GUIDE §3 сразу после публикации; `release.yml`: `cosign verify-blob` списка `SHA256SUMS.txt` | Чек-лист §3: `cosign verify`, `gh attestation verify` образов, `docs/user/VERIFY.md` | Сборка не воспроизводима побайтно; deb/rpm без собственной подписи пакета (только через подписанный `SHA256SUMS.txt`); подпись без ключа проверена только на GitHub (D-22) |
| T16 | `srv/handoff.rs::the_ticket_never_reaches_the_log`; `srv/access.rs::settings_keep_secrets_write_only`; `agent/src/http.rs::the_token_is_not_in_debug_output_and_a_bad_ca_file_is_an_error`; `gw/api.rs::the_token_stays_out_of_debug_and_errors` | `run.sh`: «the server log has no token, password or TOTP secret» | Что журнал запросов сервера не пишет строку запроса и заголовки, проверено только для маршрута пропуска (код — `common_layer` в `srv-src/http/mod.rs`); проверка с canary-значением для ключей CA, токенов и секретов — `srv/canary.rs` (логи, ответы API, журнал, дамп базы; 2026-12-11) |
| T17 | `srv/control.rs::user_ca_rotation_trusts_both_signs_with_the_new_and_retires_the_old`, `::host_ca_rotation_waits_for_every_enrolled_server`, `::the_server_secret_is_rotated_in_one_step`; `srv/ca_leak.rs::a_host_rotation_waits_for_gateways_and_has_them_signed_again`; `agent/src/krl.rs::reads_serials_key_ids_and_keys_of_two_cas` | `ca-leak.sh`: «during the rotation the agent trusts both user CAs» | — |
| T18 | `core/tests/team.rs::sign_out_wipes_the_team_and_only_the_team`, `::personal_mode_contacts_nobody_and_reports_nothing`, `::connecting_to_a_team_server_and_reporting_only_team_activity`; `desktop/session.test.tsx` «team panes are left out of saved layouts…» | Чек-лист §5.4: «без аккаунта» — ни одного запроса (проверить по сети) | — |
| T19 | `srv/hardening.rs::signing_in_never_approves_somebody_elses_pending_login`, `::approvals_are_rate_limited_per_member`; `srv/login.rs::pending_login_is_approved_or_denied_from_a_browser_session` | `run.sh`: «a signed-in browser cannot approve without the code…» | Жертва, которую убедили ввести код, — принятый риск |
| T20 | `srv/hardening.rs::a_reset_is_loud_and_leaves_nobody_signed_in`; `srv/control.rs::four_eyes_guards_resets_and_has_a_way_out`; `srv/phase3.rs::a_reset_of_the_second_factor_removes_security_keys` | — | — |
| T21 | `srv-src/config.rs::the_default_install_command_keeps_the_token_off_every_command_line`; `agent/tests/team_server.rs::the_enrolment_token_can_come_from_standard_input` | `run.sh`: «enrolment: the token is on no command line of install_command»; `gateway.sh` — то же для шлюза | — |
| T22 | `srv-src/config.rs::plain_http_needs_a_loopback_address_or_the_loud_override`, `::tls_needs_both_files_and_an_https_public_url` | — | — |
| T23 | `srv/hardening.rs::a_flood_of_login_starts_locks_nobody_out`, `::a_shared_address_over_its_budget_still_lets_its_own_people_in`, `::a_locked_account_is_reported_once` | — | — |
| T24 | `srv/pg.rs::pg_refuses_a_schema_from_the_future` | — | Только на PostgreSQL — не в CI |
| T25 | `srv/handoff.rs::a_ticket_opens_one_separate_browser_session_once`, `::only_console_roles_get_tickets_and_only_from_the_app`, `::tickets_expire_and_die_with_their_session`, `::the_owner_can_switch_the_hand_off_off`, `::minting_and_redeeming_are_rate_limited`, `::the_ticket_never_reaches_the_log`; `core/tests/team.rs::the_team_console_opens_with_a_one_time_pass_or_its_sign_in_page` | `run.sh`: «the pass redeemed once…», «the same pass a second time: refused», без кеша и `Referer` | — |
| T26 | `srv/gateway.rs::a_session_certificate_opens_one_server_as_one_user_from_the_gateway`, `::revoked_certificate_disabled_device_member_or_policy_are_refused`, `::refusals_are_audited`, `::a_deleted_gateway_loses_its_token_and_agentless_servers_get_host_certificates` | `gateway.sh`: «a revoked certificate cannot open a new session» | Отказ по `source-address` сертификата сотрудника (`source_allows`, `srv-src/http/gateway.rs`) тестом не покрыт |
| T27 | `srv/gateway.rs::gateway_mode_rewrites_principals_and_reserves_the_prefix`; `core/tests/team.rs::a_gateway_only_server_is_reached_through_the_gateway_and_never_directly`; `core/src/team/gateway.rs::a_gateway_only_server_is_never_dialled_directly` | `gateway.sh`: «a direct login to the gateway-only server with alice's own certificate is refused» | — |
| T28 | `srv/gateway.rs::recordings_are_chained_size_limited_role_gated_and_audited`, `::retention_purges_old_recordings` | `gateway.sh`: «the download itself is audited (recording.download)» | Записи в резервных копиях базы — принятый риск |
| T29 | `srv/gateway.rs::recordings_are_chained_size_limited_role_gated_and_audited` (изменённый кусок рвёт цепочку); `gw/record.rs::chunks_form_the_chain_the_server_checks`; `srv-src/gateway.rs::chain_is_seeded_by_the_session` | `gateway.sh`: «SHA-256 of the download = recordingSha256…» | — |
| T30 | `srv/gateway.rs::refused_requests_inside_a_session_are_audited_up_to_a_cap`; `gw/relay.rs::environment_allow_list`, `::only_user_certificates_of_the_team_ca` | `gateway.sh`: «port forwarding (direct-tcpip, ssh -W) … is refused», «remote forwarding (tcpip-forward, ssh -R) … is refused» | Отказ шлюза в X11, проброске агента, UNIX-сокетах и подсистемах, кроме `sftp`, на уровне `gw/relay.rs` тестом не покрыт |
| T31 | `srv/gateway.rs::revocation_and_admins_end_live_sessions` (включая `lost`); `gw/session.rs::a_kill_from_the_heartbeat_ends_the_session_as_terminated`; `gw/record.rs::an_unreachable_server_ends_the_recording_after_the_grace` | `gateway.sh`: «revoking the certificate ends the live session through the gateway» | — |
| T32 | Нативного SAML нет; путь через брокер — `srv/oidc.rs::oidc_sign_in_provisions_links_and_refuses` | — | — |
| T33 | `srv/gateway.rs::without_a_fresh_ticket_from_the_member_a_gateway_gets_nothing`, `::a_ticket_expires_after_a_minute`, `::a_ticket_is_bound_to_member_device_server_os_user_and_gateway`, `::tickets_go_only_to_a_device_bound_app_session_for_a_route_of_its_own`, `::issuing_tickets_is_rate_limited_and_old_ones_are_dropped`, `::a_ticket_raced_by_two_requests_opens_one_session`, `::the_ticket_never_reaches_the_log_the_audit_or_a_listing`, `::logins_refused_at_the_gateway_are_audited_with_a_cap`; `srv/pg.rs::pg_a_gateway_ticket_is_taken_once_across_nodes`; `gw/relay.rs::a_certificate_alone_is_a_partial_success_and_the_ticket_goes_to_the_team_server`; `crates/jafari-ssh/tests/team.rs::through_a_gateway_the_ticket_is_answered_automatically`, `::the_ticket_is_not_given_to_another_question`; `core/tests/team.rs::a_gateway_connection_takes_a_fresh_ticket_and_answers_the_prompt` | `gateway.sh`: «plain ssh with the certificate but no ticket does not get through», «plain ssh with a pasted ticket works once…», «compromised gateway: a session for alice without her ticket is refused», «…replaying a ticket it relayed before is refused», «Terminal: it took a connection ticket by itself…» | PG-тест — только с `JAFARI_TEAM_TEST_DATABASE_URL`, не в CI (D-17) |
| T34 | `core/src/team/prepare.rs::material_from_the_server_is_checked`, `::outcomes_of_the_apply_script`, `::scripts_parse_with_sh`; `desktop/prepare.test.tsx` «nothing is applied without the explicit confirmation» | `run.sh`: «…sshd -t refuses it, restored at once», откат после неудачного пробного входа | Сторож отката и `sudo` вживую — D-45 |
| T35 | `srv-src/webauthn.rs::es256_and_eddsa_register_and_sign_in`, `::wrong_origin_rp_id_type_and_challenge_are_refused`, `::signature_must_be_by_the_registered_key`, `::counter_must_grow_unless_the_key_keeps_none`, `::presence_always_and_verification_when_required`, `::malformed_and_unsupported_input_is_refused`; `srv/phase3.rs::register_sign_in_and_remove_a_security_key`, `::eddsa_keys_and_strict_registration`, `::user_verification_when_required` | Настоящие ключи и браузеры — вручную (D-43) | Истечение вызова (5 минут) не проверено |
| T36 | `srv/scim.rs::the_scim_token_is_the_owners_to_give_and_take`, `::scim_cannot_take_the_space_over_or_break_it`, `::discovery_documents_say_what_is_supported` | — | Злоупотребление группами (см. T36) — не предотвращается, только видно |
| T37 | `srv/control.rs::access_is_requested_approved_by_somebody_else_and_ends_on_time`, `::requests_are_cancelled_denied_revoked_and_expire`; `srv/client3.rs::approvers_know_it_before_any_request_and_end_grants_early`; `core/tests/team.rs::a_grant_revoked_early_takes_the_certificate_with_it` | `run.sh`: «nobody approves their own request (403)» | D-31 |
| T38 | `ca/krl.rs::empty_krl_is_header_only`, `::serials_are_sorted_and_deduplicated`; `agent/src/krl.rs::accepts_what_the_team_ca_encodes`, `::refuses_garbage_truncation_and_trailing_bytes`, `::a_damaged_section_is_refused_not_half_read`; `agent/src/bundle.rs::a_broken_revocation_list_is_refused`; `agent/src/apply.rs::an_invalid_bundle_still_delivers_its_revocation_list`; `srv/access.rs::revocation_reaches_the_krl` (`ssh-keygen -Q`, если он есть) | `run.sh`: «after the revocation the next login with the still-unexpired certificate fails»; `agent/tests/sshd_e2e.rs::files_written_by_the_agent_work_with_a_real_sshd` (по флагу) | — |
| T39 | — | Вручную: установка по `deploy/single-host/README.md` (`./deploy.sh server status`) | **Нет автоматических проверок** (ни тестов, ни shellcheck в CI) |
| T40 | `srv/ca_leak.rs::revoked_certificates_do_not_keep_the_previous_ca_needed`, `::a_leaked_user_ca_is_retired_at_once`, `::an_emergency_retirement_waits_for_four_eyes`, `::a_leaked_host_ca_is_retired_and_hosts_are_signed_again`, `::a_host_rotation_waits_for_gateways_and_has_them_signed_again`; те же сценарии на PostgreSQL — `srv/pg.rs::pg_ca_leak_flows`; `core/tests/team.rs::a_certificate_of_a_retired_authority_is_replaced_at_the_next_sync`; `srv-src/siem.rs::syslog_message_is_rfc5424` (severity critical); админка — `authorities.test.tsx` | `ca-leak.sh`: «sshd refuses alice's unexpired certificate of the retired CA (… s after the retirement; agent poll 5 s)», «a client that trusts only the retired host CA refuses the server» | Серверы без агента после вывода не проверяются (их готовят заново) |
