import { useCallback, useMemo, useState } from 'react';
import { Ban, Circle, Film, MonitorPlay, RefreshCw, TerminalSquare } from 'lucide-react';
import type {
  AuditRecord,
  GatewaySession,
  GatewaySessionStatus,
  Page as ApiPage,
} from '@jafari-terminal/shared-types/team';

import type { SessionQuery } from '../api/gateway';
import { errorDetails, errorMessage } from '../api/errors';
import { useApi } from '../app/api-context';
import { canManage } from '../app/nav';
import { Link, navigate, useLocation } from '../app/router';
import { useMe } from '../app/session';
import { AuditKind } from '../components/audit-bits';
import { EnvBadge } from '../components/badges';
import { CodeBlock } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { countActive, FilterField, FilterPanel, FilterToggle } from '../components/filter-panel';
import { FormDialog } from '../components/form-dialog';
import { endReasonText, SessionDuration, SessionStatusBadge } from '../components/gateway-bits';
import { DetailsList } from '../components/layout';
import { CARD_SURFACE, Page, QueryView, Section } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { detailsPreview } from '../lib/audit';
import { formatTime, isoTime } from '../lib/format';
import { formatBytes, recordingPath, sessionPath } from '../lib/gateway';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useSessionAudit } from '../lib/use-session-audit';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { SectionPanel } from '../ui/section-panel';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { TableSkeleton } from '../ui/skeletons';
import { Textarea } from '../ui/textarea';

const PAGE_SIZE = 50;
const POLL_MS = 10_000;
const ANY = '__any';
const REASON_MAX = 500;
const STATUSES: readonly GatewaySessionStatus[] = ['live', 'ended', 'terminated'];

export type ListMode = 'sessions' | 'recordings';

export interface SessionFilters {
  memberId: string;
  serverId: string;
  gatewayId: string;
  status: '' | GatewaySessionStatus;
  recorded: '' | 'yes' | 'no';
  /** `datetime-local` values (local time), '' = open. */
  from: string;
  to: string;
}

export const EMPTY_SESSION_FILTERS: SessionFilters = {
  memberId: '',
  serverId: '',
  gatewayId: '',
  status: '',
  recorded: '',
  from: '',
  to: '',
};

function localToUnix(value: string): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/** Filters → `GatewaySessionQuery` (without the cursor). */
export function filtersToSessionQuery(f: SessionFilters): SessionQuery {
  return {
    memberId: f.memberId || undefined,
    serverId: f.serverId || undefined,
    gatewayId: f.gatewayId || undefined,
    status: f.status || undefined,
    recorded: f.recorded === '' ? undefined : f.recorded === 'yes',
    from: localToUnix(f.from),
    to: localToUnix(f.to),
    limit: PAGE_SIZE,
  };
}

const LOCAL_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/**
 * The filters as the address says them (`/sessions?status=live&from=…`):
 * the URL is the state of the filter bar, so a filtered list can be linked,
 * reloaded and walked back to. Unknown values are ignored, not sent.
 */
export function sessionFiltersFromUrl(search: URLSearchParams): SessionFilters {
  const status = search.get('status') ?? '';
  const recorded = search.get('recorded') ?? '';
  const time = (key: 'from' | 'to') => {
    const value = search.get(key) ?? '';
    return LOCAL_TIME_RE.test(value) ? value : '';
  };
  return {
    memberId: search.get('memberId') ?? '',
    serverId: search.get('serverId') ?? '',
    gatewayId: search.get('gatewayId') ?? '',
    status: (STATUSES as readonly string[]).includes(status)
      ? (status as GatewaySessionStatus)
      : '',
    recorded: recorded === 'yes' || recorded === 'no' ? recorded : '',
    from: time('from'),
    to: time('to'),
  };
}

