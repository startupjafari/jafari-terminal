import { useId, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Trash2,
} from 'lucide-react';
import type {
  AutoBinding,
  AutoCommand,
  AutoParam,
  AutoRunbookInput,
  AutoStep,
  AutoWhen,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Field, TextInput } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { Textarea } from '../../shared/ui/textarea';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import {
  AddStepPicker,
  ConditionGrid,
  EditorGroup,
  EditorRow,
  EditorSection,
  ParamsEditor,
} from './editorParts';
import {
  fieldBadParam,
  fieldMissing,
  problemStepIds,
  problemText,
  stepProblems,
  stepSummary,
} from './editorModel';
import { codeLabel, commandLabel, dangerLabel, fieldLabel, moduleLabel } from './labels';
import { commandOf, newStep, paramsFor } from './model';
import { FactCheckEditor, ValueInput, fieldInputKind } from './parts';

/**
 * The runbook editor (ADR-0032): name, parameters asked at run time, and
 * steps picked from the catalog — each field fixed or bound to a parameter,
 * plus sudo, a condition on the previous step, an expectation on its own
 * result and «continue on failure». Rust validates on save.
 *
 * Layout v5: a fill component — its own scrolling body and a fixed footer
 * (Отмена / Сохранить). Steps collapse to one header line with a summary; new
 * steps and steps that need fixing are open. Collapsing is view state only: the
 * draft sent to `onSave` is the same whatever is open.
 */
