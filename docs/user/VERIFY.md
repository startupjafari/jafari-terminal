# Проверка скачанных файлов

В каждом выпуске (начиная с 1.0.0) на странице релиза лежат:

- `SHA256SUMS.txt` — контрольные суммы SHA-256 **всех** файлов выпуска: установщиков,
  подписей обновлений (`*.sig`), `latest.json`, пакетов агента командного режима, SBOM образов;
- `SHA256SUMS.txt.sigstore.json` — подпись этого списка.

Подпись ставит сама сборка выпуска (workflow `release.yml` этого репозитория на теге версии)
без постоянного ключа — cosign «keyless» (Sigstore): GitHub выдаёт сборке короткий
сертификат на имя workflow и тега, а запись о подписи попадает в публичный журнал Rekor.
Ключа, который можно украсть, нет; подделать подпись можно, только запустив сборку в этом
репозитории.

Подпись не заменяет подпись ОС: установщики Windows не подписаны Authenticode, и SmartScreen
всё равно предупредит ([INSTALLATION](INSTALLATION.md)). Обновления внутри приложения
подписаны отдельным ключом обновлений и проверяются приложением само (ничего делать не нужно).

## 1. Подпись списка

Нужен [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) 3.x (Linux,
Windows, macOS). Скачайте `SHA256SUMS.txt` и `SHA256SUMS.txt.sigstore.json` рядом с файлами
и подставьте версию:

```bash
cosign verify-blob SHA256SUMS.txt \
  --bundle SHA256SUMS.txt.sigstore.json \
  --certificate-identity https://github.com/startupjafari/jafari-terminal/.github/workflows/release.yml@refs/tags/v1.0.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Ответ `Verified OK` — список сделан сборкой выпуска `v1.0.0` этого репозитория. Любой другой
ответ — файлам не доверяйте.

## 2. Контрольные суммы

Linux:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

Каждый скачанный файл должен дать `OK` (`--ignore-missing` пропускает файлы, которые вы не
скачивали).

Windows (PowerShell, в папке со скачанными файлами): каждая строка первой команды должна
слово в слово найтись в `SHA256SUMS.txt`:

```powershell
Get-FileHash .\*.exe, .\*.msi -Algorithm SHA256 |
  ForEach-Object { "$($_.Hash.ToLower())  $(Split-Path $_.Path -Leaf)" }
Get-Content .\SHA256SUMS.txt
```

## 3. Образы Team Server и шлюза

Образы в GHCR подписаны так же (cosign keyless) и несут аттестации происхождения сборки и
SBOM. Команды проверки — в [руководстве администратора](../teams/ADMIN_GUIDE.md), §3.
