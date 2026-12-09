import type { PresenceEntry } from '@jafari-terminal/shared-types/team';

import { t } from '../i18n';
import { formatAgo, formatTime } from '../lib/format';
import { Activity } from 'lucide-react';
import { EmptyState } from '../ui/empty-state';
import { EnvBadge } from './badges';
import { DataTable, type Column } from './data-table';

/** Who is connected right now, as Terminals report it in heartbeats (read-only). */
export function PresenceTable({
  entries,
  now,
}: {
  entries: readonly PresenceEntry[];
  now: number;
}) {
  if (entries.length === 0) {
    return (
      <EmptyState
        bordered
        fill={false}
        icon={<Activity />}
        title={t('presence.empty.title')}
        description={t('presence.empty.description')}
      />
    );
  }
  const columns: Column<PresenceEntry>[] = [
    {
      id: 'member',
      header: t('presence.col.member'),
      cell: (p) => <span className="font-medium">{p.memberLogin}</span>,
    },
    { id: 'device', header: t('presence.col.device'), cell: (p) => p.deviceName },
    {
      id: 'server',
      header: t('presence.col.server'),
      cell: (p) => (
        <span className="inline-flex items-center gap-2">
          <EnvBadge env={p.environment} />
          {p.serverName}
        </span>
      ),
    },
    {
      id: 'osUser',
      header: t('presence.col.osUser'),
      cell: (p) => <span className="font-mono text-mono">{p.osUser}</span>,
    },
    {
      id: 'since',
      header: t('presence.col.since'),
      cell: (p) => <time title={formatTime(p.since)}>{formatAgo(p.since, now)}</time>,
    },
    {
      id: 'heartbeat',
      header: t('presence.col.heartbeat'),
      cell: (p) => (
        <time title={formatTime(p.lastHeartbeatAt)} className="text-muted-foreground">
          {formatAgo(p.lastHeartbeatAt, now)}
        </time>
      ),
    },
  ];
  return (
    <DataTable
      caption={t('presence.title')}
      columns={columns}
      rows={entries}
      rowKey={(p) => `${p.memberId}/${p.deviceName}/${p.serverId}/${p.osUser}/${p.since}`}
    />
  );
}
