import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  BellRing,
  CheckCircle2,
  ChevronRight,
  GitPullRequestArrow,
  Laptop,
  MonitorSmartphone,
  RefreshCw,
  Router,
  Server,
  ServerCrash,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  UserCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { AuditRecord, TeamServer } from '@jafari-terminal/shared-types/team';

import { errorDetails, errorMessage } from '../api/errors';
import { useApi } from '../app/api-context';
import { Link } from '../app/router';
import { useMe } from '../app/session';
import { useOpenNotifications } from '../app/shell';
import { lagReasonText } from '../components/agent-state';
import { AuditKind, auditRowClass } from '../components/audit-bits';
import { AgentHealthBadge, AuditSourceBadge, EnvBadge } from '../components/badges';
import { DataTable, type Column } from '../components/data-table';
import { PanelGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { NotificationLinks } from '../components/notification-bits';
import { Page, QueryView } from '../components/page';
import { PresenceTable, TABLE_IN_PANEL } from '../components/presence-table';
import { t } from '../i18n';
import { detailsPreview, isSecurityEvent } from '../lib/audit';
import { readAdminCounts } from '../lib/counts';
import { formatAgo, formatTime, isoTime, nowUnix } from '../lib/format';
import { staleGateways } from '../lib/gateway';
import { agentHealth, isRevocationLagging, type AgentHealth } from '../lib/health';
import { notificationTitle, unreadCritical } from '../lib/notifications';
import { useQuery, type QueryState } from '../lib/use-query';
import { useServerTable } from '../lib/use-server-table';
import { cn, titleIfTruncated } from '../lib/utils';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { MetricTile, type MetricTone } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';
import { SectionPanel } from '../ui/section-panel';
import { Skeleton } from '../ui/skeleton';
import { TableSkeleton } from '../ui/skeletons';

const POLL_MS = 15_000;
/** Rows of the two list panels of the first row: both are six rows tall at most. */
const LIST_ROWS = 6;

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

const TONE_TEXT: Record<MetricTone, string> = {
  default: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
  info: 'text-info',
};

/** The icon chip of a list row: the same shape as `MetricTile`'s, one step smaller. */
function RowChip({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-9 shrink-0 items-center justify-center rounded-xl bg-current/10',
        className,
      )}
    >
      <Icon className="size-4.5" />
    </span>
  );
}

interface AttentionItem {
  id: string;
  icon: LucideIcon;
  label: string;
  hint?: string;
  /** `undefined` while loading, `null` when the figure could not be read. */
  value: number | null | undefined;
  /** The colour of a non-zero figure. */
  tone: 'warning' | 'danger';
  /** A section's address, or an action (the notifications panel of the sidebar). */
  to: string | (() => void);
}

/**
 * «Needs attention»: the queues and failures an administrator acts on, one per row,
 * each a link to its section. The label is never truncated (the reason these are
 * rows and not tiles); a zero is muted, a non-zero figure takes the row's tone.
 * Rows share the panel's height, so the list always ends at the panel's bottom.
 */
