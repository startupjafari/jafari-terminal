# ADR-0034: Долги объединения волны 1 (stdin, sudo, X.509) и корректность на Windows

- Статус: Accepted
- Дата: 2026-12-08
- Этап: модернизация v0.2, Этап 7e (ТЗ §24, §26, §29; ADR-0023…0029)
- Ветка: `stage/s7e-unify` (от 4195236, `integrate/wave1`)

## Контекст

Этапы 3–6 строили семь агентов параллельно. При слиянии ведущий намеренно оставил
дубли, которые теперь расходятся в поведении и в безопасности:

- **три способа передать данные в stdin** удалённой команды: `RunOptions.input`
  (4a: конфиг `curl --config -`; 6b: SQL, заголовки CI, сообщение коммита),
  `RunOptions.marked_input` (st5: маркер `INPUT_MARKER` + цикл `SKIP_TO_INPUT`) и
  `RemoteEngine::run_with_input(.., &[&SecretString])` (4b: пароли хранилищ ключей
  строками для `read -r`);
- **пять выборов sudo**: enum `stream::SudoInput` + `features/server/sudo.ts` (3a),
  `system::SudoParam` (TS `SystemSudo`) + переключатель и запрос на каждую операцию (3b),
  `sudo_choice::SudoChoice` + `SudoControl.tsx` (4b), структура `sysadmin::SudoInput`
  (TS `SysadminSudoInput`, другой формат) + свой переключатель (st5), флажок «через sudo
  без пароля» в портах (4a, `sudo: bool`);
- **две библиотеки X.509**: `x509-parser` (4a, проверка TLS) и `x509-cert` (4b,
  менеджер сертификатов);
- нестабильности на Windows и Linux: сканер портов называет закрытый порт «timeout»,
  флейки `jafari-sftp::connection_drop_then_retry_on_new_session` и
  `jafari-pty` `closing_cmd_with_a_child_20_times_leaves_nothing` (Windows); ветка
  `origin/fix/ci-pty-sftp` (99e6fb3) не слита.

## Решение

### 1. Один API для stdin: `RunOptions.stdin: Option<StdinInput>` (`remote/stdin.rs`)

Что уходит в stdin канала, всегда в этом порядке:

1. строка пароля sudo — если вызов идёт через `sudo -S`;
2. строка `INPUT_MARKER` (`@@jafari-terminal-input@@`);
3. полезная нагрузка `StdinInput`: `StdinInput::text(..)` (конфиг curl, SQL, crontab,
   строки `chpasswd`, сообщение коммита) или `StdinInput::lines(&[&SecretString])`
   (секреты по одному в строке для `IFS= read -r`; перевод строки/NUL в секрете —
   отказ, иначе строки сдвинутся).

Скрипт, который уходит по сети, движок сам начинает с `SKIP_TO_INPUT` — цикла
`while IFS= read -r jt_l; do [ "$jt_l" = '@@…@@' ] && break; done;`. `read` из канала
читает по байту (POSIX), поэтому всё после маркера остаётся команде целиком.
Вызывающий код больше не пишет ни маркер, ни цикл (их убрали из `users.rs` и
`sched.rs`), а превью подтверждения и журнал аудита строятся из исходного скрипта —
без служебного цикла.

**Почему «сырой» вариант (`input`: пароль, потом данные) был небезопасен с
`Sudo::Password`.** `sudo -S` читает строку пароля, только если спрашивает его. Не
спрашивает он при действующем билете (`timestamp_timeout`; без TTY билет общий для
каналов одного соединения привязан к родительскому процессу), при правиле `NOPASSWD` и при входе
под root. Тогда строка пароля достаётся команде: `curl --config -` получил бы её
первой строкой конфига (и вывел бы в ошибке), `psql` — первой строкой SQL, а в 4b
`read -r JT_PASS` положил бы пароль sudo в пароль хранилища ключей (экспорт PKCS#12
оказался бы защищён паролем sudo). В текущем коде 4a/6b ни разу не вызывали `input`
вместе с sudo, поэтому дыра была латентной; у 4b она была реальной (сертификаты
вызываются с выбранным sudo). Тест `without_the_marker_the_password_would_leak`
фиксирует это поведение через настоящий `sh`.

