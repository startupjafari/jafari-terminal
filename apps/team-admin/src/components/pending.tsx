import type { PendingChange } from '@jafari-terminal/shared-types/team';
import { GitPullRequestArrow } from 'lucide-react';

import { useApi } from '../app/api-context';
import { Link } from '../app/router';
import { t } from '../i18n';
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
      className="flex flex-wrap items-center gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-body"
    >
      <GitPullRequestArrow className="size-(--icon-lg) shrink-0 text-info" aria-hidden />
      <span className="min-w-0 flex-1">{t('fourEyes.notice', { n: changes.length })}</span>
      <Link to="/changes" className="text-label text-primary underline-offset-4 hover:underline">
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