function AttentionList({ items }: { items: readonly AttentionItem[] }) {
  return (
    <ul className="flex min-h-0 flex-1 flex-col divide-y divide-border">
      {items.map((item) => {
        const active = typeof item.value === 'number' && item.value > 0;
        return (
          <li key={item.id} className="flex min-h-14 flex-1 flex-col">
            <RowTarget
              to={item.to}
              className="group/row flex min-w-0 flex-1 items-center gap-3 px-4 py-2 outline-none transition-colors hover:bg-muted/50 focus-visible:bg-selection"
            >
              <RowChip
                icon={item.icon}
                className={active ? TONE_TEXT[item.tone] : 'text-muted-foreground'}
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm leading-5 font-medium">{item.label}</span>
                {item.hint && (
                  <span
                    className="truncate text-xs leading-4 text-muted-foreground"
                    onMouseEnter={titleIfTruncated}
                  >
                    {item.hint}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  'min-w-8 shrink-0 text-right text-lg leading-7 font-semibold tabular-nums',
                  active ? TONE_TEXT[item.tone] : 'text-subtle-foreground',
                )}
              >
                {item.value === undefined ? (
                  <Skeleton className="ml-auto h-5 w-6" />
                ) : (
                  (item.value ?? '—')
                )}
              </span>
              <ChevronRight
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground transition-transform group-hover/row:translate-x-0.5"
              />
            </RowTarget>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The three states of a panel's body: skeleton rows, a centred error, the content.
 * They live inside the `SectionPanel`, so the panel (title, size) never changes.
 */
function PanelQuery<T>({
  query,
  rows = 3,
  columns = 3,
  children,
}: {
  query: QueryState<T>;
  rows?: number;
  columns?: number;
  children: (data: T) => ReactNode;
}) {
  if (query.loading) {
    return <TableSkeleton rows={rows} columns={columns} className="flex-none" />;
  }
  if (query.data === undefined) {
    return (
      <ErrorState
        message={errorMessage(query.error)}
        details={errorDetails(query.error)}
        onRetry={query.reload}
        retrying={query.refreshing}
        className="min-h-48"
      />
    );
  }
  return (
    <>
      {query.error !== undefined && (
        <ErrorState
          variant="inline"
          className="m-4 mb-0"
          message={errorMessage(query.error)}
          details={errorDetails(query.error)}
          onRetry={query.reload}
          retrying={query.refreshing}
        />
      )}
      {children(query.data)}
    </>
  );
}

/** A link to a section, or a button for an action (opening the notifications panel). */
function RowTarget({
  to,
  className,
  children,
}: {
  to: string | (() => void);
  className: string;
  children: ReactNode;
}) {
  if (typeof to === 'string') {
    return (
      <Link to={to} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <button type="button" onClick={to} className={cn(className, 'cursor-pointer text-left')}>
      {children}
    </button>
  );
}

/** «See all» in a panel header. */
function PanelLink({ to, children }: { to: string | (() => void); children: ReactNode }) {
  return (
    <RowTarget
      to={to}
      className="rounded-md text-sm font-medium whitespace-nowrap text-primary underline-offset-4 outline-none hover:underline focus-visible:underline"
    >
      {children}
    </RowTarget>
  );
}

/** A counter in a panel header. */
function PanelCount({ children }: { children: ReactNode }) {
  return (
    <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">{children}</span>
  );
}

/** A one-line panel subtitle that keeps the full explanation in its tooltip. */
function Brief({ text, full }: { text: string; full: string }) {
  return <span title={full}>{text}</span>;
}

/**
 * The administrators' dashboard: four inventory tiles, then equal panels in two
 * columns («needs attention» and unread critical notifications; revocation lag
 * and who is connected), then the recent security events across the full width,
 * down to the bottom of the page.
 */
export function OverviewScreen() {
  const api = useApi();
  const me = useMe().member;
  const openNotifications = useOpenNotifications();
  const now = useNow();
  const presenceRef = useRef<HTMLDivElement>(null);
  const presence = useQuery(() => api.presence(), 'presence', POLL_MS);
  const fleet = useQuery(
    async () => {
      // The unread list stays: the row and the panel below are about the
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
  // A query of their own, so the Overview stays whole if the server has no gateway routes.
  const gateways = useQuery(() => api.listGateways(), 'overview-gateways', POLL_MS);
  const events = useQuery(
    async () => (await api.audit({ limit: 100 })).items.filter(isSecurityEvent).slice(0, 10),
    'events',
    POLL_MS,
  );

  const reloadAll = () => {
    presence.reload();
    fleet.reload();
    gateways.reload();
    events.reload();
  };

  const sessions = presence.data;
  const f = fleet.data;
  const gw = gateways.data;
  // The Team Server judges lag against the space's thresholds (`lagging`).
  const lagging: Lagging[] = f
    ? f.servers
        .filter(isRevocationLagging)
        .map((server) => ({ server, health: agentHealth(server) }))
    : [];
  const critical = f ? unreadCritical(f.unread) : [];
  const notEnrolled = f?.servers.filter((s) => !s.agent.enrolled).length ?? 0;
  const stale = gw ? staleGateways(gw, now) : [];
  /** A figure of the fleet query: loading, failed («—») or the number. */
  const figure = (value: number | undefined) =>
    fleet.loading ? undefined : f ? (value ?? null) : null;

  const attention: AttentionItem[] = [
    {
      id: 'devices',
      icon: Laptop,
      label: t('overview.kpi.pendingDevices'),
      hint: f ? t('overview.kpi.devicesTotal', { n: f.devices.length }) : undefined,
      value: figure(f?.devices.filter((d) => d.status === 'pending').length),
      tone: 'warning',
      to: '/devices',
    },
    {
      id: 'toDecide',
      icon: UserCheck,
      label: t('overview.kpi.toDecide'),
      hint: t('overview.attention.toDecideHint'),
      value: figure(f?.counts.approvalInbox),
      tone: 'warning',
      to: '/access',
    },
    {
      id: 'changes',
      icon: GitPullRequestArrow,
      label: t('overview.kpi.changes'),
      hint: f ? t('overview.kpi.changesForMe', { n: f.counts.changesAwaitingMe }) : undefined,
      value: figure(f?.counts.pendingChanges),
      tone: 'warning',
      to: '/changes',
    },
    {
      id: 'critical',
      icon: BellRing,
      label: t('overview.kpi.critical'),
      hint: f ? t('overview.kpi.unread', { n: f.counts.unreadNotifications }) : undefined,
      value: figure(critical.length),
      tone: 'danger',
      to: openNotifications,
    },
    {
      id: 'lagging',
      icon: ServerCrash,
      label: t('overview.kpi.lagging'),
      hint: f ? t('overview.kpi.krl', { n: f.trust.krlVersion }) : undefined,
      value: figure(lagging.length),
      tone: 'danger',
      to: '/servers',
    },
    {
      id: 'gateways',
      icon: Router,
      label: t('overview.kpi.staleGateways'),
      hint: stale.length
        ? stale.map((g) => g.name).join(', ')
        : gw
          ? t('overview.kpi.staleGatewaysNone')
          : gateways.error
            ? t('overview.kpi.gatewaysUnavailable')
            : undefined,
      value: gateways.loading ? undefined : gw ? stale.length : null,
      tone: 'danger',
      to: '/gateways',
    },
  ];

  const lagColumns: Column<Lagging>[] = [
    {
      id: 'server',
      header: t('servers.col.name'),
      sortValue: ({ server }) => server.name,
      cell: ({ server }) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <EnvBadge env={server.environment} />
            <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
              {server.name}
            </span>
          </span>
          <time
            className="text-xs whitespace-nowrap text-muted-foreground"
            title={formatTime(server.agent.lastSeenAt)}
          >
            {t('servers.col.lastSeen')}: {formatAgo(server.agent.lastSeenAt, now)}
          </time>
        </div>
      ),
    },
    {
      id: 'state',
      header: t('servers.col.agent'),
      cell: ({ server, health }) => (
        <div className="flex flex-col items-start gap-0.5">
          <AgentHealthBadge health={health} />
          <span className="text-xs text-muted-foreground">{lagReasonText(server)}</span>
        </div>
      ),
    },
    {
      id: 'krl',
      header: <span title={t('overview.lag.krl')}>{t('overview.lag.krlShort')}</span>,
      className: 'w-24',
      numeric: true,
      cell: ({ server }) => (
        <span
          className="font-mono text-mono whitespace-nowrap"
          aria-label={t('overview.lag.krlOf', {
            agent: server.agent.krlVersion ?? '—',
            space: server.agent.expectedKrlVersion ?? f?.trust.krlVersion ?? '—',
          })}
        >
          {server.agent.krlVersion ?? '—'} /{' '}
          {server.agent.expectedKrlVersion ?? f?.trust.krlVersion}
        </span>
      ),
    },
  ];

  const eventColumns: Column<AuditRecord>[] = [
    {
      id: 'at',
      header: t('audit.col.at'),
      className: 'w-44',
      cell: (r) => (
        <div className="flex flex-col items-start gap-1">
          <time dateTime={isoTime(r.at)} className="whitespace-nowrap">
            {formatTime(r.at)}
          </time>
          <AuditSourceBadge source={r.source} />
        </div>
      ),
    },
    {
      id: 'kind',
      header: t('audit.col.kind'),
      cell: (r) => <AuditKind record={r} />,
    },
    {
      id: 'who',
      header: t('overview.events.who'),
      className: 'w-[22%]',
      cell: (r) =>
        r.memberLogin || r.serverName ? (
          <div className="flex min-w-0 flex-col gap-0.5">
            {r.memberLogin && (
              <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
                {r.memberLogin}
              </span>
            )}
            {r.serverName && (
              <span
                className={cn(
                  'flex min-w-0 items-center gap-2',
                  r.memberLogin && 'text-xs text-muted-foreground',
                )}
              >
                {r.environment && <EnvBadge env={r.environment} />}
                <span className="truncate" onMouseEnter={titleIfTruncated}>
                  {r.serverName}
                </span>
              </span>
            )}
          </div>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    {
      id: 'details',
      header: t('audit.col.details'),
      className: 'w-[30%]',
      cell: (r) => (
        <span
          className="line-clamp-2 text-xs break-words text-muted-foreground"
          title={detailsPreview(r.details)}
        >
          {detailsPreview(r.details)}
        </span>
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
          busy={presence.refreshing || fleet.refreshing || gateways.refreshing}
          onClick={reloadAll}
        />
      }
    >
      <StatGrid>
        <MetricTile
          icon={Activity}
          tone="success"
          label={t('overview.tile.connected')}
          value={sessions ? new Set(sessions.map((p) => p.memberId)).size : null}
          hint={sessions ? t('overview.kpi.sessions', { n: sessions.length }) : ''}
          loading={presence.loading}
          onClick={() => presenceRef.current?.scrollIntoView({ block: 'nearest' })}
        />
        <MetricTile
          icon={Users}
          label={t('overview.tile.members')}
          value={f ? f.members.filter((m) => m.active).length : null}
          hint={f ? t('overview.kpi.membersTotal', { n: f.members.length }) : ''}
          loading={fleet.loading}
          to="/members"
        />
        <MetricTile
          icon={Server}
          label={t('overview.tile.servers')}
          value={f ? f.servers.length : null}
          hint={f ? t('overview.kpi.notEnrolled', { n: notEnrolled }) : ''}
          loading={fleet.loading}
          to="/servers"
        />
        <MetricTile
          icon={SquareTerminal}
          tone="info"
          label={t('overview.tile.gatewaySessions')}
          value={gw ? gw.reduce((sum, g) => sum + g.liveSessions, 0) : null}
          hint={
            gw
              ? t('overview.kpi.gateways', { n: gw.length })
              : gateways.error
                ? t('overview.kpi.gatewaysUnavailable')
                : ''
          }
          loading={gateways.loading}
          to="/sessions?status=live"
        />
      </StatGrid>

      <PanelGrid fill minWidth={420}>
        <SectionPanel
          flush
          icon={<ShieldAlert />}
          title={t('overview.attention.title')}
          subtitle={t('overview.attention.subtitle')}
        >
          <AttentionList items={attention} />
        </SectionPanel>

        <SectionPanel
          flush
          icon={<BellRing />}
          title={t('overview.critical.title')}
          subtitle={
            <Brief text={t('overview.critical.short')} full={t('overview.critical.description')} />
          }
          actions={<PanelLink to={openNotifications}>{t('overview.critical.all')}</PanelLink>}
        >
          <PanelQuery query={fleet} rows={LIST_ROWS} columns={2}>
            {() =>
              critical.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle2 />}
                  title={t('overview.critical.none')}
                  description={t('overview.critical.noneHint')}
                />
              ) : (
                <ul className="flex min-h-0 flex-1 flex-col divide-y divide-border">
                  {critical.slice(0, LIST_ROWS).map((n) => (
                    <li
                      key={n.id}
                      className="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 py-2"
                    >
                      <RowChip icon={ShieldAlert} className="text-destructive" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="text-sm leading-5 font-medium">
                          {notificationTitle(n)}
                        </span>
                        <span className="line-clamp-2 text-xs leading-4 break-words text-muted-foreground">
                          {n.title}
                        </span>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-0.5">
                        <time
                          className="text-xs leading-4 whitespace-nowrap text-muted-foreground"
                          title={formatTime(n.at)}
                        >
                          {formatAgo(n.at, now)}
                        </time>
                        <NotificationLinks notification={n} />
                      </div>
                    </li>
                  ))}
                </ul>
              )
            }
          </PanelQuery>
        </SectionPanel>

        <SectionPanel
          flush
          icon={<ServerCrash />}
          title={t('overview.lag.title')}
          subtitle={<Brief text={t('overview.lag.short')} full={t('overview.lag.description')} />}
          actions={f && <PanelCount>{t('overview.lag.count', { n: lagging.length })}</PanelCount>}
        >
          <PanelQuery query={fleet}>
            {() =>
              lagging.length === 0 ? (
                <EmptyState
                  icon={<ShieldCheck />}
                  title={t('overview.lag.none')}
                  description={
                    notEnrolled > 0
                      ? t('overview.lag.noneButUnenrolled', { n: notEnrolled })
                      : undefined
                  }
                />
              ) : (
                <DataTable
                  caption={t('overview.lag.title')}
                  columns={lagColumns}
                  rows={lagging}
                  rowKey={(x) => x.server.id}
                  className={TABLE_IN_PANEL}
                />
              )
            }
          </PanelQuery>
        </SectionPanel>

        <div ref={presenceRef} className="min-w-0">
          <SectionPanel
            flush
            icon={<MonitorSmartphone />}
            title={t('presence.title')}
            subtitle={
              <Brief text={t('overview.presence.short')} full={t('presence.description')} />
            }
            actions={
              sessions && (
                <PanelCount>{t('overview.presence.count', { n: sessions.length })}</PanelCount>
              )
            }
          >
            <PanelQuery query={presence}>
              {(entries) => <PresenceTable entries={entries} now={now} compact inPanel />}
            </PanelQuery>
          </SectionPanel>
        </div>

        <SectionPanel
          flush
          icon={<ShieldCheck />}
          title={t('overview.events.title')}
          subtitle={t('overview.events.description')}
          actions={<PanelLink to="/audit">{t('overview.events.all')}</PanelLink>}
        >
          <PanelQuery query={events} rows={4} columns={4}>
            {(items) =>
              items.length === 0 ? (
                <EmptyState title={t('overview.events.none')} />
              ) : (
                <DataTable
                  caption={t('overview.events.title')}
                  columns={eventColumns}
                  rowClassName={auditRowClass}
                  rows={items}
                  rowKey={(r) => String(r.seq)}
                  className={TABLE_IN_PANEL}
                />
              )
            }
          </PanelQuery>
        </SectionPanel>
      </PanelGrid>
    </Page>
  );
}

/**
 * The auditor's view: who is connected, read-only. Four tiles, a search over the
 * member, device, server and OS user, and the table down to the bottom of the page.
 * The server searches, sorts, pages and counts (`GET /admin/presence?page=`).
 */
export function PresenceScreen() {
  const api = useApi();
  const now = useNow();
  const table = useServerTable({
    key: 'presence',
    fetch: (q) => api.pagePresence(q),
    initialFilters: {},
    pollMs: POLL_MS,
  });
  const presence = table.query;
  const page = presence.data;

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
      <StatGrid>
        <MetricTile
          icon={Users}
          tone="success"
          label={t('presence.kpi.members')}
          value={table.count('members') ?? null}
          hint={t('presence.kpi.membersHint')}
          loading={presence.loading}
        />
        <MetricTile
          icon={Activity}
          label={t('presence.kpi.sessions')}
          value={page ? page.unfiltered : null}
          hint={t('presence.kpi.sessionsHint')}
          loading={presence.loading}
        />
        <MetricTile
          icon={Server}
          label={t('presence.kpi.servers')}
          value={table.count('servers') ?? null}
          hint={t('presence.kpi.serversHint')}
          loading={presence.loading}
        />
        <MetricTile
          icon={Laptop}
          tone="info"
          label={t('presence.kpi.devices')}
          value={table.count('devices') ?? null}
          hint={t('presence.kpi.devicesHint')}
          loading={presence.loading}
        />
      </StatGrid>
      <Toolbar
        actions={
          page && (
            <ToolbarCount>
              {table.narrowed
                ? t('presence.shown', { shown: page.total, total: page.unfiltered })
                : t('overview.presence.count', { n: page.unfiltered })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={table.search}
          onValueChange={table.setSearch}
          placeholder={t('presence.search')}
          aria-label={t('presence.search')}
          disabled={!page?.unfiltered}
        />
      </Toolbar>
      <QueryView
        query={presence}
        skeletonColumns={4}
        isEmpty={(p) => p.unfiltered === 0}
        empty={
          <EmptyState
            bordered
            fill
            icon={<Activity />}
            title={t('presence.empty.title')}
            description={t('presence.empty.description')}
          />
        }
      >
        {() => (
          <PresenceTable
            entries={table.rows}
            now={now}
            fill
            onResetFilter={table.reset}
            server={{
              sort: table.sort,
              onSortChange: table.onSortChange,
              pagination: table.pagination,
              busy: presence.refreshing,
            }}
          />
        )}
      </QueryView>
    </Page>
  );
}
