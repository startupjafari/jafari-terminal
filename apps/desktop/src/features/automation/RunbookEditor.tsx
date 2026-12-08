import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import type {
  AutoBinding,
  AutoCommand,
  AutoParam,
  AutoParamKind,
  AutoRunbookInput,
  AutoStep,
  AutoWhen,
} from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Field, TextInput } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { Textarea } from '../../shared/ui/textarea';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { codeLabel, commandLabel, dangerLabel, fieldLabel, moduleLabel } from './labels';
import { commandOf, defaultFor, newStep, paramsFor } from './model';
import { FactCheckEditor, ValueInput, fieldInputKind } from './parts';

/**
 * The runbook editor (ADR-0032): name, parameters asked at run time, and
 * steps picked from the catalog — each field fixed or bound to a parameter,
 * plus sudo, a condition on the previous step, an expectation on its own
 * result and «continue on failure». Rust validates on save.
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

  const set = (patch: Partial<AutoRunbookInput>) => setDraft((d) => ({ ...d, ...patch }));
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

  const grouped = useMemo(() => {
    return catalog.map((c) => ({
      value: c.command,
      label: `${moduleLabel(c.module)} · ${commandLabel(c)}`,
    }));
  }, [catalog]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(draft);
    } catch (e) {
      const err = toIpcError(e);
      setError(codeLabel(err.code) ?? describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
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
          <Field label={t('auto.parallel')} hint={t('auto.parallelHint')}>
            {(id) => (
              <Choice
                id={id}
                value={String(draft.parallel)}
                onChange={(v) => set({ parallel: Number(v) })}
                options={[1, 2, 3, 4].map((n) => ({
                  value: String(n),
                  label: n === 1 ? t('auto.sequential') : t('auto.parallelN', { n }),
                }))}
              />
            )}
          </Field>
        </div>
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

        <ParamsEditor params={draft.params} onChange={(params) => set({ params })} />

        <section aria-label={t('auto.steps')} className="flex flex-col gap-2">
          <h3 className="text-heading">{t('auto.steps')}</h3>
          {draft.steps.length === 0 && (
            <p className="text-caption text-muted-foreground">{t('auto.noSteps')}</p>
          )}
          <ol className="flex flex-col gap-2">
            {draft.steps.map((s, i) => (
              <StepEditor
                key={s.id}
                index={i}
                step={s}
                command={commandOf(catalog, s.command)}
                prev={i > 0 ? commandOf(catalog, draft.steps[i - 1]!.command) : undefined}
                params={draft.params}
                last={i === draft.steps.length - 1}
                onChange={(patch) => setStep(i, patch)}
                onMove={(d) => moveStep(i, d)}
                onRemove={() => removeStep(i)}
              />
            ))}
          </ol>
          <div className="flex items-center gap-2">
            <Choice
              label={t('auto.addStepPick')}
              placeholder={t('auto.addStepPick')}
              value={adding}
              onChange={setAdding}
              options={grouped}
              className="w-96"
            />
            <Button
              variant="secondary"
              icon={<Plus className="size-(--icon)" />}
              disabled={!adding}
              onClick={() => {
                setDraft((d) => ({ ...d, steps: [...d.steps, newStep(adding)] }));
                setAdding('');
              }}
            >
              {t('auto.addStep')}
            </Button>
          </div>
        </section>
      </div>
      <footer className="flex items-center gap-2 border-t border-border px-4 py-2">
        {error && (
          <p
            role="alert"
            className="min-w-0 flex-1 truncate text-caption text-destructive"
            title={error}
          >
            {error}
          </p>
        )}
        <div className="ml-auto flex gap-2">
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

function ParamsEditor({
  params,
  onChange,
}: {
  params: AutoParam[];
  onChange: (p: AutoParam[]) => void;
}) {
  const patch = (i: number, p: Partial<AutoParam>) =>
    onChange(params.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const kinds: AutoParamKind[] = ['text', 'number', 'bool', 'list'];
  return (
    <section aria-label={t('auto.params')} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="text-heading">{t('auto.params')}</h3>
        <span className="text-caption text-muted-foreground">{t('auto.paramsHint')}</span>
      </div>
      {params.map((p, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <TextInput
            aria-label={t('auto.paramName')}
            placeholder={t('auto.paramName')}
            className="w-40 font-mono"
            value={p.name}
            onChange={(e) => patch(i, { name: e.target.value })}
          />
          <TextInput
            aria-label={t('auto.paramLabel')}
            placeholder={t('auto.paramLabel')}
            className="w-56"
            value={p.label}
            onChange={(e) => patch(i, { label: e.target.value })}
          />
          <Choice
            label={t('auto.paramKind')}
            value={p.kind}
            onChange={(kind) => patch(i, { kind, default: null })}
            options={kinds.map((k) => ({ value: k, label: t(`auto.kind.${k}`) }))}
            className="w-32"
          />
          <ToggleSwitch
            checked={p.default !== null && p.default !== undefined}
            onChange={(on) => patch(i, { default: on ? defaultFor(p.kind) : null })}
            label={t('auto.paramHasDefault')}
          />
          <span className="text-caption text-muted-foreground">{t('auto.paramHasDefault')}</span>
          {p.default !== null && p.default !== undefined && (
            <ValueInput
              kind={p.kind}
              label={t('auto.paramDefault')}
              value={p.default}
              onChange={(v) => patch(i, { default: v })}
            />
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('auto.remove')}
            title={t('auto.remove')}
            icon={<Trash2 className="size-(--icon)" />}
            onClick={() => onChange(params.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      <div>
        <Button
          variant="ghost"
          size="sm"
          icon={<Plus className="size-(--icon)" />}
          onClick={() =>
            onChange([
              ...params,
              { name: `param${params.length + 1}`, label: '', kind: 'text', default: null },
            ])
          }
        >
          {t('auto.addParam')}
        </Button>
      </div>
    </section>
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
  onChange: (p: Partial<AutoStep>) => void;
  onMove: (d: -1 | 1) => void;
  onRemove: () => void;
}) {
  const setField = (name: string, b: AutoBinding | undefined) => {
    const fields = { ...step.fields };
    if (b) fields[name] = b;
    else delete fields[name];
    onChange({ fields });
  };
  const title = command ? commandLabel(command) : step.command;
  return (
    <li
      aria-label={t('auto.stepN', { n: index + 1, name: title })}
      className="flex flex-col gap-2 rounded-md border border-border bg-card p-3"
    >
      <div className="flex items-center gap-2">
        <span className="w-6 text-caption text-muted-foreground">{index + 1}</span>
        <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
        {command && command.danger !== 'safe' && (
          <Badge variant={command.danger === 'destructive' ? 'destructive' : 'warning'}>
            {dangerLabel(command.danger)}
          </Badge>
        )}
        {command?.kind === 'read' && !command.local && (
          <Badge variant="secondary">{t('auto.read')}</Badge>
        )}
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('auto.moveUp')}
          title={t('auto.moveUp')}
          icon={<ArrowUp className="size-(--icon)" />}
          disabled={index === 0}
          onClick={() => onMove(-1)}
        />
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('auto.moveDown')}
          title={t('auto.moveDown')}
          icon={<ArrowDown className="size-(--icon)" />}
          disabled={last}
          onClick={() => onMove(1)}
        />
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('auto.remove')}
          title={t('auto.remove')}
          icon={<Trash2 className="size-(--icon)" />}
          onClick={onRemove}
        />
      </div>
      {!command && <p className="text-caption text-destructive">{t('auto.unknownStep')}</p>}
      {command?.fields.map((f) => {
        const b = step.fields[f.name];
        const fitting = paramsFor(params, f);
        const byParam = b?.type === 'param';
        return (
          <div key={f.name} className="flex flex-wrap items-center gap-2 pl-8">
            <span className="w-40 text-label">
              {fieldLabel(f.name)}
              {f.required && !f.default ? ' *' : ''}
            </span>
            {fitting.length > 0 && (
              <Choice
                label={t('auto.bindMode')}
                value={byParam ? 'param' : 'value'}
                onChange={(mode) =>
                  setField(
                    f.name,
                    mode === 'param' ? { type: 'param', name: fitting[0]!.name } : undefined,
                  )
                }
                options={[
                  { value: 'value', label: t('auto.bindValue') },
                  { value: 'param', label: t('auto.bindParam') },
                ]}
                className="w-36"
              />
            )}
            {byParam ? (
              <Choice
                label={t('auto.bindParam')}
                value={b.name}
                onChange={(name) => setField(f.name, { type: 'param', name })}
                options={fitting.map((p) => ({ value: p.name, label: p.label || p.name }))}
                className="w-48"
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
              />
            )}
            {f.kind.type === 'list' && !byParam && (
              <span className="text-caption text-muted-foreground">{t('auto.listHint')}</span>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-8">
        {command && !command.local && (
          <label className="flex items-center gap-2 text-label">
            <ToggleSwitch
              checked={step.sudo}
              onChange={(sudo) => onChange({ sudo })}
              label={t('auto.stepSudo')}
            />
            {t('auto.stepSudo')}
          </label>
        )}
        <label className="flex items-center gap-2 text-label">
          <ToggleSwitch
            checked={step.continueOnFailure}
            onChange={(continueOnFailure) => onChange({ continueOnFailure })}
            label={t('auto.continueOnFailure')}
          />
          {t('auto.continueOnFailure')}
        </label>
        <TextInput
          aria-label={t('auto.note')}
          placeholder={t('auto.note')}
          className="w-64"
          maxLength={100}
          value={step.note}
          onChange={(e) => onChange({ note: e.target.value })}
        />
      </div>
      {index > 0 && (
        <div className="flex flex-wrap items-center gap-2 pl-8">
          <span className="w-40 text-label">{t('auto.when')}</span>
          <Choice
            label={t('auto.when')}
            value={step.when.type}
            onChange={(type) =>
              onChange({
                when:
                  type === 'fact'
                    ? {
                        type: 'fact',
                        check: { fact: prev?.facts[0]?.name ?? 'ok', op: 'eq', value: true },
                      }
                    : ({ type } as AutoWhen),
              })
            }
            options={WHEN_TYPES.map((w) => ({ value: w, label: t(`auto.when.${w}`) }))}
            className="w-64"
          />
          {step.when.type === 'fact' && (
            <FactCheckEditor
              command={prev}
              check={step.when.check}
              label={t('auto.when')}
              onChange={(check) => onChange({ when: { type: 'fact', check } })}
            />
          )}
        </div>
      )}
      {command && command.facts.length > 2 && (
        <div className="flex flex-wrap items-center gap-2 pl-8">
          <label className="flex w-40 items-center gap-2 text-label">
            <ToggleSwitch
              checked={step.expect !== null}
              onChange={(on) =>
                onChange({
                  expect: on
                    ? { fact: command.facts[0]!.name, op: 'eq', value: defaultFact(command) }
                    : null,
                })
              }
              label={t('auto.expect')}
            />
            {t('auto.expect')}
          </label>
          {step.expect && (
            <FactCheckEditor
              command={command}
              check={step.expect}
              label={t('auto.expect')}
              onChange={(expect) => onChange({ expect })}
            />
          )}
        </div>
      )}
    </li>
  );
}

function defaultFact(c: AutoCommand) {
  const k = c.facts[0]?.kind;
  return k === 'number' ? 0 : k === 'bool' ? true : '';
}
