import type {
  AutoCommand,
  AutoCompareOp,
  AutoFactCheck,
  AutoFactKind,
  AutoField,
  AutoValue,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../components/Choice';
import { TextInput } from '../../components/Field';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { factLabel, opLabel, optionLabel } from './labels';
import { formatValue, parseList } from './model';

// Editor inputs: typed values and fact checks (the run dialog reuses ValueInput).

/** One typed value: a field of the editor or a run-time parameter. */
export function ValueInput({
  kind,
  options,
  value,
  onChange,
  label,
  min,
  max,
  className,
  invalid,
}: {
  kind: 'text' | 'number' | 'bool' | 'list' | 'choice';
  options?: readonly string[];
  value: AutoValue | null | undefined;
  onChange: (v: AutoValue) => void;
  label: string;
  min?: number;
  max?: number;
  /**
   * Width of the box (layout v5). Without it a choice is `w-48`, a number `w-32` and
   * text fills its row, as before; the editor passes `w-full` so every value of its
   * field grid is one width. Not used by the bool switch.
   */
  className?: string;
  /** Marks the box `aria-invalid` (a required value left empty). */
  invalid?: boolean;
}) {
  switch (kind) {
    case 'bool':
      return <ToggleSwitch checked={value === true} onChange={onChange} label={label} />;
    case 'choice':
      return (
        <Choice
          label={label}
          value={typeof value === 'string' ? value : (options?.[0] ?? '')}
          onChange={onChange}
          options={(options ?? []).map((o) => ({ value: o, label: optionLabel(o) }))}
          className={cn('w-48', className)}
        />
      );
    case 'number':
      return (
        <TextInput
          aria-label={label}
          type="number"
          min={min}
          max={max}
          className={cn('w-32', className)}
          aria-invalid={invalid || undefined}
          value={typeof value === 'number' ? String(value) : ''}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (e.target.value !== '' && Number.isInteger(n)) onChange(n);
          }}
        />
      );
    case 'list':
      return (
        <ListInput
          label={label}
          value={Array.isArray(value) ? value : []}
          onChange={(l) => onChange(l)}
          className={className}
          invalid={invalid}
        />
      );
    default:
      return (
        <TextInput
          aria-label={label}
          spellCheck={false}
          autoComplete="off"
          className={className}
          aria-invalid={invalid || undefined}
          value={typeof value === 'string' ? value : formatValue(value)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
}

/** A list typed as `a, b c`: parsed on every change, shown joined. */
function ListInput({
  label,
  value,
  onChange,
  className,
  invalid,
}: {
  label: string;
  value: readonly string[];
  onChange: (v: string[]) => void;
  className?: string;
  invalid?: boolean;
}) {
  return (
    <TextInput
      aria-label={label}
      spellCheck={false}
      autoComplete="off"
      placeholder={t('auto.listHint')}
      title={t('auto.listHint')}
      className={className}
      aria-invalid={invalid || undefined}
      defaultValue={value.join(', ')}
      onChange={(e) => onChange(parseList(e.target.value))}
    />
  );
}

export function fieldInputKind(f: AutoField): 'text' | 'number' | 'bool' | 'list' | 'choice' {
  return f.kind.type;
}

const OPS: AutoCompareOp[] = ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'contains'];

function opsFor(kind: AutoFactKind | undefined): AutoCompareOp[] {
  if (kind === 'number') return OPS.filter((o) => o !== 'contains');
  if (kind === 'text') return ['eq', 'ne', 'contains'];
  return ['eq', 'ne'];
}

/** `fact op value` over the facts of one catalog command. */
export function FactCheckEditor({
  command,
  check,
  onChange,
  label,
}: {
  command: AutoCommand | undefined;
  check: AutoFactCheck;
  onChange: (c: AutoFactCheck) => void;
  label: string;
}) {
  const facts = command?.facts ?? [];
  const spec = facts.find((f) => f.name === check.fact);
  const kind = spec?.kind;
  return (
    // Layout v5: fact · op · value fill the cell in fixed shares, so the condition of
    // «Выполнять» and the check of «Ожидать результат» line up column for column.
    <div
      className="grid min-w-0 grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2"
      role="group"
      aria-label={label}
    >
      <Choice
        label={t('auto.factPick')}
        value={check.fact}
        onChange={(fact) => {
          const k = facts.find((f) => f.name === fact)?.kind;
          onChange({
            fact,
            op: 'eq',
            value: k === 'number' ? 0 : k === 'bool' ? true : '',
          });
        }}
        options={facts.map((f) => ({ value: f.name, label: factLabel(f.name) }))}
        className="w-full"
      />
      <Choice
        label={t('auto.opPick')}
        value={check.op}
        onChange={(op) => onChange({ ...check, op })}
        options={opsFor(kind).map((o) => ({ value: o, label: opLabel(o) }))}
        className="w-full"
      />
      {kind === 'bool' ? (
        <Choice
          label={t('auto.valuePick')}
          value={check.value === true ? 'true' : 'false'}
          onChange={(v) => onChange({ ...check, value: v === 'true' })}
          options={[
            { value: 'true', label: t('auto.yes') },
            { value: 'false', label: t('auto.no') },
          ]}
          className="w-full"
        />
      ) : (
        <ValueInput
          kind={kind === 'number' ? 'number' : 'text'}
          label={t('auto.valuePick')}
          value={check.value}
          onChange={(value) => onChange({ ...check, value })}
          className="w-full"
        />
      )}
    </div>
  );
}