Дополнительно: маркер и цикл отправляются **при любом `Sudo::Password`, даже без
данных** — команда видит пустой stdin вместо возможного пароля (раньше
непрочитанный пароль оставался в stdin любой команды, которая его читает). Это же
сделано в потоковом движке 3a (`stream.rs`).

Проверка пароля sudo до запуска (`stdin::check_sudo`, вызывается движком, потоками и
`SudoChoice::options`): пустой, с переводом строки/NUL или равный маркеру — ошибка
`validation.invalid`. Буфер stdin — `SecretString` (`Zeroizing<String>`), размер
вычисляется заранее (одна аллокация — нет копий при росте), стирается сразу после
отправки.

Оставшийся риск (записан, не устраняется): при **неверном** пароле `sudo -S` делает до
`passwd_tries` попыток и читает следующие строки stdin как пароли — маркер и начало
данных попадают к sudo/PAM на самом сервере (не в журнал, не к третьим лицам),
команда не выполняется, UI получает `remote.sudo_denied`.

Миграция: `net/curl.rs`, `git/ci.rs`, `git/mod.rs` (`run_opts`), `db/mod.rs` →
`StdinInput::text`; `certs/mod.rs` (5 вызовов `run_with_input`) → `opts_with(..)` +
`StdinInput::lines`; `sysadmin::with_input` → `StdinInput::text`.
`run_with_input`, `RunOptions.input`, `RunOptions.marked_input`, `sysadmin::SKIP_TO_INPUT`
удалены; `INPUT_MARKER` и `StdinInput` реэкспортированы из `remote`.

### 2. Один выбор sudo

**Rust:** единственный тип — `remote::sudo_choice::SudoChoice`
(`{ mode: 'none' | 'nonInteractive' | 'password', password }`, TS `SudoChoice`).
Удалены `stream::SudoInput`, `system::SudoParam`, `sysadmin::SudoInput` + `SudoMode`;
`system` и `sysadmin` реэкспортируют `SudoChoice`, поэтому их внутренние `use`
почти не менялись. Формат провода у 3a/3b/4b был одинаковым; st5 слал
`{ mode, password: null }` — теперь как все. `SudoChoice::options(confirmed)` —
общий способ получить `RunOptions` с ранней проверкой пароля; `is_sudo()` — «через
sudo ли вызов». IPC-параметры сохранили имена (`sudo`, у st5 — `sudoInput`),
поменялся только тип. `net_ports` вместо `sudo: bool` принимает `Option<SudoChoice>`.

**TS:** один модуль `features/server/sudo/` (`sudo.ts` + `SudoControl.tsx` + `index.ts`,
старый `features/server/sudo.ts` удалён; импорты `'../sudo'` у 3a продолжают работать
через `index.ts`):

- `useSudoStore` — один выбор **на подключение**, общий для всех разделов;
- `useSudo(sessionId)` → `SudoState` (интерфейс 4b сохранён: разделы 4b не менялись) +
  `key` для перезагрузки списков; `useSudoChoice`, `getSudoChoice` (для сторов, как
  `logs/store.ts`), `forgetSudoPassword`, `toChoice`, `sudoModes`;
- `SudoControl` — один контрол: выбор режима + поле пароля; показываются только режимы,
  которые сервер поддерживает (ТЗ §25: `passwordless` → без пароля; `password` → с
  паролем; root → надпись «Вход под root»; нет sudo → выключен).

**Поведение (одно для всех):** по умолчанию — без sudo (ТЗ §26). Пароль живёт в памяти
процесса UI, пока открыта сессия (стор очищается при закрытии сессии), не
сохраняется, не логируется, уходит на сервер только в stdin конкретного вызова.
Выбор «на сессию», а не «на вызов»: у 3a, 3b и st5 он уже был на подключение, а
запрос пароля на каждое действие в двадцати разделах — это привычка нажимать «ОК»
не глядя, что хуже для безопасности. Смена режима стирает пароль. Пароль
применяется по Enter или при уходе из поля, а не на каждую букву: иначе
недопечатанный пароль уходил бы в sudo (неудачная попытка в `auth.log` сервера на
каждое нажатие — так было у 4b и st5). Пароль, который sudo отверг
(`remote.sudo_denied`), сразу забывается (`ipc/api.ts::onIpcError` → `forgetSudoPassword`):
иначе опрашивающие разделы повторяли бы неверный пароль на каждом цикле, а
`pam_faillock` после нескольких неудач блокирует учётную запись.

