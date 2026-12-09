// Automation layout v5: English twin of common.ru.ts.

import type { auto5CommonRu } from './common.ru';

export const auto5CommonEn: Record<keyof typeof auto5CommonRu, string> = {
  'auto5.common.badge.sudo': 'sudo',
  'auto5.common.badge.when': 'condition',
  'auto5.common.badge.expect': 'check',
  'auto5.common.badge.continue': 'keeps going',
  'auto5.common.whenFact': 'if the previous step has {check}',
  'auto5.common.expectCheck': 'expect: {check}',
  'auto5.common.closeRun': 'Close the run results',
  'auto5.common.runsLoadFailed': 'Could not load the run history',
};
