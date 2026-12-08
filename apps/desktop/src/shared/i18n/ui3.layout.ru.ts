// UI-рефакторинг v3, агент Layout (ТЗ §5–§9): оболочка окна, боковая панель,
// вкладки, навигация подключения, строка состояния. Разворачивается в ru.ts
// одним блоком.

export const ui3LayoutRu = {
  'ui3.layout.sidebar.search': 'Поиск',
  'ui3.layout.sidebar.searchLabel': 'Поиск серверов, групп и туннелей',
  'ui3.layout.tabs.scrollStart': 'Прокрутить вкладки влево',
  'ui3.layout.tabs.scrollEnd': 'Прокрутить вкладки вправо',
  'ui3.layout.tabs.all': 'Все вкладки ({count})',
  'ui3.layout.tabs.current': 'открыта',
  'ui3.layout.nav.open': 'открыт',
  'ui3.layout.nav.hidden': 'Скрытые с панели',
  'ui3.layout.nav.openSection': 'Открыть',
  'ui3.layout.nav.pin': 'Закрепить на панели',
  'ui3.layout.nav.unpin': 'Открепить',
  'ui3.layout.nav.hide': 'Скрыть с панели',
  'ui3.layout.nav.pinned': 'Закреплён на панели',
  'ui3.layout.nav.pinLabel': 'Закрепить',
  'ui3.layout.section.crashed': 'Раздел «{name}» столкнулся с ошибкой',
  'ui3.layout.section.crashedHint':
    'Терминал, подключение и другие разделы продолжают работать. Подробности записаны в журнал приложения.',
  'ui3.layout.section.reopen': 'Открыть раздел заново',
} as const;