export function RunbookEditor({
  catalog,
  initial,
  onSave,
  onCancel,
}: {
  catalog: readonly AutoCommand[];
  initial: AutoRunbookInput;
  onSave: (input: AutoRunbookInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<AutoRunbookInput>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  // Open steps by id: a lone step and the ones that need fixing start open.
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        initial.steps.length === 1
          ? [initial.steps[0]!.id]
          : problemStepIds(initial.steps, catalog, initial.params),
      ),
  );

  const toggle = (id: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const openMore = (ids: readonly string[]) => {
    if (ids.length > 0) setOpen((o) => new Set([...o, ...ids]));
  };

  const set = (patch: Partial<AutoRunbookInput>) => setDraft((d) => ({ ...d, ...patch }));
  const setParams = (params: AutoParam[]) => {
    // A step whose parameter went away (or changed type) opens to show it.
    const before = new Set(problemStepIds(draft.steps, catalog, draft.params));
    openMore(problemStepIds(draft.steps, catalog, params).filter((id) => !before.has(id)));
    set({ params });
  };
  const setStep = (i: number, patch: Partial<AutoStep>) =>
    setDraft((d) => ({ ...d, steps: d.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const moveStep = (i: number, delta: -1 | 1) =>
    setDraft((d) => {
      const steps = [...d.steps];
      const j = i + delta;
      if (j < 0 || j >= steps.length) return d;
      [steps[i], steps[j]] = [steps[j]!, steps[i]!];
      // The new first step has no previous one.
      if (steps[0]) steps[0] = { ...steps[0], when: { type: 'always' } };
      return { ...d, steps };
    });
  const removeStep = (i: number) =>
    setDraft((d) => {
      const steps = d.steps.filter((_, j) => j !== i);
      if (steps[0]) steps[0] = { ...steps[0], when: { type: 'always' } };
      return { ...d, steps };
    });
  const addStep = () => {
    if (!adding) return;
    const step = newStep(adding);
    setDraft((d) => ({ ...d, steps: [...d.steps, step] }));
    openMore([step.id]);
    setAdding('');
  };

  const problems = problemStepIds(draft.steps, catalog, draft.params);
  const anyOpen = draft.steps.some((s) => open.has(s.id));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(draft);
    } catch (e) {
      const err = toIpcError(e);
      setError(codeLabel(err.code) ?? describeError(e));
      openMore(problems);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="@container/rbedit flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-(--panel-pad)">
        {/* Name | servers at once (+ its hint), description under the name. */}
        <div className="grid min-w-0 gap-3 @2xl/rbedit:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Field label={t('auto.name')}>
            {(id) => (
              <TextInput
                id={id}
                data-autofocus
                value={draft.name}
                maxLength={100}
                onChange={(e) => set({ name: e.target.value })}
              />
            )}
          </Field>
          <Field
            label={t('auto.parallel')}
            hint={t('auto.parallelHint')}
            className="@2xl/rbedit:row-span-2"
          >
            {(id) => (
              <Choice
                id={id}
                value={String(draft.parallel)}
                onChange={(v) => set({ parallel: Number(v) })}
                options={[1, 2, 3, 4].map((n) => ({
                  value: String(n),
                  label: n === 1 ? t('auto.sequential') : t('auto.parallelN', { n }),
                }))}
                className="w-full"
              />
            )}
          </Field>
          <Field label={t('auto.description')}>
            {(id) => (
              <Textarea
                id={id}
                rows={2}
                value={draft.description}
                onChange={(e) => set({ description: e.target.value })}
              />
            )}
          </Field>
        </div>

        <ParamsEditor params={draft.params} onChange={setParams} />

        <EditorSection
          title={t('auto.steps')}
          count={draft.steps.length}
          actions={
            draft.steps.length > 1 ? (
              <Button
                variant="ghost"
                icon={
                  anyOpen ? (
                    <ChevronsDownUp className="size-(--icon)" />
                  ) : (
                    <ChevronsUpDown className="size-(--icon)" />
                  )
                }
                onClick={() => setOpen(anyOpen ? new Set() : new Set(draft.steps.map((s) => s.id)))}
              >
                {anyOpen ? t('auto5.editor.collapseAll') : t('auto5.editor.expandAll')}
              </Button>
            ) : undefined
          }
        >
          {draft.steps.length === 0 && (
            <p className="text-caption text-muted-foreground">{t('auto.noSteps')}</p>
          )}
          {draft.steps.length > 0 && (
            <ol className="flex min-w-0 flex-col gap-2">
              {draft.steps.map((s, i) => (
                <StepEditor
                  key={s.id}
                  index={i}
                  step={s}
                  command={commandOf(catalog, s.command)}
                  prev={i > 0 ? commandOf(catalog, draft.steps[i - 1]!.command) : undefined}
                  params={draft.params}
                  last={i === draft.steps.length - 1}
                  open={open.has(s.id)}
                  onToggle={() => toggle(s.id)}
                  onChange={(patch) => setStep(i, patch)}
                  onMove={(d) => moveStep(i, d)}
                  onRemove={() => removeStep(i)}
                />
              ))}
            </ol>
          )}
          <AddStepPicker catalog={catalog} value={adding} onChange={setAdding} onAdd={addStep} />
        </EditorSection>
      </div>
      <footer className="flex min-h-(--h-toolbar) shrink-0 items-center gap-2 border-t border-border px-(--pad-x) py-1">
        {error ? (
          <p
            role="alert"
            className="min-w-0 flex-1 truncate text-caption text-destructive"
            title={error}
          >
            {error}
          </p>
        ) : (
          problems.length > 0 && (
            <p className="flex min-w-0 flex-1 items-center gap-1 text-caption text-warning">
              <AlertTriangle aria-hidden className="size-(--icon) shrink-0" />
              <span className="truncate">
                {t('auto5.editor.problemsCount', { n: problems.length })}
              </span>
            </p>
          )
        )}
        <div className="ml-auto flex shrink-0 gap-2">
          <Button variant="secondary" onClick={onCancel}>
            {t('auto.cancel')}
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {t('auto.save')}
          </Button>
        </div>
      </footer>
    </div>
  );
}

const WHEN_TYPES: AutoWhen['type'][] = ['always', 'prevOk', 'prevFailed', 'fact'];

function StepEditor({
  index,
  step,
  command,
  prev,
  params,
  last,
  open,
  onToggle,
  onChange,
  onMove,
  onRemove,
}: {
  index: number;
  step: AutoStep;
  command: AutoCommand | undefined;
  prev: AutoCommand | undefined;
  params: AutoParam[];
  last: boolean;
  open: boolean;
  onToggle: () => void;
  onChange: (p: Partial<AutoStep>) => void;
  onMove: (d: -1 | 1) => void;
  onRemove: () => void;
}) {
  const uid = useId();
  const bodyId = `${uid}-body`;
  const setField = (name: string, b: AutoBinding | undefined) => {
    const fields = { ...step.fields };
    if (b) fields[name] = b;
    else delete fields[name];
    onChange({ fields });
  };
  const title = command ? commandLabel(command) : step.command;
  const problems = stepProblems(step, command, params);
  const remote = !!command && !command.local;
  const hasExpect = !!command && command.facts.length > 2;
  const summary = open ? '' : stepSummary(step, command, params);
  // Badges beside the title; the optional ones give way on a narrow step.
  const extra = 'hidden @xl/step:inline-flex';

  return (
    <li
      aria-label={t('auto.stepN', { n: index + 1, name: title })}
      data-problem={problems.length > 0 || undefined}
      className={cn(
        '@container/step min-w-0 rounded-lg border bg-card',
        problems.length > 0 ? 'border-destructive/60' : 'border-border',
      )}
    >
      <ControlSizeProvider size="sm">
        <div className="flex min-h-(--h-toolbar) min-w-0 items-center gap-2 px-2">
          {/* The title area toggles too (mouse); the chevron is the keyboard control. */}
          <div
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 select-none"
            onClick={onToggle}
          >
            <span className="w-6 shrink-0 text-center text-caption text-muted-foreground tabular-nums">
              {index + 1}
            </span>
            <span className="min-w-0 truncate font-medium" title={title}>
              {title}
            </span>
            {command && (
              <span className="hidden shrink-0 text-caption text-muted-foreground @md/step:inline">
                {moduleLabel(command.module)}
              </span>
            )}
            {problems.length > 0 && (
              <Badge variant="destructive" className="shrink-0">
                <AlertTriangle aria-hidden className="size-(--icon-sm)" />
                {t('auto5.editor.problem')}
              </Badge>
            )}
            {command && command.danger !== 'safe' && (
              <Badge
                variant={command.danger === 'destructive' ? 'destructive' : 'warning'}
                className="shrink-0"
              >
                {dangerLabel(command.danger)}
              </Badge>
            )}
            {command?.kind === 'read' && !command.local && (
              <Badge variant="secondary" className={extra}>
                {t('auto.read')}
              </Badge>
            )}
            {remote && step.sudo && (
              <Badge variant="outline" className={extra} title={t('auto.stepSudo')}>
                {t('auto5.editor.badgeSudo')}
              </Badge>
            )}
            {index > 0 && step.when.type !== 'always' && (
              <Badge variant="secondary" className={extra} title={t(`auto.when.${step.when.type}`)}>
                {t('auto5.editor.badgeWhen')}
              </Badge>
            )}
            {hasExpect && step.expect && (
              <Badge variant="secondary" className={extra} title={t('auto.expect')}>
                {t('auto5.editor.badgeExpect')}
              </Badge>
            )}
            {step.continueOnFailure && (
              <Badge variant="secondary" className={extra} title={t('auto.continueOnFailure')}>
                {t('auto5.editor.badgeContinue')}
              </Badge>
            )}
            {summary && (
              <span
                className="hidden min-w-0 flex-1 basis-0 truncate text-caption text-muted-foreground @2xl/step:block"
                title={summary}
              >
                {summary}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              label={t('auto.moveUp')}
              icon={<ArrowUp className="size-(--icon)" />}
              disabled={index === 0}
              onClick={() => onMove(-1)}
            />
            <IconButton
              label={t('auto.moveDown')}
              icon={<ArrowDown className="size-(--icon)" />}
              disabled={last}
              onClick={() => onMove(1)}
            />
            <IconButton
              label={t('auto.remove')}
              icon={<Trash2 className="size-(--icon)" />}
              onClick={onRemove}
            />
            <IconButton
              label={open ? t('auto5.editor.collapseStep') : t('auto5.editor.expandStep')}
              icon={
                open ? (
                  <ChevronDown className="size-(--icon)" />
                ) : (
                  <ChevronRight className="size-(--icon)" />
                )
              }
              aria-expanded={open}
              aria-controls={open ? bodyId : undefined}
              onClick={onToggle}
            />
          </div>
        </div>
      </ControlSizeProvider>
      {open && (
        <div id={bodyId} className="flex min-w-0 flex-col gap-4 border-t border-border p-3">
          {problems.length > 0 && (
            <ul className="flex flex-col gap-1 text-caption text-destructive">
              {problems.map((p, k) => (
                <li key={k} className="flex items-center gap-1">
                  <AlertTriangle aria-hidden className="size-(--icon-sm) shrink-0" />
                  {problemText(p)}
                </li>
              ))}
            </ul>
          )}

          {command && command.fields.length > 0 && (
            <EditorGroup title={t('auto5.editor.groupFields')}>
              {command.fields.map((f) => {
                const b = step.fields[f.name];
                const fitting = paramsFor(params, f);
                const byParam = b?.type === 'param';
                const invalid = fieldMissing(f, b) || fieldBadParam(f, b, params);
                return (
                  <EditorRow
                    key={f.name}
                    label={fieldLabel(f.name)}
                    required={f.required && !f.default}
                    invalid={invalid}
                  >
                    {fitting.length > 0 && (
                      <div className="w-32 shrink-0">
                        <Choice
                          label={t('auto.bindMode')}
                          value={byParam ? 'param' : 'value'}
                          onChange={(mode) =>
                            setField(
                              f.name,
                              mode === 'param'
                                ? { type: 'param', name: fitting[0]!.name }
                                : undefined,
                            )
                          }
                          options={[
                            { value: 'value', label: t('auto.bindValue') },
                            { value: 'param', label: t('auto.bindParam') },
                          ]}
                          className="w-full"
                        />
                      </div>
                    )}
                    <div className="flex min-w-0 flex-1 items-center">
                      {byParam ? (
                        <Choice
                          label={t('auto.bindParam')}
                          value={b.name}
                          onChange={(name) => setField(f.name, { type: 'param', name })}
                          options={fitting.map((p) => ({
                            value: p.name,
                            label: p.label || p.name,
                          }))}
                          className="w-full"
                        />
                      ) : (
                        <ValueInput
                          kind={fieldInputKind(f)}
                          options={f.kind.type === 'choice' ? f.kind.options : undefined}
                          min={f.kind.type === 'number' ? f.kind.min : undefined}
                          max={f.kind.type === 'number' ? f.kind.max : undefined}
                          label={fieldLabel(f.name)}
                          value={b?.type === 'value' ? b.value : f.default}
                          onChange={(value) => setField(f.name, { type: 'value', value })}
                          className="w-full"
                          invalid={invalid}
                        />
                      )}
                    </div>
                  </EditorRow>
                );
              })}
            </EditorGroup>
          )}

          {index > 0 && (
            <EditorGroup title={t('auto5.editor.groupRun')}>
              <EditorRow label={t('auto.when')} span>
                <ConditionGrid
                  mode={
                    <Choice
                      label={t('auto.when')}
                      value={step.when.type}
                      onChange={(type) =>
                        onChange({
                          when:
                            type === 'fact'
                              ? {
                                  type: 'fact',
                                  check: {
                                    fact: prev?.facts[0]?.name ?? 'ok',
                                    op: 'eq',
                                    value: true,
                                  },
                                }
                              : ({ type } as AutoWhen),
                        })
                      }
                      options={WHEN_TYPES.map((w) => ({ value: w, label: t(`auto.when.${w}`) }))}
                      className="w-full"
                    />
                  }
                  check={
                    step.when.type === 'fact' ? (
                      <FactCheckEditor
                        command={prev}
                        check={step.when.check}
                        label={t('auto.when')}
                        onChange={(check) => onChange({ when: { type: 'fact', check } })}
                      />
                    ) : undefined
                  }
                />
              </EditorRow>
            </EditorGroup>
          )}

          {command && hasExpect && (
            <EditorGroup title={t('auto5.editor.groupExpect')}>
              <EditorRow label={t('auto.expect')} htmlFor={`${uid}-expect`} span>
                <ConditionGrid
                  mode={
                    <ToggleSwitch
                      id={`${uid}-expect`}
                      checked={step.expect !== null}
                      onChange={(on) =>
                        onChange({
                          expect: on
                            ? {
                                fact: command.facts[0]!.name,
                                op: 'eq',
                                value: defaultFact(command),
                              }
                            : null,
                        })
                      }
                    />
                  }
                  check={
                    step.expect ? (
                      <FactCheckEditor
                        command={command}
                        check={step.expect}
                        label={t('auto.expect')}
                        onChange={(expect) => onChange({ expect })}
                      />
                    ) : undefined
                  }
                />
              </EditorRow>
            </EditorGroup>
          )}

          <EditorGroup title={t('auto5.editor.groupOptions')}>
            {remote && (
              <EditorRow label={t('auto.stepSudo')} htmlFor={`${uid}-sudo`}>
                <ToggleSwitch
                  id={`${uid}-sudo`}
                  checked={step.sudo}
                  onChange={(sudo) => onChange({ sudo })}
                />
              </EditorRow>
            )}
            <EditorRow label={t('auto.continueOnFailure')} htmlFor={`${uid}-continue`}>
              <ToggleSwitch
                id={`${uid}-continue`}
                checked={step.continueOnFailure}
                onChange={(continueOnFailure) => onChange({ continueOnFailure })}
              />
            </EditorRow>
            <EditorRow label={t('auto.note')} htmlFor={`${uid}-note`} span={remote}>
              <TextInput
                id={`${uid}-note`}
                placeholder={t('auto.note')}
                maxLength={100}
                value={step.note}
                onChange={(e) => onChange({ note: e.target.value })}
              />
            </EditorRow>
          </EditorGroup>
        </div>
      )}
    </li>
  );
}

function defaultFact(c: AutoCommand) {
  const k = c.facts[0]?.kind;
  return k === 'number' ? 0 : k === 'bool' ? true : '';
}
