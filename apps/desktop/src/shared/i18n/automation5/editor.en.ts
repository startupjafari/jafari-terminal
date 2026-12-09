// Automation layout v5: English twin of editor.ru.ts.

import type { auto5EditorRu } from './editor.ru';

export const auto5EditorEn: Record<keyof typeof auto5EditorRu, string> = {
  'auto5.editor.collapseAll': 'Collapse all',
  'auto5.editor.expandAll': 'Expand all',
  'auto5.editor.collapseStep': 'Collapse step',
  'auto5.editor.expandStep': 'Expand step',
  'auto5.editor.groupFields': 'Fields',
  'auto5.editor.groupRun': 'Execution',
  'auto5.editor.groupExpect': 'Result check',
  'auto5.editor.groupOptions': 'Options',
  'auto5.editor.badgeSudo': 'sudo',
  'auto5.editor.badgeWhen': 'condition',
  'auto5.editor.badgeExpect': 'check',
  'auto5.editor.badgeContinue': 'keeps going',
  'auto5.editor.problem': 'needs fixing',
  'auto5.editor.problemMissing': 'Not filled in: {field}',
  'auto5.editor.problemParam': 'Parameter «{param}» is missing or of another type: {field}',
  'auto5.editor.problemsCount': 'Steps to fix: {n}',
  'auto5.editor.summaryParam': 'parameter «{name}»',
  'auto5.editor.noDefault': 'not set',
  'auto5.editor.paramRow': 'Parameter {n}',
} as const;
