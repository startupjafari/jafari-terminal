// UI-рефакторинг v3, агент Modules. Разворачивается в ru.ts одним блоком.

export const ui3ModulesRu = {
  'ui3.modules.common.clearFilter': 'Сбросить фильтр',
  'ui3.modules.servers.noMatch': 'Нет серверов по запросу «{query}»',
  'ui3.modules.servers.favoritesEmpty': 'В избранном пусто',
  'ui3.modules.servers.favoritesEmptyHint':
    'Отметьте сервер звёздочкой: контекстное меню → «В избранное».',
  'ui3.modules.servers.groupEmpty': 'В этой группе нет серверов',
  'ui3.modules.servers.groupEmptyHint':
    'Перетащите сюда сервер в боковой панели или добавьте новый.',
  'ui3.modules.servers.addServer': 'Добавить сервер',
  'ui3.modules.auto.col.runbook': 'Сценарий',
  'ui3.modules.auto.col.status': 'Состояние',
  'ui3.modules.auto.col.servers': 'Серверы',
  'ui3.modules.auto.col.started': 'Запущен',
  'ui3.modules.auto.col.duration': 'Длительность',
  'ui3.modules.auto.col.result': 'Успех / ошибки',
  'ui3.modules.auto.col.steps': 'Шагов',
  'ui3.modules.auto.neverRun': 'Ещё не запускался',
  'ui3.modules.auto.resizeList': 'Ширина списка сценариев',
  'ui3.modules.auto.resizeRuns': 'Высота таблицы запусков',
  'ui3.modules.auto.runbooksToolbar': 'Сценарии: поиск',
  'ui3.modules.auto.runsToolbar': 'История запусков: поиск',
  'ui3.modules.auto.filterRunbooks': 'Фильтр сценариев',
  'ui3.modules.auto.filterRuns': 'Фильтр запусков',
  'ui3.modules.auto.runbookToolbar': 'Действия сценария «{name}»',
  'ui3.modules.auto.noRunbooksHereHint':
    'Создайте сценарий на странице «Автоматизация» или сохраните действие модуля как шаг.',
  'ui3.modules.tunnels.add': 'Добавить туннель',
  'ui3.modules.tunnels.actions': 'Действия туннеля «{name}»',
  'ui3.modules.tunnels.failed': 'Туннель остановился с ошибкой',
  'ui3.modules.k8s.toolbar': 'Кластер: контекст, пространство имён, sudo',
  'ui3.modules.k8s.listToolbar': '{kind}: поиск и обновление',
} as const;