Миграция разделов, правки маленькие и локальные:

- 3a: `docker/shared.tsx` — `SudoPicker` стал обёрткой `SudoControl`, диалог пароля
  удалён; `DockerSection`/`SourcePicker` — `useSudoChoice`; `logs/store.ts` —
  `getSudoChoice`; тип `SudoInput` → `SudoChoice` в `docker/*`, `logs/api.ts`.
- 3b: `system/runner.tsx` — `SudoSwitch` стал обёрткой `SudoControl` (разделы не
  менялись); запрос в диалоге остался для двух случаев — выбран «с паролем», но
  пароль не введён, и «повторить с sudo» после отказа по правам; ответ становится
  выбором сессии (виден в панели, его можно снять).
- 4a: `NetPortsView` — флажок заменён общим контролом, `netApi.ports(.., SudoChoice)`.
- 4b: без изменений в разделах (интерфейс `useSudo`/`SudoControl` сохранён).
- st5: `sysadmin/common.tsx` — свой стор и переключатель удалены, `useServer` и
  `SudoControl` берут общий выбор.

Сознательно не тронуто: `k8s` `K8sTarget.sudo: bool` — это настройка цели (root-only
kubeconfig, k3s), которая также подставляет `sudo` в интерактивную строку
`kubectl exec -it`, набираемую в терминале; пароля там быть не может.

### 3. Одна библиотека X.509: `x509-cert`

| | `x509-parser` 0.18 (4a) | `x509-cert` 0.3 (4b) |
|---|---|---|
| Лицензия | MIT/Apache-2.0 | Apache-2.0/MIT |
| Advisories (RustSec, локальная база) | нет | нет |
| Свои зависимости | asn1-rs (+derive, +impl), der-parser, oid-registry, nom, minimal-lexical, rusticata-macros, synstructure, time, data-encoding, lazy_static | der, spki, const-oid — уже в дереве (russh, RustCrypto) |
| Возможности, которые нужны | имена OID, размер ключа, SAN | всё нужное уже реализовано в `certs::x509` (SAN, ключ и биты, кривая, KU/EKU, ГОСТ OID, отпечатки, PEM) |

Выбран `x509-cert`: тот же автор, что и остальной крипто-стек проекта (RustCrypto),
нет `nom`/`asn1-rs`, а разбор у 4b полнее. `net/tls.rs::cert_info` теперь вызывает
`certs::x509::parse_der` и переводит результат в прежнюю форму `NetCertInfo`
(TS-тип не изменился; даты — секунды, как раньше). Отличия в тексте: субъект/издатель —
в RFC 4514 (`CN=…,O=…`), серийный номер — в верхнем регистре. `x509-parser` удалён
из `jafari-core/Cargo.toml`; из `Cargo.lock` ушли 10 крейтов.

### 4. Windows и не-POSIX на локальной стороне

**(a) Сканер портов.** Windows не сообщает об отказе (RST) сразу: повторяет SYN ещё
дважды с интервалом ~0,5 с, даже на loopback, и возвращает `WSAECONNREFUSED` через ~2 с.
При таймауте пользователя 200–2000 мс закрытый порт выходил «timeout». Теперь
(`net/local.rs`): на Windows соединение ждёт не меньше `WINDOWS_REFUSAL_WINDOW` (2,5 с);
отказ распознаётся по `ErrorKind::ConnectionRefused` и по кодам Windows `10061`
(`WSAECONNREFUSED`) и `1225` (`ERROR_CONNECTION_REFUSED`), тайм-аут — также по `10060`.
Цена: реально фильтруемые порты на Windows ждут 2,5 с (64 параллельно). Альтернатива
через `SIO_TCP_INITIAL_RTO`/`TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS` отвергнута: она
отключает и повтор потерянного SYN (ложные «timeout» на плохих каналах) и не
проверяема без Windows. Тесты: `windows_waits_out_its_syn_retries`,
`port_states_by_error` (коды Windows по номеру — проверяются и на Linux),
`scans_open_and_closed_ports_here` с таймаутом 300 мс вместо 5 с.

