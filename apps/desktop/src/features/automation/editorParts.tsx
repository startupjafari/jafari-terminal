import { useMemo, type ReactNode } from 'react';
import { Select as SelectPrimitive } from 'radix-ui';
import { Plus, Trash2 } from 'lucide-react';
import type { AutoCommand, AutoParam, AutoParamKind } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { TextInput } from '../../components/Field';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../shared/ui/select';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { commandLabel, moduleLabel } from './labels';
import { defaultFor } from './model';
import { ValueInput } from './parts';

// Layout pieces of the runbook editor (automation layout v5). Container queries:
// `@container/rbedit` is the editor's scrolling body, `@container/step` one step card.

/**
 * One line of a step's form: label column, then the controls on the same line. Below
 * 32rem of step width the label goes above the controls (no squeezed inputs).
 */
export function EditorRow({
  label,
  required,
  invalid,
  htmlFor,
  span,
  children,
}: {
  label: string;
  required?: boolean;
  invalid?: boolean;
  /** The control's id: the label then names it and a click on it toggles a switch. */
  htmlFor?: string;
  /** Spans both columns of a two-column group. */
  span?: boolean;
  children: ReactNode;
}) {
  const text = required ? `${label} *` : label;
  const cls = cn('min-w-0 truncate text-label', invalid && 'text-destructive');
  return (
    <div
      className={cn(
        'grid min-w-0 gap-x-3 gap-y-1 @lg/step:grid-cols-[11rem_minmax(0,1fr)] @lg/step:items-center',
        span && '@5xl/step:col-span-2',
      )}
    >
      {htmlFor ? (
        <label htmlFor={htmlFor} className={cn(cls, 'cursor-pointer')} title={text}>
          {text}
        </label>
      ) : (
        <span className={cls} title={text}>
          {text}
        </span>
      )}
      <div className="flex min-h-(--h-control) min-w-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** A titled group of rows inside a step: one column, two on a wide step. */
export function EditorGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h4 className="text-caption font-medium text-muted-foreground">{title}</h4>
      <div className="grid min-w-0 gap-x-6 gap-y-2 @5xl/step:grid-cols-2">{children}</div>
    </div>
  );
}

/**
 * The control part of «Выполнять» / «Ожидать результат»: the mode (a select or a
 * switch) and the fact check, in the same two shares on both rows so their
 * fact · op · value line up.
 */
export function ConditionGrid({ mode, check }: { mode: ReactNode; check?: ReactNode }) {
  return (
    <div className="grid min-w-0 flex-1 items-center gap-2 @2xl/step:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <div className="flex min-w-0 items-center">{mode}</div>
      {check}
    </div>
  );
}

/** A section of the editor: heading, an optional caption, its content. */
export function EditorSection({
  title,
  count,
  hint,
  actions,
  children,
}: {
  title: string;
  count?: number;
  hint?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      {/* The heading line of a `Panel` header: title + counter on one baseline, the
          actions at the right — the same look as the details' «Шаги» / «Параметры». */}
      <div className="flex min-h-(--h-control) items-center gap-2">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h3 className="truncate text-heading">{title}</h3>
          {count !== undefined && count > 0 && (
            <span className="min-w-0 truncate text-caption text-muted-foreground">{count}</span>
          )}
        </div>
        {actions !== undefined && (
          <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
        )}
      </div>
      {hint && <p className="-mt-1 text-caption text-muted-foreground">{hint}</p>}
      {children}
    </section>
  );
}

const KINDS: AutoParamKind[] = ['text', 'number', 'bool', 'list'];

// One template for the header and every row: name · label · type · default · remove.
// Narrow (< 42rem of editor): name · label · remove over type · default.
const PARAM_GRID =
  'grid min-w-0 items-center gap-x-2 gap-y-2 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_var(--h-control)] @2xl/rbedit:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_var(--h-control)]';

