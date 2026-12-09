import {
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Loader2,
  MinusCircle,
} from 'lucide-react';
import type { AutoRunStatus, AutoStepStatus, AutoValue } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { factLabel, runStatusLabel, stepStatusLabel } from './labels';
import { formatValue } from './model';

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
