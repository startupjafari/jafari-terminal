import type { PendingChange } from '@jafari-terminal/shared-types/team';
import { GitPullRequestArrow } from 'lucide-react';

import { useApi } from '../app/api-context';
import { Link } from '../app/router';
import { t } from '../i18n';
import { changeDiff, type DiffContext } from '../lib/change-diff';
import { useQuery, type QueryState } from '../lib/use-query';
import { Badge } from '../ui/badge';

/**
 * Pending (four-eyes) changes of the given kinds. A screen whose saves may be
 * held back shows them, so nobody takes a proposed change for an applied one.
 */
export function usePendingChanges(kinds: readonly string[]): QueryState<PendingChange[]> {
  const api = useApi();
  return useQuery(
    async () => (await api.listPendingChanges('pending')).filter((c) => kinds.includes(c.kind)),
    `pending:${kinds.join(',')}`,
  );
}

/** «N changes wait for a second administrator» above a list; nothing when there are none. */
export function PendingChangesNotice({
  changes,
}: {
  changes: readonly PendingChange[] | undefined;
}) {
  if (!changes?.length) return null;
  return (
    <div
      role="status"
      className="flex min-h-12 shrink-0 flex-wrap items-center gap-3 rounded-xl border border-info/30 bg-info/10 px-4 py-2.5 text-sm"
    >
      <GitPullRequestArrow className="size-4 shrink-0 text-info" aria-hidden />
      <span className="min-w-0 flex-1">{t('fourEyes.notice', { n: changes.length })}</span>
      <Link
        to="/changes"
        className="shrink-0 font-medium text-primary underline-offset-4 hover:underline"
      >
        {t('fourEyes.open')}
      </Link>
    </div>
  );
}

/** On a row whose object has a proposed change waiting. */
export function PendingBadge({
  changes,
  targetId,
}: {
  changes: readonly PendingChange[] | undefined;
  targetId: string;
}) {
  const waiting = changes?.filter((c) => c.targetId === targetId) ?? [];
  if (!waiting.length) return null;
  return (
    <Badge variant="info" title={waiting.map((c) => c.summary).join('\n')}>
      {t('fourEyes.badge')}
    </Badge>
  );
}

/**
 * What a pending change changes, field by field: «before → proposed». The
 * before column is the server's snapshot of the target when the change was
 * proposed (`PendingChange.before`); without one (a creation, an older
 * server) it is what the console can read today, or there is no such column.
 */
export function ChangeDiffTable({ change, ctx }: { change: PendingChange; ctx: DiffContext }) {
  const { rows, source } = changeDiff(change, ctx);
  if (rows.length === 0) {
    return (
      <p className="text-caption text-muted-foreground">
        {source === 'snapshot' ? t('changes.noDiff.snapshot') : t('changes.noDiff')}
      </p>
    );
  }
  const hasBefore = rows.some((r) => r.before !== undefined);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="min-w-0 overflow-x-auto rounded-xl border border-border">
        <table className="w-full border-collapse text-body">
          <caption className="sr-only">{t('changes.diff', { summary: change.summary })}</caption>
          <thead>
            <tr className="border-b border-border bg-muted text-caption text-muted-foreground">
              <th scope="col" className="h-9 px-4 text-left font-semibold">
                {t('changes.col.field')}
              </th>
              {hasBefore && (
                <th scope="col" className="h-9 px-4 text-left font-semibold">
                  {source === 'snapshot' ? t('changes.col.snapshot') : t('changes.col.before')}
                </th>
              )}
              <th scope="col" className="h-9 px-4 text-left font-semibold">
                {t('changes.col.after')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.field} className="border-b border-border align-top last:border-b-0">
                <th scope="row" className="px-4 py-2 text-left font-normal text-muted-foreground">
                  {r.label}
                </th>
                {hasBefore && (
                  <td className="px-4 py-2 break-words text-muted-foreground line-through decoration-destructive/60">
                    {r.before ?? '—'}
                  </td>
                )}
                <td className="px-4 py-2 font-medium break-words">{r.after}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hasBefore && source === 'current' && (
        <p className="text-caption text-muted-foreground">{t('changes.diff.currentNote')}</p>
      )}
    </div>
  );
}
