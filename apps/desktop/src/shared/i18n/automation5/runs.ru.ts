// Automation layout v5 (ui/automation-v5): strings of the «runs» part, spread into
// automation.ru.ts. The English twin is runs.en.ts.

export const auto5RunsRu = {
  // Diagnostics: what a step found, apart from whether its command ran.
  'auto5.runs.diag.errors': 'найдены ошибки: {n}',
  'auto5.runs.diag.notFound': 'не найден',
  'auto5.runs.diag.notRunning': 'не работает',
  'auto5.runs.diag.notRunningState': 'не работает: {state}',
  'auto5.runs.diag.restarts': 'перезапусков: {n}',
  'auto5.runs.diag.unhealthy': 'healthcheck: unhealthy',
  'auto5.runs.diag.healthStarting': 'healthcheck: запускается',
  'auto5.runs.diag.closed': 'закрыто портов: {n}',
  'auto5.runs.diag.notAllOpen': 'открыты не все порты',
  'auto5.runs.diag.exitCode': 'код выхода {n}',
  'auto5.runs.diag.changes': 'изменений в плане: {n}',
  'auto5.runs.warnings.one': '{n} предупреждение',
  'auto5.runs.warnings.few': '{n} предупреждения',
  'auto5.runs.warnings.many': '{n} предупреждений',
  'auto5.runs.commandDone': 'команда выполнена',
  // A step's details.
  'auto5.runs.output': 'Вывод сервера',
  'auto5.runs.findings': 'Что найдено',
  'auto5.runs.tech': 'Технические подробности',
  'auto5.runs.tech.stepId': 'id шага',
  'auto5.runs.tech.command': 'команда',
  'auto5.runs.tech.resolved': 'команда реестра',
  'auto5.runs.tech.status': 'состояние',
  'auto5.runs.tech.reason': 'причина',
  'auto5.runs.tech.exitCode': 'код выхода',
  'auto5.runs.tech.duration': 'длительность',
  'auto5.runs.ms': '{n} мс',
  // The run and its servers.
  'auto5.runs.started': 'запущен {at}',
  'auto5.runs.steps': 'шаги {done}/{total}',
  'auto5.runs.stepsSum': 'Сумма длительностей шагов на сервере',
  'auto5.runs.noSteps': 'Шагов нет',
  // The history table.
  'auto5.runs.col.result': 'Итог',
  // The launch dialog.
  'auto5.runs.showCommand': 'Показать команду',
  'auto5.runs.hideCommand': 'Скрыть команду',
  'auto5.runs.stepsN': 'шагов: {n}',
  'auto5.runs.sudoCol': 'sudo',
} as const;
