import { useEffect, useState } from 'react';
import { CheckCircle2, RefreshCw } from 'lucide-react';

import { useApi } from '../app/api-context';
import { useMe } from '../app/session';
import { Link, navigate } from '../app/router';
import { lagReasonText } from '../components/agent-state';
import { auditColumns, auditRowClass } from '../components/audit-bits';
import { AgentHealthBadge, EnvBadge, SeverityBadge } from '../components/badges';
import { GatewayTiles } from '../components/gateway-bits';
import { NotificationLinks } from '../components/notification-bits';
import { DataTable, type Column } from '../components/data-table';
import { Page, QueryView, Section } from '../components/page';
import { PresenceTable } from '../components/presence-table';
import { t } from '../i18n';
import { isSecurityEvent } from '../lib/audit';
import { readAdminCounts } from '../lib/counts';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { agentHealth, isRevocationLagging, type AgentHealth } from '../lib/health';
import { notificationTitle, severityOf, unreadCritical } from '../lib/notifications';
import { useQuery } from '../lib/use-query';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { MetricCard } from '../ui/metric-card';
import type { TeamServer } from '@jafari-terminal/shared-types/team';

const POLL_MS = 15_000;

/** A clock that ticks with the polls, so «5 min ago» stays honest. */
export function useNow(intervalMs = POLL_MS): number {
  const [now, setNow] = useState(nowUnix);
  useEffect(() => {
    const timer = setInterval(() => setNow(nowUnix()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

interface Lagging {
  server: TeamServer;
  health: AgentHealth;
}

export function OverviewScreen() {
  const api = useApi();
  const me = useMe().member;
  const now = useNow();
  const presence = useQuery(() => api.presence(), 'presence', POLL_MS);
  const fleet = useQuery(
    async () => {
      // The unread list stays: the tile and the section below are about the
      // critical ones, which `AdminCounts` does not count.
      const [servers, trust, members, devices, unread, counts] = await Promise.all([
        api.listServers(),
        api.trust(),
        api.listMembers(),
        api.listDevices(),
        api.listNotifications({ unread: true }),
        readAdminCounts(api, me),
      ]);
      return { servers, trust, members, devices, unread, counts };
    },
    'fleet',
    POLL_MS,
  );
  const events = useQuery(
    async () => (await api.audit({ limit: 100 })).items.filter(isSecurityEvent).slice(0, 10),
    'events',
    POLL_MS,
  );

  const reloadAll = () => {
    presence.reload();
    fleet.reload();
    events.reload();
  };

  const sessions = presence.data;
  const f = fleet.data;
  // The Team Server judges lag against the space's thresholds (`lagging`).
  const lagging: Lagging[] = f
    ? f.servers
        .filter(isRevocationLagging)
        .map((server) => ({ server, health: agentHealth(server) }))
    : [];
  const critical = f ? unreadCritical(f.unread) : [];
  const pendingDevices = f?.devices.filter((d) => d.status === 'pending').length;
  const notEnrolled = f?.servers.filter((s) => !s.agent.enrolled).length ?? 0;

  const lagColumns: Column<Lagging>[] = [
    {
      id: 'server',
      header: t('servers.col.name'),
      cell: ({ server }) => (
        <span className="inline-flex items-center gap-2">
          <EnvBadge env={server.environment} />
          <span className="font-medium">{server.name}</span>
        </span>
      ),
    },
    {
      id: 'state',
      header: t('servers.col.agent'),
      cell: ({ server, health }) => (
        <div className="flex flex-col items-start gap-0.5">
          <AgentHealthBadge health={health} />
          <span className="text-caption text-muted-foreground">{lagReasonText(server)}</span>
        </div>
      ),
    },
    {
      id: 'krl',
      header: t('overview.lag.krl'),
      cell: ({ server }) => (
        <span className="font-mono text-mono">
          {server.agent.krlVersion ?? '—'} /{' '}
          {server.agent.expectedKrlVersion ?? f?.trust.krlVersion}
        </span>
      ),
    },
    {
      id: 'seen',
      header: t('servers.col.lastSeen'),
      cell: ({ server }) => (
        <time title={formatTime(server.agent.lastSeenAt)}>
          {formatAgo(server.agent.lastSeenAt, now)}
        </time>
      ),
    },
  ];

  return (
    <Page
      title={t('nav.overview')}
      subtitle={t('overview.subtitle')}
      actions={
        <IconButton
          label={t('common.refresh')}
          icon={<RefreshCw />}
          busy={presence.refreshing || fleet.refreshing}
          onClick={reloadAll}
        />
      }
    >
      <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
        <MetricCard
          label={t('overview.kpi.connected')}
          value={sessions ? new Set(sessions.map((p) => p.memberId)).size : null}
          secondary={sessions ? t('overview.kpi.sessions', { n: sessions.length }) : undefined}
        />
        <MetricCard
          label={t('overview.kpi.members')}
          value={f ? f.members.filter((m) => m.active).length : null}
          secondary={f ? t('overview.kpi.membersTotal', { n: f.members.length }) : undefined}
          onClick={() => navigate('/members')}
        />
        <MetricCard
          label={t('overview.kpi.pendingDevices')}
          value={pendingDevices ?? null}
          tone={pendingDevices ? 'warning' : 'default'}
          secondary={f ? t('overview.kpi.devicesTotal', { n: f.devices.length }) : undefined}
          onClick={() => navigate('/devices')}
        />
        <MetricCard
          label={t('overview.kpi.servers')}
          value={f ? f.servers.length : null}
          secondary={f ? t('overview.kpi.notEnrolled', { n: notEnrolled }) : undefined}
          onClick={() => navigate('/servers')}
        />
        <MetricCard
          label={t('overview.kpi.lagging')}
          value={f ? lagging.length : null}
          tone={lagging.length ? 'danger' : 'success'}
          secondary={f ? t('overview.kpi.krl', { n: f.trust.krlVersion }) : undefined}
          onClick={() => navigate('/servers')}
        />
        <MetricCard
          label={t('overview.kpi.critical')}
          value={f ? critical.length : null}
          tone={critical.length ? 'danger' : 'success'}
          secondary={f ? t('overview.kpi.unread', { n: f.counts.unreadNotifications }) : undefined}
          onClick={() => navigate('/notifications')}
        />
        <MetricCard
          label={t('overview.kpi.toDecide')}
          value={f ? f.counts.approvalInbox : null}
          tone={f?.counts.approvalInbox ? 'warning' : 'default'}
          onClick={() => navigate('/access')}
        />
        <MetricCard
          label={t('overview.kpi.changes')}
          value={f ? f.counts.pendingChanges : null}
          tone={f?.counts.pendingChanges ? 'warning' : 'default'}
          secondary={
            f ? t('overview.kpi.changesForMe', { n: f.counts.changesAwaitingMe }) : undefined
          }
          onClick={() => navigate('/changes')}
        />
        <GatewayTiles pollMs={POLL_MS} now={now} />
      </div>

      {critical.length > 0 && (
        <Section
          title={t('overview.critical.title')}
          description={t('overview.critical.description')}
          actions={
            <Link
              to="/notifications"
              className="text-caption text-primary underline-offset-4 hover:underline"
            >
              {t('overview.critical.all')}
            </Link>
          }
        >
          <ul className="flex flex-col gap-2">
            {critical.slice(0, 5).map((n) => (
              <li
                key={n.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2"
              >
                <SeverityBadge severity={severityOf(n)} />
                <span className="min-w-0 flex-1 text-body">{notificationTitle(n)}</span>
                <time className="text-caption text-muted-foreground" title={formatTime(n.at)}>
                  {formatAgo(n.at, now)}
                </time>
                <NotificationLinks notification={n} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={t('overview.lag.title')} description={t('overview.lag.description')}>
        <QueryView
          query={fleet}
          skeletonRows={3}
          isEmpty={() => lagging.length === 0}
          empty={
            <EmptyState
              bordered
              fill={false}
              icon={<CheckCircle2 />}
              title={t('overview.lag.none')}
              description={
                notEnrolled > 0
                  ? t('overview.lag.noneButUnenrolled', { n: notEnrolled })
                  : undefined
              }
            />
          }
        >
          {() => (
            <DataTable
              caption={t('overview.lag.title')}
              columns={lagColumns}
              rows={lagging}
              rowKey={(x) => x.server.id}
            />
          )}
        </QueryView>
      </Section>

      <Section title={t('presence.title')} description={t('presence.description')}>
        <QueryView query={presence} skeletonRows={3}>
          {(entries) => <PresenceTable entries={entries} now={now} />}
        </QueryView>
      </Section>

      <Section
        title={t('overview.events.title')}
        description={t('overview.events.description')}
        actions={
          <Link
            to="/audit"
            className="text-caption text-primary underline-offset-4 hover:underline"
          >
            {t('overview.events.all')}
          </Link>
        }
      >
        <QueryView
          query={events}
          skeletonRows={4}
          isEmpty={(items) => items.length === 0}
          empty={<EmptyState bordered fill={false} title={t('overview.events.none')} />}
        >
          {(items) => (
            <DataTable
              caption={t('overview.events.title')}
              columns={auditColumns()}
              rowClassName={auditRowClass}
              rows={items}
              rowKey={(r) => String(r.seq)}
            />
          )}
        </QueryView>
      </Section>
    </Page>
  );
}

/** The auditor's view: presence only, read-only. */
export function PresenceScreen() {
  const api = useApi();
  const now = useNow();
  const presence = useQuery(() => api.presence(), 'presence', POLL_MS);
  return (
    <Page
      title={t('nav.presence')}
      subtitle={t('presence.description')}
      actions={
        <IconButton
          label={t('common.refresh')}
          icon={<RefreshCw />}
          busy={presence.refreshing}
          onClick={presence.reload}
        />
      }
    >
      <QueryView query={presence}>
        {(entries) => <PresenceTable entries={entries} now={now} />}
      </QueryView>
    </Page>
  );
}
