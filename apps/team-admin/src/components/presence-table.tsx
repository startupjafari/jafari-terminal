import { Activity } from 'lucide-react';
import type { PresenceEntry } from '@jafari-terminal/shared-types/team';

import { t } from '../i18n';
import { formatAgo, formatTime } from '../lib/format';
import { titleIfTruncated } from '../lib/utils';
import { EmptyState } from '../ui/empty-state';
import { EnvBadge } from './badges';
import type { SortState, TablePaginationProps } from '../ui/table';
import { DataTable, type Column } from './data-table';

/** `DataTable` inside a `SectionPanel flush`: the panel is the card, the table has none. */
export const TABLE_IN_PANEL = 'rounded-none bg-transparent ring-0';

/**
 * Who is connected right now, as Terminals report it in heartbeats (read-only).
 *
 * Four columns that fit 1024 px: the device is the second line of the member, the OS
 * user the second line of the server. `compact` (half-width panel of the Overview)
 * also folds the last signal under the connection time. `inPanel` drops the card
 * surface: the table and its empty state then live inside a `SectionPanel`.
 *
 * `server` (the Presence screen): `entries` is one page the server cut, sorted and
 * searched there (sort keys = column ids); «nobody is connected» is then the page's
 * business (`QueryView`), an empty page here is a search that found nothing.
 */
export function PresenceTable({
  entries,
  shown = entries,
  now,
  compact = false,
  inPanel = false,
  fill = false,
  onResetFilter,
  server,
}: {
  entries: readonly PresenceEntry[];
  /** The entries left by a search (default: all). None left keeps the header. */
  shown?: readonly PresenceEntry[];
  now: number;
  compact?: boolean;
  inPanel?: boolean;
  /** The card (or the empty state) takes the free height of its column. */
  fill?: boolean;
  /** Clears the search that produced `shown`. */
  onResetFilter?: () => void;
  /** Server paging (`useServerTable`): its sort, footer and loading state. */
  server?: {
    sort: SortState | null;
    onSortChange: (sort: SortState | null) => void;
    pagination: TablePaginationProps | undefined;
    busy: boolean;
  };
}) {
  if (entries.length === 0 && !server) {
    return (
      <EmptyState
        bordered={!inPanel}
        fill={fill || inPanel}
        icon={<Activity />}
        title={t('presence.empty.title')}
        description={t('presence.empty.description')}
      />
    );
  }
  // Sorted by the server when it pages (the column id is the sort key), else here.
  const sortBy = (value: (p: PresenceEntry) => string | number) =>
    server ? { sortable: true } : compact ? {} : { sortValue: value };
  const columns: Column<PresenceEntry>[] = [
    {
      id: 'member',
      header: compact ? t('presence.col.member') : t('presence.col.memberDevice'),
      className: compact ? 'w-[24%]' : undefined,
      ...sortBy((p) => p.memberLogin),
      cell: (p) => (
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
            {p.memberLogin}
          </span>
          <span className="truncate text-xs text-muted-foreground" onMouseEnter={titleIfTruncated}>
            {p.deviceName}
          </span>
        </div>
      ),
    },
    {
      id: 'server',
      header: compact ? t('presence.col.server') : t('presence.col.serverUser'),
      ...sortBy((p) => p.serverName),
      cell: (p) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <EnvBadge env={p.environment} />
            <span className="truncate" onMouseEnter={titleIfTruncated}>
              {p.serverName}
            </span>
          </span>
          <span className="truncate font-mono text-mono text-muted-foreground">{p.osUser}</span>
        </div>
      ),
    },
    {
      id: 'since',
      header: t('presence.col.since'),
      className: compact ? 'w-36' : 'w-44',
      ...sortBy((p) => p.since),
      cell: (p) => (
        <div className="flex flex-col whitespace-nowrap">
          <time title={formatTime(p.since)}>{formatAgo(p.since, now)}</time>
          {compact && (
            <time title={formatTime(p.lastHeartbeatAt)} className="text-xs text-muted-foreground">
              {t('presence.heartbeatAgo', { time: formatAgo(p.lastHeartbeatAt, now) })}
            </time>
          )}
        </div>
      ),
    },
  ];
  if (!compact) {
    columns.push({
      id: 'heartbeat',
      header: t('presence.col.heartbeat'),
      className: 'w-44',
      ...sortBy((p) => p.lastHeartbeatAt),
      cell: (p) => (
        <time
          title={formatTime(p.lastHeartbeatAt)}
          className="whitespace-nowrap text-muted-foreground"
        >
          {formatAgo(p.lastHeartbeatAt, now)}
        </time>
      ),
    });
  }
  return (
    <DataTable
      caption={t('presence.title')}
      columns={columns}
      rows={server ? entries : shown}
      sort={server?.sort}
      onSortChange={server?.onSortChange}
      pagination={server?.pagination}
      busy={server?.busy}
      empty={<EmptyState kind="filtered" onResetFilter={onResetFilter} />}
      rowKey={(p) => `${p.memberId}/${p.deviceName}/${p.serverId}/${p.osUser}/${p.since}`}
      fill={fill}
      fixed={compact}
      className={inPanel ? TABLE_IN_PANEL : undefined}
    />
  );
}
