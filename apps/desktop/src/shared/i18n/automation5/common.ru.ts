// Automation layout v5 (ui/automation-v5): strings of the «common» part, spread into
// automation.ru.ts. The English twin is common.en.ts.

export const auto5CommonRu = {
  // Step badges (stepBadges.tsx): the editor, the runbook's steps, the launch preview.
  'auto5.common.badge.sudo': 'sudo',
  'auto5.common.badge.when': 'условие',
  'auto5.common.badge.expect': 'проверка',
  'auto5.common.badge.continue': 'не прерывать',
  'auto5.common.whenFact': 'если у предыдущего шага {check}',
  'auto5.common.expectCheck': 'ожидать: {check}',
  // The selected run's details and the history.
  'auto5.common.closeRun': 'Закрыть результаты запуска',
  'auto5.common.runsLoadFailed': 'Не удалось загрузить историю запусков',
} as const;