/** The filters as a query string, in a stable order; empty ones are left out. */
export function sessionFiltersToSearch(filters: SessionFilters): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(EMPTY_SESSION_FILTERS) as (keyof SessionFilters)[]) {
    if (filters[key]) params.set(key, filters[key]);
  }
  return params.toString();
}

/** Sessions (`/sessions`): the list, or one session's details with `?id=`. */
export function SessionsScreen() {
  const id = useLocation().search.get('id');
  return id ? <SessionDetails id={id} /> : <SessionList mode="sessions" />;
}

interface Option {
  id: string;
  label: string;
}

/** Picker options: the full lists for an admin, what the loaded rows show for an auditor. */
function useFilterOptions(rows: readonly GatewaySession[]) {
  const api = useApi();
  const me = useMe();
  const admin = canManage(me.member.role);
  const lists = useQuery(async () => {
    const [gateways, members, servers] = await Promise.all([
      api.listGateways(),
      admin ? api.listMembers() : Promise.resolve(null),
      admin ? api.listServers() : Promise.resolve(null),
    ]);
    return { gateways, members, servers };
  }, `session-filter-lists-${admin}`);
  return useMemo(() => {
    const uniq = (pairs: Option[]) =>
      [...new Map(pairs.map((p) => [p.id, p])).values()].sort((a, b) =>
        a.label.localeCompare(b.label),
      );
    const d = lists.data;
    return {
      members: uniq(
        d?.members?.map((m) => ({ id: m.id, label: m.login })) ??
          rows.map((s) => ({ id: s.memberId, label: s.memberLogin })),
      ),
      servers: uniq(
        d?.servers?.map((s) => ({ id: s.id, label: s.name })) ??
          rows.map((s) => ({ id: s.serverId, label: s.serverName })),
      ),
      gateways: uniq(
        d?.gateways.map((g) => ({ id: g.id, label: g.name })) ??
          rows.map((s) => ({ id: s.gatewayId, label: s.gatewayName })),
      ),
    };
  }, [lists.data, rows]);
}

/** First page polled; «Show more» appends pages by cursor. */
function usePagedSessions(mode: ListMode, filters: SessionFilters) {
  const api = useApi();
  const query = useMemo(() => filtersToSessionQuery(filters), [filters]);
  const key = `${mode}:${JSON.stringify(query)}`;
  const fetchPage = useCallback(
    (cursor?: string): Promise<ApiPage<GatewaySession>> => {
      const q = { ...query, cursor };
      return mode === 'recordings' ? api.listRecordings(q) : api.listGatewaySessions(q);
    },
    [api, mode, query],
  );
  const first = useQuery(() => fetchPage(), key, POLL_MS);
  const [more, setMore] = useState<{ key: string; items: GatewaySession[]; next: string | null }>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>();

  const extra = more?.key === key ? more : undefined;
  const items = useMemo(() => {
    const seen = new Set<string>();
    return [...(first.data?.items ?? []), ...(extra?.items ?? [])].filter((s) =>
      seen.has(s.id) ? false : (seen.add(s.id), true),
    );
  }, [first.data, extra]);
  const next = extra ? extra.next : (first.data?.next ?? null);

  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    setMoreError(undefined);
    try {
      const page = await fetchPage(next);
      setMore({ key, items: [...(extra?.items ?? []), ...page.items], next: page.next });
    } catch (e) {
      setMoreError(e);
    } finally {
      setLoadingMore(false);
    }
  };
  return { first, items, next, loadMore, loadingMore, moreError };
}

function OptionSelect({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value || ANY} onValueChange={(v) => onChange(v === ANY ? '' : v)}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.label}
          </SelectItem>
        ))}
        {value && !options.some((o) => o.id === value) && (
          <SelectItem value={value}>{value}</SelectItem>
        )}
      </SelectContent>
    </Select>
  );
}

