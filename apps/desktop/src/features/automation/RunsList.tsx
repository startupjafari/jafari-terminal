import type { AutoRun } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { runCounts } from './model';
import { RunStatusBadge, formatTime } from './parts';

/** Runs, newest first: what, where, when, how it ended (ТЗ: история запусков). */
export function RunsList({
  runs,
  selected,
  onSelect,
}: {
  runs: readonly AutoRun[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  if (runs.length === 0) {
    return <p className="p-4 text-caption text-muted-foreground">{t('auto.noRuns')}</p>;
  }
  return (
    <ul aria-label={t('auto.history')} className="flex flex-col">
      {runs.map((r) => {
        const c = runCounts(r);
        const names = r.targets.map((x) => x.target.profileName).join(', ');
        return (
          <li key={r.id}>
            <button
              type="button"
              aria-current={selected === r.id ? 'true' : undefined}
              onClick={() => onSelect(r.id)}
              className={cn(
                'flex w-full flex-col gap-0.5 border-b border-border px-3 py-2 text-left hover:bg-muted',
                selected === r.id && 'bg-primary/10',
              )}
            >
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-medium">{r.runbookName}</span>
                <RunStatusBadge status={r.status} />
              </span>
              <span className="truncate text-caption text-muted-foreground" title={names}>
                {t('auto.serversShort', { n: c.total })}: {names}
              </span>
              <span className="text-caption text-muted-foreground">{formatTime(r.startedAt)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