/** Run-time parameters as an aligned grid: one row per parameter. */
export function ParamsEditor({
  params,
  onChange,
}: {
  params: AutoParam[];
  onChange: (p: AutoParam[]) => void;
}) {
  const patch = (i: number, p: Partial<AutoParam>) =>
    onChange(params.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <EditorSection title={t('auto.params')} count={params.length} hint={t('auto.paramsHint')}>
      {params.length > 0 && (
        <div className="flex min-w-0 flex-col gap-3 @2xl/rbedit:gap-2">
          <div
            aria-hidden
            className={cn(
              PARAM_GRID,
              'hidden text-caption text-muted-foreground @2xl/rbedit:grid [&>span]:truncate',
            )}
          >
            <span>{t('auto.paramName')}</span>
            <span>{t('auto.paramLabel')}</span>
            <span>{t('auto.paramKind')}</span>
            <span>{t('auto.paramDefault')}</span>
            <span />
          </div>
          {params.map((p, i) => {
            const hasDefault = p.default !== null && p.default !== undefined;
            return (
              <div
                key={i}
                role="group"
                aria-label={t('auto5.editor.paramRow', { n: i + 1 })}
                className={PARAM_GRID}
              >
                <div className="col-start-1 row-start-1 min-w-0">
                  <TextInput
                    aria-label={t('auto.paramName')}
                    placeholder={t('auto.paramName')}
                    className="font-mono"
                    value={p.name}
                    onChange={(e) => patch(i, { name: e.target.value })}
                  />
                </div>
                <div className="col-start-2 row-start-1 min-w-0">
                  <TextInput
                    aria-label={t('auto.paramLabel')}
                    placeholder={t('auto.paramLabel')}
                    value={p.label}
                    onChange={(e) => patch(i, { label: e.target.value })}
                  />
                </div>
                <div className="col-start-1 row-start-2 min-w-0 @2xl/rbedit:col-start-3 @2xl/rbedit:row-start-1">
                  <Choice
                    label={t('auto.paramKind')}
                    value={p.kind}
                    onChange={(kind) => patch(i, { kind, default: null })}
                    options={KINDS.map((k) => ({ value: k, label: t(`auto.kind.${k}`) }))}
                    className="w-full"
                  />
                </div>
                <div className="col-start-2 row-start-2 flex min-h-(--h-control) min-w-0 items-center gap-2 @2xl/rbedit:col-start-4 @2xl/rbedit:row-start-1">
                  <ToggleSwitch
                    checked={hasDefault}
                    onChange={(on) => patch(i, { default: on ? defaultFor(p.kind) : null })}
                    label={t('auto.paramHasDefault')}
                  />
                  {!hasDefault ? (
                    <span className="truncate text-caption text-muted-foreground">
                      {t('auto5.editor.noDefault')}
                    </span>
                  ) : p.kind === 'bool' ? (
                    <>
                      <ValueInput
                        kind="bool"
                        label={t('auto.paramDefault')}
                        value={p.default}
                        onChange={(v) => patch(i, { default: v })}
                      />
                      <span className="text-caption text-muted-foreground">
                        {p.default === true ? t('auto.yes') : t('auto.no')}
                      </span>
                    </>
                  ) : (
                    <ValueInput
                      kind={p.kind}
                      label={t('auto.paramDefault')}
                      value={p.default}
                      onChange={(v) => patch(i, { default: v })}
                      className="w-full min-w-0 flex-1"
                    />
                  )}
                </div>
                <div className="col-start-3 row-start-1 @2xl/rbedit:col-start-5">
                  <IconButton
                    label={t('auto.remove')}
                    icon={<Trash2 className="size-(--icon)" />}
                    onClick={() => onChange(params.filter((_, j) => j !== i))}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div>
        <Button
          variant="secondary"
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
    </EditorSection>
  );
}

/**
 * «Какой шаг добавить» + «Добавить шаг» under the list, as wide as the list. The kit's
 * Select directly (not `Choice`): `Choice` stores '' as a sentinel item value, so its
 * placeholder never shows; here '' is Radix's own «nothing picked» and the
 * placeholder is visible. Catalog entries are grouped by module.
 */
export function AddStepPicker({
  catalog,
  value,
  onChange,
  onAdd,
}: {
  catalog: readonly AutoCommand[];
  value: string;
  onChange: (v: string) => void;
  onAdd: () => void;
}) {
  const groups = useMemo(() => {
    const out: { module: AutoCommand['module']; items: AutoCommand[] }[] = [];
    for (const c of catalog) {
      const g = out.find((x) => x.module === c.module);
      if (g) g.items.push(c);
      else out.push({ module: c.module, items: [c] });
    }
    return out;
  }, [catalog]);
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={t('auto.addStepPick')} className="w-full">
          <SelectValue placeholder={t('auto.addStepPick')} />
        </SelectTrigger>
        <SelectContent>
          {groups.map((g) => (
            <SelectGroup key={g.module}>
              <SelectPrimitive.Label className="px-2 pt-2 pb-1 text-caption font-medium text-muted-foreground">
                {moduleLabel(g.module)}
              </SelectPrimitive.Label>
              {g.items.map((c) => (
                <SelectItem key={c.command} value={c.command}>
                  {commandLabel(c)}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
      <Button
        variant="secondary"
        icon={<Plus className="size-(--icon)" />}
        disabled={!value}
        onClick={onAdd}
      >
        {t('auto.addStep')}
      </Button>
    </div>
  );
}
