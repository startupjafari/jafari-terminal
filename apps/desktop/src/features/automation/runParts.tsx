import {
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Info,
  Loader2,
  MinusCircle,
  TriangleAlert,
} from 'lucide-react';
import type { AutoRunStatus, AutoStepStatus, AutoValue } from '@jafari-terminal/shared-types';

import { getLocale, t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { factLabel, runStatusLabel, stepStatusLabel } from './labels';
import { formatValue } from './model';
import type { StepFinding } from './runsDiagnostics';

// Pieces of runs and their results: status marks, fact chips, durations.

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

// ---- Automation layout v5: one status language for the history, the run and its steps.

/** A run's (or a server's) state as a status mark: the same shape, colour and words everywhere. */
export const RUN_MARK: Record<AutoRunStatus, Status> = {
  running: 'connecting',
  succeeded: 'ok',
  failed: 'error',
  cancelled: 'stopped',
};

/** «1 предупреждение», «3 предупреждения», «5 предупреждений». */
export function warningsLabel(n: number): string {
  const form = new Intl.PluralRules(getLocale()).select(n);
  const key: MessageKey =
    form === 'one'
      ? 'auto5.runs.warnings.one'
      : form === 'few'
        ? 'auto5.runs.warnings.few'
        : 'auto5.runs.warnings.many';
  return t(key, { n });
}

/**
 * A run's state in words with its mark — «успешно» — and, apart from it, how many steps
 * that ran fine found problems: «успешно · ◆ 1 предупреждение». The command outcome
 * and the diagnosis are two signals, never one colour.
 */
export function RunStatus({
  status,
  warnings = 0,
  compact = false,
  className,
}: {
  status: AutoRunStatus;
  warnings?: number;
  /** Only the count next to the warning mark (a table cell); the full words in its title. */
  compact?: boolean;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      <StatusIndicator status={RUN_MARK[status]} label={runStatusLabel(status)} tone />
      {warnings > 0 && <WarningsMark count={warnings} compact={compact} />}
    </span>
  );
}

/** Amber triangle + «N предупреждений» (or just N with the words as its name). */
export function WarningsMark({ count, compact = false }: { count: number; compact?: boolean }) {
  const label = warningsLabel(count);
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-warning-foreground tabular-nums dark:text-warning"
      title={label}
      {...(compact ? { role: 'img', 'aria-label': label } : {})}
    >
      <TriangleAlert className="size-(--icon-sm) shrink-0 text-warning" aria-hidden />
      {compact ? <span aria-hidden>{count}</span> : label}
    </span>
  );
}

/** One finding of a step: amber triangle for a problem, blue «i» for information. */
export function FindingBadge({ finding }: { finding: StepFinding }) {
  const warning = finding.severity === 'warning';
  return (
    <Badge variant={warning ? 'warning' : 'info'} className="max-w-full min-w-0 font-normal">
      {warning ? (
        <TriangleAlert className="size-(--icon-sm) shrink-0" aria-hidden />
      ) : (
        <Info className="size-(--icon-sm) shrink-0" aria-hidden />
      )}
      <span className="truncate">{finding.text}</span>
    </Badge>
  );
}

/** A step's length: «120 мс», «1,2 с», «4 с», «1 мин 3 с». */
export function formatStepMs(ms: number): string {
  if (ms < 1000) return t('auto5.runs.ms', { n: Math.max(0, Math.round(ms)) });
  if (ms < 10_000)
    return t('auto.secs', {
      n: (Math.round(ms / 100) / 10).toLocaleString(getLocale(), { maximumFractionDigits: 1 }),
    });
  return formatMs(ms);
}

/**
 * A start time short enough for a table cell: «09.12, 12:50» (the year only when it is
 * not this year's). The full time goes to the cell's title (`formatTime`).
 */
export function formatShortTime(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleString(getLocale(), {
    day: '2-digit',
    month: '2-digit',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}
