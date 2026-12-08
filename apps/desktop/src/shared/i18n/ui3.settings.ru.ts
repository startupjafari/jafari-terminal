// Settings window strings added by the UI refactor v3 (ТЗ §33), spread into ru.ts.
// The rest of the Settings window still has its Russian text inline.

export const ui3SettingsRu = {
  'settings.search.label': 'Поиск по настройкам',
  'settings.search.placeholder': 'Поиск настроек',
  'settings.search.clear': 'Очистить поиск',
  'settings.search.results': 'Найденные настройки',
  'settings.search.empty': 'Ничего не найдено по запросу «{q}»',
  'settings.search.emptyHint':
    'Ищутся названия и описания настроек — попробуйте другое слово, например «шрифт» или «пароль»',
  'settings.save.saving': 'Сохранение…',
  'settings.save.saved': 'Сохранено',
  'settings.save.failed': 'Настройка не сохранена',
  'settings.problem.open': 'Показать ошибку',
  'settings.problem.details': 'Подробности',
  'settings.problem.code': 'Код ошибки: {code}',
  'settings.problem.retry': 'Повторить',
  'settings.problem.copy': 'Копировать',
  'settings.problem.copied': 'Скопировано',
  'settings.problem.dismiss': 'Скрыть',
  'settings.logs.loadFailed': 'Не удалось получить список журналов',
  'settings.logs.deleteFailed': 'Не удалось удалить журнал',
  'settings.logs.retry': 'Повторить',
  'settings.knownHosts.loadFailed': 'Не удалось загрузить доверенные ключи',
  'settings.knownHosts.deleteFailed': 'Не удалось удалить ключ',
  'settings.secrets.loadFailed': 'Не удалось узнать состояние хранилищ паролей',
  'settings.secrets.lockFailed': 'Не удалось заблокировать хранилище',
  'settings.preview.terminal': 'Предпросмотр',
  'settings.preview.terminalNote':
    'Образец, а не настоящая сессия: шрифт, размер, курсор и палитра терминала в текущей теме',
  // ── wave C: button hierarchy ──
  'settings.hotkeys.unbind': 'Убрать сочетание: {action}',
} as const;