**(b) Ветка `origin/fix/ci-pty-sftp` (99e6fb3) — что взято:**

- *PTY на Windows (job object)* — взято с изменениями. Оболочка сразу после запуска
  (до любого ввода) помещается в job с `KILL_ON_JOB_CLOSE`, поэтому всё, что она
  запустит (`ping -t`), завершается вместе с терминалом: job закрывается при `kill()`
  (как группа процессов на Unix) и при освобождении PTY. Отличия от 99e6fb3: если
  job создать не удалось, терминал всё равно запускается (предупреждение в журнал), а не
  падает с ошибкой «could not contain shell process tree»; добавлен
  `JOB_OBJECT_LIMIT_BREAKAWAY_OK` (программа, явно выходящая из job через
  `CREATE_BREAKAWAY_FROM_JOB`, может пережить вкладку). Следствие, которое нужно
  принять осознанно: GUI-программы, запущенные из вкладки через `start`, закрываются
  вместе с ней (в отличие от Windows Terminal). Точнее было бы завершать только
  процессы, подключённые к псевдоконсоли (`GetConsoleProcessList` через
  процесс-помощник, как в node-pty) — отложено.
- *SFTP: первый отчёт о прогрессе сразу* (`last: Option<Instant>`) — взято (переписано
  под текущий `queue.rs` с докачкой): первый блок сообщается немедленно, дальше не
  чаще `PROGRESS_EVERY`.
- *Тест отмены* `cancel_leaves_no_partial_files_and_retry_completes` — взят: 2 МиБ,
  отмена из колбэка прогресса самой передачи — детерминированно.
- *Указанный флейк* `connection_drop_then_retry_on_new_session` в 99e6fb3 не
  исправлялся. Причина нестабильности — гонка: тест ждал 2 МиБ опросом, затем
  запускал `docker restart`; на быстром loopback 96 МиБ успевали уйти за время
  запуска docker CLI и остановки контейнера, передача завершалась `Done` вместо
  `Failed`. Теперь перезапуск выполняется синхронно из колбэка прогресса самой
  передачи (он вызывается на её же задаче): передача физически не может завершиться,
  пока сервер не упал; результат `docker restart` проверяется в теле теста.
- *pin-project-lite 0.2.18 → 0.2.19* — см. «Проверки» (0.2.18 отозван — yanked).

**(c) Прочие POSIX-допущения на локальной стороне.** Проверено: `std::os::unix` во
всём новом коде под `#[cfg(unix)]`; тесты с `sh` — под `#[cfg(unix)]`; `/tmp` только в
`cfg(unix)`-тестах; локальные пути проверяются `Path::is_absolute` (Windows-пути
проходят), HTTP-клиент принимает и POSIX, и Windows-пути; сетевые утилиты уже
выбирают `ping -n`/`tracert` на Windows; CSV пишется с CRLF; `jsonstore` и журнал
аудита пишут через `rename` (на Windows заменяет существующий файл). Найдено и
исправлено одно: имя файла, предлагаемое диалогом сохранения, строилось из имени
файла на сервере или сертификата и могло содержать `: * ? " < > |` или быть
`CON`/`NUL` — Windows такой диалог не открывает. `ipc/dialog.ts::saveFile` теперь
пропускает предложенное имя через `safeFileName` (путь с папкой не трогается), это
покрывает все вызовы (сертификаты, межсетевой экран, журналы, БД, сниппеты).

## Статус по пунктам задачи

| Пункт | Статус |
|---|---|
| Один API stdin, миграция всех вызовов, обнуление буферов, тесты sudo+input | ✅ |
| Вывод про безопасность «сырого» варианта с `Sudo::Password` | ✅ (небезопасен, см. §1) |
| Один тип sudo в Rust + один в TS + один контрол с одним поведением | ✅ (k8s-цель — сознательное исключение) |
| Одна библиотека X.509, удаление второй, TS-типы стабильны | ✅ (`x509-cert`; `NetCertInfo` без изменений формы) |
| Windows: классификация отказа в сканере портов + тест | ✅ (логика проверена на Linux; поведение на Windows — на CI) |
| Флейки SFTP / PTY, оценка 99e6fb3 | ✅ (SFTP и PTY — переписано; прогон фикстуры OpenSSH и Windows CI — за ведущим) |
| Прочие POSIX-допущения | ✅ (одно найдено и исправлено) |
| `cargo deny` licenses/bans/sources | ✅ |

