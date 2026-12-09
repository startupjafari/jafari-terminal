import type {
  AutoBinding,
  AutoCommand,
  AutoField,
  AutoParam,
  AutoStep,
} from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { fieldLabel, optionLabel } from './labels';
import { commandOf, formatValue, paramsFor } from './model';

/**
 * Read-only views of the runbook editor's draft (layout v5): what a collapsed step
 * shows in its header and which steps need the user's attention. Nothing here
 * changes the draft — validation stays in Rust; these only point at what it would
 * refuse (an unknown step, a required field left empty, a binding to a parameter
 * that is gone or of another type).
 */

export type StepProblem =
  | { kind: 'unknown' }
  | { kind: 'missing'; field: string }
  | { kind: 'param'; field: string; param: string };

function isBlank(b: AutoBinding | undefined): boolean {
  if (!b) return true;
  if (b.type !== 'value') return false;
  return b.value === '' || (Array.isArray(b.value) && b.value.length === 0);
}

/** Whether the field has no value the step can run with (Rust: required, no default). */
export function fieldMissing(f: AutoField, b: AutoBinding | undefined): boolean {
  return f.required && (f.default === null || f.default === undefined) && isBlank(b);
}

/** Whether the field is bound to a parameter that is gone or does not fit it. */
export function fieldBadParam(
  f: AutoField,
  b: AutoBinding | undefined,
  params: readonly AutoParam[],
): boolean {
  return b?.type === 'param' && !paramsFor(params, f).some((p) => p.name === b.name);
}

export function stepProblems(
  step: AutoStep,
  command: AutoCommand | undefined,
  params: readonly AutoParam[],
): StepProblem[] {
  if (!command) return [{ kind: 'unknown' }];
  const out: StepProblem[] = [];
  for (const f of command.fields) {
    const b = step.fields[f.name];
    if (fieldBadParam(f, b, params) && b?.type === 'param')
      out.push({ kind: 'param', field: f.name, param: b.name });
    else if (fieldMissing(f, b)) out.push({ kind: 'missing', field: f.name });
  }
  return out;
}

export function problemText(p: StepProblem): string {
  switch (p.kind) {
    case 'unknown':
      return t('auto.unknownStep');
    case 'missing':
      return t('auto5.editor.problemMissing', { field: fieldLabel(p.field) });
    case 'param':
      return t('auto5.editor.problemParam', { param: p.param, field: fieldLabel(p.field) });
  }
}

/** Ids of the steps with a problem, for a draft. */
export function problemStepIds(
  steps: readonly AutoStep[],
  catalog: readonly AutoCommand[],
  params: readonly AutoParam[],
): string[] {
  return steps
    .filter((s) => stepProblems(s, commandOf(catalog, s.command), params).length > 0)
    .map((s) => s.id);
}

/** `Служба (юнит): nginx.service · Порты: 80, 443` — the field values of a step in one line. */
export function stepSummary(
  step: AutoStep,
  command: AutoCommand | undefined,
  params: readonly AutoParam[],
): string {
  if (!command) return '';
  const parts = command.fields.map((f) => {
    const b = step.fields[f.name];
    let value: string;
    if (b?.type === 'param') {
      const p = params.find((x) => x.name === b.name);
      value = t('auto5.editor.summaryParam', { name: p?.label || b.name });
    } else {
      const v = b?.type === 'value' ? b.value : f.default;
      value =
        typeof v === 'boolean'
          ? t(v ? 'auto.yes' : 'auto.no')
          : f.kind.type === 'choice' && typeof v === 'string' && v !== ''
            ? optionLabel(v)
            : formatValue(v);
    }
    return `${fieldLabel(f.name)}: ${value === '' ? '—' : value}`;
  });
  if (step.note.trim()) parts.push(step.note.trim());
  return parts.join(' · ');
}
