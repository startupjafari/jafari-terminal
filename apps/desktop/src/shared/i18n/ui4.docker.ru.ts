// Унификация UI v4, агент «docker». Разворачивается в ru.ts одним блоком.

export const ui4DockerRu = {
  'ui4.docker.resetFilter': 'Сбросить фильтр',
  'ui4.docker.noMatchHint': 'Под поиск и фильтры не подходит ни одна строка.',
  'ui4.docker.err.missing': 'Docker не установлен на сервере',
  'ui4.docker.err.missingHint':
    'Команда docker не найдена. Установите Docker Engine или проверьте PATH пользователя.',
  'ui4.docker.err.daemonDown': 'Демон Docker не запущен',
  'ui4.docker.err.daemonDownHint':
    'Клиент docker есть, но служба не отвечает. Запустите её (systemctl start docker) и повторите.',
  'ui4.docker.err.composeMissing': 'Docker Compose v2 не установлен',
  'ui4.docker.err.composeMissingHint':
    'Команда docker compose недоступна: установите плагин Compose v2.',
  'ui4.docker.err.permission': 'Нет доступа к Docker',
  'ui4.docker.cl.analyzing': 'Анализ: что удалит каждая очистка…',
};
