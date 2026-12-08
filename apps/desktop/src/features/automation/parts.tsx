import {
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Loader2,
  MinusCircle,
} from 'lucide-react';
import type {
  AutoCommand,
  AutoCompareOp,
  AutoFactCheck,
  AutoFactKind,
  AutoField,
  AutoRunStatus,
  AutoStepStatus,
  AutoValue,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../components/Choice';
import { TextInput } from '../../components/Field';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { factLabel, opLabel, optionLabel, runStatusLabel, stepStatusLabel } from './labels';
import { formatValue, parseList } from './model';

const RUN_BADGE: Record<AutoRunStatus, 'info' | 'success' | 'destructive' | 'secondary'> = {
  running: 'info',
  succeeded: 'success',
  failed: 'destructive',
  cancelled: 'secondary',
};

export function RunStatusBadge({ status }: { status: AutoRunStatus }) {
  return <Badge variant={RUN_BADGE[status]}>{runStatusLabel(status)}</Badge>;
}

/** A step's state as an icon with its name for screen readers. */
export function StepStatusIcon({ status }: { status: AutoStepStatus }) {
  const label = stepStatusLabel(status);
  const common = { 'aria-label': label, role: 'img' as const };
  switch (status) {
    case 'ok':
      return <CircleCheck {...common} className="size-(--icon) shrink-0 text-success" />;
    case 'failed':
      return <CircleX {...common} className="size-(--icon) shrink-0 text-destructive" />;
    case 'running':
      return <Loader2 {...common} className="size-(--icon) shrink-0 animate-spin text-info" />;
    case 'skipped':
      return <MinusCircle {...common} className="size-(--icon) shrink-0 text-muted-foreground" />;
    case 'cancelled':
      return <CircleSlash {...common} className="size-(--icon) shrink-0 text-muted-foreground" />;
    default:
      return <CircleDashed {...common} className="size-(--icon) shrink-0 text-muted-foreground" />;
  }
}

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

/** `name = value` chips of a step's facts. */
export function FactChips({ facts }: { facts: readonly { name: string; value: AutoValue }[] }) {
  const shown = facts.filter((f) => f.name !== 'ok');
  if (shown.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((f) => (
        <Badge key={f.name} variant="outline" className="font-normal">
          {factLabel(f.name)}: {formatValue(f.value) || '—'}
        </Badge>
      ))}
    </span>
  );
}

export function formatMs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('auto.secs', { n: s });
  const m = Math.floor(s / 60);
  return t('auto.mins', { m, s: s % 60 });
}

export function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}
