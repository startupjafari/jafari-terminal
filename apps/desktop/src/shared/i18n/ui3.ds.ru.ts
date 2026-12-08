/**
 * Russian strings of the shared UI primitives (UI refactor v3, Design System agent):
 * search, toolbar overflow, status indicator, value placeholders, error/loading
 * states, split pane and DataTable. Spread into `ru.ts`; `ui3.ds.en.ts` must have the
 * same keys.
 */
export const ui3DsRu = {
  'ui.search.placeholder': 'Поиск',
  'ui.search.clear': 'Очистить поиск',
  'ui.toolbar.more': 'Ещё действия',
  'ui.status.ok': 'В норме',
  'ui.status.warning': 'Предупреждение',
  'ui.status.error': 'Ошибка',
  'ui.status.unknown': 'Нет данных',
  'ui.status.connecting': 'Подключение…',
  'ui.status.stopped': 'Остановлено',
  'ui.value.unknown': 'нет данных',
  'ui.error.title': 'Не удалось загрузить данные',
  'ui.error.details': 'Технические подробности',
  'ui.error.retry': 'Повторить',
  'ui.loading': 'Загрузка…',
  'ui.split.resize': 'Граница панелей: стрелки меняют размер, двойной щелчок — по умолчанию',
  'ui.table.empty': 'Нет данных',
  'ui.table.resetWidths': 'Сбросить ширину колонок',
  'ui.table.resizeHint': 'Потяните, чтобы изменить ширину; двойной щелчок — по содержимому',
  'ui.table.groupToggle': 'Свернуть или развернуть группу',
} as const;