## Проверки

Только проверки по модулям (решение владельца), Linux (WSL2), 4 ядра:

- `cargo test -p jafari-core --lib remote::` — **702 passed**, 0 failed, 6 ignored
  (новые: 8 в `remote/stdin.rs`, из них 4 через настоящий `sh` — все сочетания
  «sudo спросил / не спросил пароль» × «с данными / без», секреты для `read -r`,
  утечка без маркера; 1 в `sudo_choice.rs`; 2 в `net/local.rs`; расширен тест
  `net/tls.rs`). Перенесены, а не потеряны: тесты цикла пропуска из `sysadmin`,
  формат провода `SudoParam`/`SudoInput`.
- `cargo test -p jafari-sftp -p jafari-pty --lib` — 31 + 9 passed.
- `cargo test -p jafari-terminal-desktop --lib` — 71 passed (контракт IPC;
  `commands.ts`/`index.ts` совпали с правкой).
- `cargo clippy -p jafari-core -p jafari-sftp -p jafari-pty --lib --tests -D warnings` —
  чисто; `cargo clippy -p jafari-terminal-desktop --lib -D warnings` — чисто.
- Кросс-проверка под Windows без Windows: `cargo check` и `cargo clippy -p jafari-pty
  --lib --tests --target x86_64-pc-windows-gnu -D warnings` — чисто (job object
  компилируется против windows-sys 0.61). `jafari-core` под Windows так не
  собрать (нужен C-кросс-компилятор для aws-lc-sys) — его Windows-ветки сделаны
  платформенно-независимыми (`cfg!(windows)` + параметр) и проверены на Linux.
- Фронтенд: `tsc -b` — чисто; eslint и prettier на 32 изменённых файлах — чисто;
  `vitest run` по `features/server/{sudo,docker,logs,system,sysadmin,net,certs,firewall}`
  и `ipc` — 18 файлов, 127 тестов + повторно sudo/ipc/system/docker — все зелёные.
- `cargo deny --offline check licenses bans sources` — **ok** (после удаления
  `x509-parser`). `cargo deny check advisories` (свежая база): `pin-project-lite 0.2.18`
  был отозван (yanked) — поднят до 0.2.19, как в 99e6fb3; остаются
  **RUSTSEC-2026-0649 и RUSTSEC-2026-0650** в `serde_json 1.0.154` (решение —
  `cargo update -p serde_json` до ≥ 1.0.157). Это не связано с данным этапом и
  затрагивает всё дерево — оставлено ведущему.
- Интеграционные тесты `jafari-sftp/tests/openssh_sftp.rs` и `jafari-core/tests/*`
  компилируются (clippy `--tests`), но не запускались (нужна фикстура OpenSSH).

Полный набор (`cargo test --workspace`, clippy по workspace, весь vitest, e2e,
OpenSSH-фикстура, Windows CI) — **не прогонялось — будет вручную после мержа**.

## Отложено

- Завершение на Windows только процессов, подключённых к псевдоконсоли (как node-pty
  `GetConsoleProcessList`), вместо job object для всего дерева.
- Сброс пароля после `remote.sudo_denied` в **потоках** журналов (ошибка приходит
  событием канала, а не ответом `call`); для обычных вызовов сброс работает.
- Проверка поведения сканера портов и job object на реальной Windows — нужна машина
  с Windows (CI ведущего).

## Последствия

- Новый код передаёт данные в stdin только через `RunOptions.stdin`; писать маркер или
  цикл пропуска самому не нужно и нельзя (двойной цикл съел бы данные).
- Новые разделы берут `useSudo(sessionId)` + `<SudoControl sudo={…} />` и
  `SudoChoice` в IPC.
- Для веток волны 2, которые используют удалённые имена (`SudoParam`, `SudoInput`,
  `SysadminSudoInput`, `SystemSudo`, `RunOptions.input`, `marked_input`,
  `run_with_input`), при слиянии нужна механическая замена на новые.
