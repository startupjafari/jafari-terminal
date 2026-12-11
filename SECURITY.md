# Безопасность / Security

## Как сообщить об уязвимости

Через закрытое сообщение GitHub: вкладка **Security** этого репозитория →
**Report a vulnerability**. Сообщение видят только сопровождающие. Не открывайте обычную задачу
(issue), обсуждение или запрос на слияние с подробностями уязвимости.
<!-- OWNER: e-mail для сообщений, если нужен -->

Касается всего, что собирается из этого репозитория: Jafari Terminal (Desktop и CLI, личный и
командный режим), Team Server, веб-админка, агент, шлюз SSH, удостоверяющий центр и файлы
развёртывания — в последнем выпуске и в ветке `main`.

Напишите компонент и версию (или коммит), что может нарушитель и какой доступ ему нужен для
начала, шаги воспроизведения на тестовой установке и что вы видели. Не присылайте настоящие
токены, пароли, ключи и записи сессий.

Подтверждаем получение в течение нескольких рабочих дней, первую оценку стараемся дать в
течение двух недель; это ориентир небольшой команды, а не обязательство. Исправление выходит
обычным выпуском с записью в `CHANGELOG.md` («Безопасность»); для серьёзных уязвимостей
публикуется GitHub Security Advisory. Просим не раскрывать подробности, пока исправление не
выпущено (или 90 дней, если договориться не удалось).

Подробно — что входит, что нет, раскрытие и добросовестное исследование:
[docs/teams/SECURITY.md §8](docs/teams/SECURITY.md#8-как-сообщить-об-уязвимости).
Внешнего аудита безопасности продукт не проходил (задание на внешний пентест командного
режима — [docs/security/PENTEST_SCOPE.md](docs/security/PENTEST_SCOPE.md)); модель угроз —
[docs/security/THREAT_MODEL.md](docs/security/THREAT_MODEL.md) (Terminal) и
[docs/teams/THREAT_MODEL.md](docs/teams/THREAT_MODEL.md) (командный режим).

## Reporting a vulnerability (English)

Please report privately through GitHub: **Security** tab → **Report a vulnerability**. Do not
open a public issue, discussion or pull request with the details. Include the component and
version (or commit), what an attacker can do and the access they start with, and steps to
reproduce on a test installation. We acknowledge within a few working days and aim for a first
assessment within two weeks (a small team's target, not a guarantee). Please keep the details
private until a fix is released, or for 90 days if we cannot agree on a date. Scope: everything
built from this repository (Terminal desktop and CLI, Team Server, web admin, agent, SSH gateway,
CA, deployment files), latest release and `main`. The product has not had an external security
audit; the scope of the planned team-mode penetration test is in
[docs/security/PENTEST_SCOPE.en.md](docs/security/PENTEST_SCOPE.en.md).
