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
}: {
  kind: 'text' | 'number' | 'bool' | 'list' | 'choice';
  options?: readonly string[];
  value: AutoValue | null | undefined;
  onChange: (v: AutoValue) => void;
  label: string;
  min?: number;
  max?: number;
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
          className="w-48"
        />
      );
    case 'number':
      return (
        <TextInput
          aria-label={label}
          type="number"
          min={min}
          max={max}
          className="w-32"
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
        />
      );
    default:
      return (
        <TextInput
          aria-label={label}
          spellCheck={false}
          autoComplete="off"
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
}: {
  label: string;
  value: readonly string[];
  onChange: (v: string[]) => void;
}) {
  return (
    <TextInput
      aria-label={label}
      spellCheck={false}
      autoComplete="off"
      placeholder={t('auto.listHint')}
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
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={label}>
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
        className="w-48"
      />
      <Choice
        label={t('auto.opPick')}
        value={check.op}
        onChange={(op) => onChange({ ...check, op })}
        options={opsFor(kind).map((o) => ({ value: o, label: opLabel(o) }))}
        className="w-36"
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
          className="w-28"
        />
      ) : (
        <ValueInput
          kind={kind === 'number' ? 'number' : 'text'}
          label={t('auto.valuePick')}
          value={check.value}
          onChange={(value) => onChange({ ...check, value })}
        />
      )}
    </div>
  );
}
