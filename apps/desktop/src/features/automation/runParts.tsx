import type { KeyboardEvent, ReactNode } from 'react';
import {
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Info,
  Loader2,
  MinusCircle,
  TriangleAlert,
} from 'lucide-react';
import type {
  AutoRun,
  AutoRunStatus,
  AutoStepStatus,
  AutoTarget,
  AutoValue,
} from '@jafari-terminal/shared-types';

import { getLocale, t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { ListRow } from '../../shared/ui/list-row';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { EnvironmentBadge } from '../server/environment';
import { factLabel, runStatusLabel, stepStatusLabel } from './labels';
import { formatValue, runCounts } from './model';
import { expectedFacts, runWarnings, targetWarnings, type StepFinding } from './runsDiagnostics';
import { useAutomation } from './store';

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

// ---- Automation layout v5 (common): the same disclosure, group header and warning count
// on every screen that shows a run or a plan.

/** The chevron of a row that opens: points right, turns down when open. Always 12 px. */
export function DisclosureChevron({ open, className }: { open: boolean; className?: string }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        'size-(--icon-sm) shrink-0 transition-transform duration-(--motion-micro)',
        open && 'rotate-90',
        className,
      )}
    />
  );
}

/** A whole row that opens and closes (mouse, Enter, Space). */
export function disclosureProps(open: boolean, onToggle: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    'aria-expanded': open,
    onClick: onToggle,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onToggle();
      }
    },
  } as const;
}

/**
 * A server's group in a run's results and in the launch preview: a framed block whose
 * header row (muted, row height) names the server — name, address, environment, sudo —
 * with its state and counters at the right, over its steps. Several servers in a run
 * fold: the whole header toggles and the chevron sits at the right end, as on a step.
 */
export function ServerGroup({
  target,
  sudo,
  status,
  meta,
  collapsible = false,
  open = true,
  onToggle,
  children,
}: {
  target: AutoTarget;
  sudo: boolean;
  /** The server's state, after the name (a run). */
  status?: ReactNode;
  /** Counters at the right end: steps, time. */
  meta?: ReactNode;
  collapsible?: boolean;
  open?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const name = target.profileName || target.sessionId;
  const toggle = collapsible && onToggle ? disclosureProps(open, onToggle) : {};
  return (
    <section aria-label={name} className="shrink-0 overflow-hidden rounded-lg border border-border">
      <ListRow
        {...toggle}
        className={cn(
          'bg-muted/40',
          open && children !== undefined && 'border-b border-border',
          !collapsible && 'hover:bg-muted/40',
        )}
        trailing={
          meta !== undefined || collapsible ? (
            <>
              {meta !== undefined && (
                <span className="flex items-center gap-3 text-caption text-muted-foreground tabular-nums">
                  {meta}
                </span>
              )}
              {collapsible && <DisclosureChevron open={open} className="text-muted-foreground" />}
            </>
          ) : undefined
        }
      >
        <span className="shrink-0 font-medium">{name}</span>
        <span
          className="min-w-0 truncate font-mono text-mono text-muted-foreground"
          data-selectable
        >
          {target.address}
        </span>
        <EnvironmentBadge env={target.environment} />
        {sudo && <Badge variant="secondary">{t('auto5.common.badge.sudo')}</Badge>}
        {status !== undefined && <span className="ml-auto flex shrink-0">{status}</span>}
      </ListRow>
      {open && children}
    </section>
  );
}

/**
 * Steps that ran fine but found problems, per run record (a record never changes once
 * stored; a live run comes as a new object with every event) and per server (`profileId`).
 * The runbook's «expect» checks are read as they are now.
 */
const warnCache = new WeakMap<AutoRun, Map<string, number>>();
export function warningsOf(r: AutoRun, profileId?: string | null): number {
  let byServer = warnCache.get(r);
  if (!byServer) {
    byServer = new Map();
    warnCache.set(r, byServer);
  }
  const key = profileId ?? '';
  let n = byServer.get(key);
  if (n === undefined) {
    const rb = useAutomation.getState().runbooks.find((x) => x.id === r.runbookId);
    const expected = expectedFacts(rb);
    const target = profileId ? r.targets.find((x) => x.target.profileId === profileId) : undefined;
    n = target ? targetWarnings(target, expected) : runWarnings(r, expected);
    byServer.set(key, n);
  }
  return n;
}

/** «ok / failed / total» steps of a run, coloured, with the words as the title. */
export function RunResult({ run, className }: { run: AutoRun; className?: string }) {
  const c = runCounts(run);
  return (
    <span
      className={cn('tabular-nums', className)}
      title={t('auto.counts', { ok: c.ok, failed: c.failed, total: c.total })}
    >
      <span className="text-success">{c.ok}</span>
      {' / '}
      <span className={c.failed > 0 ? 'text-destructive' : undefined}>{c.failed}</span>
      <span className="text-muted-foreground"> / {c.total}</span>
    </span>
  );
}