/** The session list, also the recordings list (`mode`). */
export function SessionList({ mode }: { mode: ListMode }) {
  const recordings = mode === 'recordings';
  // The address is the state: links (`?status=live&gatewayId=…`), reloads and
  // Back all land on the same filtered list.
  const location = useLocation();
  const search = location.search.toString();
  const filters = useMemo(() => {
    const fromUrl = sessionFiltersFromUrl(new URLSearchParams(search));
    // The recordings list has no «recorded» filter: all of it is recorded.
    return recordings ? { ...fromUrl, recorded: '' as const } : fromUrl;
  }, [search, recordings]);
  const setFilters = (next: SessionFilters) => {
    const qs = sessionFiltersToSearch(next);
    navigate(qs ? `${location.pathname}?${qs}` : location.pathname, { replace: true });
  };
  const pages = usePagedSessions(mode, filters);
  const options = useFilterOptions(pages.items);
  const set = (patch: Partial<SessionFilters>) => setFilters({ ...filters, ...patch });
  const filtered = JSON.stringify(filters) !== JSON.stringify(EMPTY_SESSION_FILTERS);
  const live = pages.items.filter((s) => s.status === 'live').length;

  // Five two-line columns that fit 1024 px: the state with why it ended, the start
  // with the duration, who with the device, where with the gateway, the recording.
  const columns: Column<GatewaySession>[] = [
    {
      id: 'status',
      header: t('sessions.col.status'),
      // A fixed width: a long end reason (Kazakh ones are) wraps to two lines instead of
      // widening the column and pushing «Recording» out of a 1024 px window.
      className: 'w-40',
      cell: (s) => (
        <div className="flex min-w-0 flex-col items-start gap-1">
          <SessionStatusBadge session={s} />
          {s.status !== 'live' && (
            <span
              className="line-clamp-2 text-xs leading-4 text-muted-foreground"
              title={s.endReason}
            >
              {endReasonText(s.endReason)}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'started',
      header: t('sessions.col.started'),
      className: 'w-44 whitespace-nowrap',
      cell: (s) => (
        <div className="flex flex-col gap-0.5">
          <time dateTime={isoTime(s.startedAt)} className="tabular-nums">
            {formatTime(s.startedAt)}
          </time>
          <span className="text-xs leading-4 text-muted-foreground [&_time]:text-xs">
            <SessionDuration session={s} />
          </span>
        </div>
      ),
    },
    {
      id: 'member',
      header: t('sessions.col.member'),
      cell: (s) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">{s.memberLogin}</span>
          <span className="text-xs leading-4 text-muted-foreground">{s.deviceName}</span>
        </div>
      ),
    },
    {
      id: 'target',
      header: t('sessions.col.target'),
      cell: (s) => (
        <div className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <EnvBadge env={s.environment} />
            <span className="font-mono text-mono">
              {s.osUser}@{s.serverName}
            </span>
          </span>
          <span className="text-xs leading-4 whitespace-nowrap text-muted-foreground">
            {t('sessions.via', { gateway: s.gatewayName || s.gatewayId })}
          </span>
        </div>
      ),
    },
    {
      id: 'recording',
      header: t('sessions.col.recording'),
      className: 'w-36',
      numeric: true,
      cell: (s) => <RecordingCell session={s} />,
    },
  ];

  const open = (s: GatewaySession) =>
    navigate(recordings ? recordingPath(s.id) : sessionPath(s.id));
  const reset = () => setFilters(EMPTY_SESSION_FILTERS);

  return (
    <Page
      title={recordings ? t('nav.recordings') : t('nav.sessions')}
      subtitle={recordings ? t('recordings.subtitle') : t('sessions.subtitle')}
      actions={
        <>
          <FilterPanel
            label={t('sessions.filters')}
            active={countActive(filters)}
            onReset={reset}
            status={
              !recordings &&
              live > 0 && (
                <Badge variant="success" role="status">
                  <Circle aria-hidden className="size-2 fill-current" />
                  {t('sessions.liveCount', { n: live })}
                </Badge>
              )
            }
          >
            {!recordings && (
              <FilterToggle
                caption={t('filterPanel.quick')}
                pressed={filters.status === 'live'}
                icon={<Circle aria-hidden className="size-2 fill-current" />}
                onToggle={() => set({ status: filters.status === 'live' ? '' : 'live' })}
              >
                {t('sessions.filter.liveOnly')}
              </FilterToggle>
            )}
            <FilterField label={t('sessions.filter.member')}>
              {(id) => (
                <OptionSelect
                  id={id}
                  value={filters.memberId}
                  options={options.members}
                  onChange={(v) => set({ memberId: v })}
                />
              )}
            </FilterField>
            <FilterField label={t('sessions.filter.server')}>
              {(id) => (
                <OptionSelect
                  id={id}
                  value={filters.serverId}
                  options={options.servers}
                  onChange={(v) => set({ serverId: v })}
                />
              )}
            </FilterField>
            <FilterField label={t('sessions.filter.gateway')}>
              {(id) => (
                <OptionSelect
                  id={id}
                  value={filters.gatewayId}
                  options={options.gateways}
                  onChange={(v) => set({ gatewayId: v })}
                />
              )}
            </FilterField>
            <FilterField label={t('sessions.filter.status')}>
              {(id) => (
                <Select
                  value={filters.status || ANY}
                  onValueChange={(v) =>
                    set({ status: v === ANY ? '' : (v as GatewaySessionStatus) })
                  }
                >
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
                    {STATUSES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(`sessions.status.${s}` as MessageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </FilterField>
            {!recordings && (
              <FilterField label={t('sessions.filter.recorded')}>
                {(id) => (
                  <Select
                    value={filters.recorded || ANY}
                    onValueChange={(v) =>
                      set({ recorded: v === ANY ? '' : (v as SessionFilters['recorded']) })
                    }
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
                      <SelectItem value="yes">{t('sessions.filter.recordedYes')}</SelectItem>
                      <SelectItem value="no">{t('sessions.filter.recordedNo')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </FilterField>
            )}
            <FilterField label={t('sessions.filter.from')}>
              {(id) => (
                <Input
                  id={id}
                  type="datetime-local"
                  value={filters.from}
                  onChange={(e) => set({ from: e.target.value })}
                />
              )}
            </FilterField>
            <FilterField label={t('sessions.filter.to')}>
              {(id) => (
                <Input
                  id={id}
                  type="datetime-local"
                  value={filters.to}
                  onChange={(e) => set({ to: e.target.value })}
                />
              )}
            </FilterField>
          </FilterPanel>
          <IconButton
            label={t('common.refresh')}
            icon={<RefreshCw />}
            busy={pages.first.refreshing}
            onClick={pages.first.reload}
          />
        </>
      }
    >
      {recordings && (
        <Alert role="note" variant="warning" className="shrink-0">
          <AlertDescription className="text-foreground">{t('recordings.secrets')}</AlertDescription>
        </Alert>
      )}
      <QueryView
        query={pages.first}
        skeletonColumns={5}
        isEmpty={() => pages.items.length === 0}
        empty={
          filtered ? (
            <EmptyState kind="filtered" bordered onResetFilter={reset} />
          ) : (
            <EmptyState
              bordered
              icon={recordings ? <Film /> : <TerminalSquare />}
              title={recordings ? t('recordings.empty.title') : t('sessions.empty.title')}
              description={
                recordings ? t('recordings.empty.description') : t('sessions.empty.description')
              }
            />
          )
        }
      >
        {() => (
          <>
            {pages.moreError !== undefined && (
              <ErrorState
                variant="inline"
                message={errorMessage(pages.moreError)}
                details={errorDetails(pages.moreError)}
                onRetry={() => void pages.loadMore()}
              />
            )}
            <DataTable
              fill
              caption={recordings ? t('nav.recordings') : t('nav.sessions')}
              columns={columns}
              rows={pages.items}
              rowKey={(s) => s.id}
              onRowClick={open}
              rowLabel={(s) =>
                t('sessions.rowLabel', {
                  member: s.memberLogin,
                  target: `${s.osUser}@${s.serverName}`,
                  time: formatTime(s.startedAt),
                })
              }
              rowClassName={(s) =>
                s.status === 'live'
                  ? 'bg-success/5 shadow-[inset_3px_0_0_var(--success)]'
                  : undefined
              }
              footer={
                <>
                  <p className="min-w-0 flex-1 tabular-nums">
                    {pages.next
                      ? t('sessions.shownMore', { n: pages.items.length })
                      : t('sessions.shown', { n: pages.items.length })}
                  </p>
                  {pages.next && (
                    <Button
                      variant="outline"
                      loading={pages.loadingMore}
                      onClick={() => void pages.loadMore()}
                    >
                      {t('sessions.more')}
                    </Button>
                  )}
                </>
              }
            />
          </>
        )}
      </QueryView>
    </Page>
  );
}

function RecordingCell({ session: s }: { session: GatewaySession }) {
  if (!s.recorded)
    return <span className="text-subtle-foreground">{t('sessions.notRecorded')}</span>;
  if (s.recordingPurged) {
    return <span className="text-muted-foreground">{t('sessions.recordingPurged')}</span>;
  }
  return (
    <span className="flex flex-col items-end gap-0.5">
      <span>{formatBytes(s.recordingBytes)}</span>
      {s.recordInput && (
        <span
          className="text-xs leading-4 font-medium text-destructive"
          title={t('sessions.withInput.hint')}
        >
          {t('sessions.withInput')}
        </span>
      )}
    </span>
  );
}

// ───────────────────────── details ─────────────────────────

function SessionDetails({ id }: { id: string }) {
  const api = useApi();
  const me = useMe();
  const admin = canManage(me.member.role);
  const query = useQuery(() => api.getGatewaySession(id), `session-${id}`, POLL_MS);
  const audit = useSessionAudit(query.data);
  const [terminating, setTerminating] = useState(false);
  const s = query.data;

  return (
    <Page
      title={t('sessions.details.title')}
      subtitle={s ? `${s.memberLogin} → ${s.osUser}@${s.serverName}` : undefined}
      onBack={() => navigate('/sessions')}
      backLabel={t('sessions.back')}
      actions={
        <>
          {s?.recorded && !s.recordingPurged && (
            <Button variant="outline" onClick={() => navigate(recordingPath(s.id))}>
              <MonitorPlay aria-hidden />
              {t('sessions.openRecording')}
            </Button>
          )}
          {admin && s?.status === 'live' && !s.terminateRequested && (
            <Button variant="destructive" onClick={() => setTerminating(true)}>
              <Ban aria-hidden />
              {t('sessions.terminate.action')}
            </Button>
          )}
        </>
      }
    >
      <QueryView query={query} skeletonRows={8}>
        {(session) => (
          <>
            {session.terminateRequested && (
              <Alert role="status" variant="warning" className="shrink-0">
                <AlertDescription className="text-foreground">
                  {t('sessions.terminate.pending')}
                </AlertDescription>
              </Alert>
            )}
            <SessionFacts session={session} />
            <SessionEvents session={session} audit={audit} />
          </>
        )}
      </QueryView>
      {terminating && s && (
        <TerminateDialog
          session={s}
          onClose={(done) => {
            setTerminating(false);
            if (done) {
              query.reload();
              audit.reload();
            }
          }}
        />
      )}
    </Page>
  );
}

const ID = 'ml-1 font-mono text-xs text-muted-foreground';

/**
 * Everything the contract says about a session, as an even grid of caption / value
 * pairs: twelve facts (3 × 4, 2 × 6 on a narrower panel), then the recording and
 * its SHA-256 at full width.
 */
export function SessionFacts({ session: s }: { session: GatewaySession }) {
  return (
    <div className="shrink-0">
      <SectionPanel title={t('sessions.details.facts')}>
        <DetailsList
          items={[
            {
              label: t('sessions.col.status'),
              value: (
                <span className="inline-flex items-center gap-2">
                  <SessionStatusBadge session={s} />
                  <SessionDuration session={s} />
                </span>
              ),
            },
            {
              label: t('sessions.col.member'),
              value: (
                <>
                  {s.memberLogin} <span className={ID}>{s.memberId}</span>
                </>
              ),
            },
            {
              label: t('sessions.device'),
              value: (
                <>
                  {s.deviceName} <span className={ID}>{s.deviceId}</span>
                </>
              ),
            },
            {
              label: t('sessions.col.target'),
              value: (
                <span className="inline-flex items-center gap-2">
                  <EnvBadge env={s.environment} />
                  {s.serverName}
                </span>
              ),
            },
            { label: t('sessions.osUser'), value: s.osUser, mono: true },
            {
              label: t('sessions.col.gateway'),
              value: (
                <Link
                  to={`/gateways?id=${encodeURIComponent(s.gatewayId)}`}
                  className="font-medium text-primary underline-offset-4 hover:underline"
                >
                  {s.gatewayName || s.gatewayId}
                </Link>
              ),
            },
            { label: t('sessions.clientAddress'), value: s.clientAddress, mono: true },
            {
              label: t('sessions.col.started'),
              value: <span className="tabular-nums">{formatTime(s.startedAt)}</span>,
            },
            {
              label: t('sessions.deadline'),
              value: <span className="tabular-nums">{formatTime(s.deadline)}</span>,
            },
            {
              label: t('sessions.ended'),
              value: <span className="tabular-nums">{formatTime(s.endedAt)}</span>,
            },
            {
              label: t('sessions.col.endReason'),
              value:
                s.status === 'live' ? (
                  '—'
                ) : (
                  <>
                    {endReasonText(s.endReason)} <span className={ID}>{s.endReason}</span>
                  </>
                ),
            },
            {
              label: t('sessions.serials'),
              value: t('sessions.serials.value', {
                user: s.userCertSerial,
                session: s.sessionCertSerial,
              }),
              mono: true,
            },
            {
              label: t('sessions.col.recording'),
              full: true,
              value: !s.recorded ? (
                t('sessions.notRecorded')
              ) : (
                <span className="flex flex-col gap-0.5">
                  <span>
                    {s.recordingPurged
                      ? t('sessions.recordingPurged')
                      : t('sessions.recordingSize', {
                          size: formatBytes(s.recordingBytes),
                          chunks: s.recordingChunks,
                        })}
                  </span>
                  {s.recordInput && (
                    <span className="text-xs leading-4 font-medium text-destructive">
                      {t('sessions.withInput.hint')}
                    </span>
                  )}
                </span>
              ),
            },
            s.recorded && s.recordingSha256
              ? {
                  label: t('recordings.sha256'),
                  full: true,
                  value: (
                    <CodeBlock value={s.recordingSha256} copyLabel={t('recordings.copySha')} />
                  ),
                }
              : null,
          ]}
        />
      </SectionPanel>
    </div>
  );
}

function SessionEvents({
  session,
  audit,
}: {
  session: GatewaySession;
  audit: ReturnType<typeof useSessionAudit>;
}) {
  const columns: Column<AuditRecord>[] = [
    {
      id: 'at',
      header: t('audit.col.at'),
      className: 'w-44 whitespace-nowrap',
      cell: (r) => (
        <time dateTime={isoTime(r.at)} className="tabular-nums">
          {formatTime(r.at)}
        </time>
      ),
    },
    {
      id: 'kind',
      header: t('audit.col.kind'),
      className: 'w-[38%]',
      cell: (r) => <AuditKind record={r} />,
    },
    {
      id: 'details',
      header: t('audit.col.details'),
      cell: (r) => <EventDetails record={r} />,
    },
  ];
  return (
    <Section
      className="flex-[1_0_auto]"
      title={t('sessions.details.events')}
      description={t('sessions.details.eventsHint')}
      actions={
        <Link
          to={`/audit?kind=${encodeURIComponent('gateway.session.*')}&memberId=${encodeURIComponent(session.memberId)}&serverId=${encodeURIComponent(session.serverId)}`}
          className="text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          {t('sessions.details.inAudit')}
        </Link>
      }
    >
      {audit.loading ? (
        <div className={cn(CARD_SURFACE, 'flex min-w-0 flex-[1_0_auto] flex-col overflow-hidden')}>
          <TableSkeleton rows={3} columns={3} className="flex-none" />
        </div>
      ) : audit.data === undefined ? (
        <ErrorState
          message={errorMessage(audit.error)}
          details={errorDetails(audit.error)}
          onRetry={audit.reload}
          className={CARD_SURFACE}
        />
      ) : (
        <>
          {audit.data.denied.length > 0 && (
            <Alert role="note" variant="warning" className="shrink-0">
              <AlertDescription className="font-medium text-foreground">
                {t('sessions.details.denied', { n: audit.data.denied.length })}
              </AlertDescription>
            </Alert>
          )}
          {audit.data.records.length ? (
            <DataTable
              fill
              caption={t('sessions.details.events')}
              columns={columns}
              rows={audit.data.records}
              rowKey={(r) => String(r.seq)}
              rowClassName={(r) =>
                r.kind === 'gateway.session.denied_request' ? 'bg-warning/5' : undefined
              }
            />
          ) : (
            <EmptyState bordered title={t('sessions.details.noEvents')} />
          )}
        </>
      )}
    </Section>
  );
}

function EventDetails({ record: r }: { record: AuditRecord }) {
  const d = r.details ?? {};
  const str = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  if (r.kind === 'gateway.session.denied_request') {
    const key = `sessions.request.${str('request')}`;
    return (
      <span>
        <span className="font-medium">{hasMessage(key) ? t(key) : str('request')}</span>{' '}
        <span className="font-mono text-mono text-muted-foreground">{str('detail')}</span>
      </span>
    );
  }
  if (r.kind === 'gateway.session.terminate_requested') {
    return (
      <span>
        {t('sessions.details.terminatedBy', { by: str('by') || '—' })}
        {str('reason') && <> — «{str('reason')}»</>}
      </span>
    );
  }
  if (r.kind === 'recording.download') {
    return (
      <span>
        {t('sessions.details.downloadedBy', { by: str('by') || '—', ip: str('ip') || '—' })}
      </span>
    );
  }
  if (r.kind === 'gateway.session.ended' || r.kind === 'gateway.session.terminated') {
    return <span>{endReasonText(str('reason'))}</span>;
  }
  return (
    <span
      className="line-clamp-2 text-xs leading-4 break-words text-muted-foreground"
      title={detailsPreview(d)}
    >
      {detailsPreview(d)}
    </span>
  );
}

function TerminateDialog({
  session,
  onClose,
}: {
  session: GatewaySession;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const error = !reason.trim()
    ? t('sessions.terminate.reasonRequired')
    : [...reason].length > REASON_MAX
      ? t('sessions.terminate.reasonLong')
      : undefined;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('sessions.terminate.title', {
        member: session.memberLogin,
        target: `${session.osUser}@${session.serverName}`,
      })}
      description={t('sessions.terminate.description')}
      submitLabel={t('sessions.terminate.confirm')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={() => {
        setTried(true);
        if (error) return;
        void action
          .run(
            () => api.terminateGatewaySession(session.id, reason.trim()),
            t('sessions.terminate.requested'),
          )
          .then((ok) => ok && onClose(true));
      }}
    >
      <Field
        label={t('sessions.terminate.reason')}
        hint={t('sessions.terminate.reasonHint')}
        error={tried ? error : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={3}
            autoFocus
            value={reason}
            maxLength={REASON_MAX}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
