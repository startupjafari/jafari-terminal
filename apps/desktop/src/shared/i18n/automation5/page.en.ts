// Automation layout v5: English twin of page.ru.ts.

import type { auto5PageRu } from './page.ru';

export const auto5PageEn: Record<keyof typeof auto5PageRu, string> = {
  'auto5.page.col.lastAt': 'Run at',
  'auto5.page.summary': 'Runbook summary',
  'auto5.page.fact.steps': 'Steps',
  'auto5.page.fact.params': 'Parameters',
  'auto5.page.fact.order': 'Order',
  'auto5.page.fact.updated': 'Changed',
  'auto5.page.runs': 'Runs of this runbook',
  'auto5.page.allRuns': 'All runs',
  'auto5.page.noParams': 'No parameters: every value is set in the steps',
  'auto5.page.paramDefault': 'default {value}',
  'auto5.page.boundParam': 'Parameter «{name}»: the value is asked for at run time',
  'auto5.page.whenFact': 'if the previous step has {check}',
  'auto5.page.expectCheck': 'expect: {check}',
};
