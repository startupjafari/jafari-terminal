import { useCallback, useId, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  Ban,
  Film,
  FilterX,
  MonitorPlay,
  RefreshCw,
  TerminalSquare,
} from 'lucide-react';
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
import { FormDialog } from '../components/form-dialog';
import {
  DetailRow,
  endReasonText,
  SessionDuration,
  SessionStatusBadge,
} from '../components/gateway-bits';
import { Page, QueryView, Section } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { detailsPreview } from '../lib/audit';
import { formatTime, isoTime } from '../lib/format';
import { formatBytes, recordingPath, sessionPath } from '../lib/gateway';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useSessionAudit } from '../lib/use-session-audit';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { LoadingState } from '../ui/loading-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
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

function FilterField({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-caption text-muted-foreground">
        {label}
      </Label>
      {children(id)}
    </div>
  );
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

  const columns: Column<GatewaySession>[] = [
    {
      id: 'status',
      header: t('sessions.col.status'),
      cell: (s) => <SessionStatusBadge session={s} />,
    },
    {
      id: 'started',
      header: t('sessions.col.started'),
      className: 'whitespace-nowrap',
      cell: (s) => <time dateTime={isoTime(s.startedAt)}>{formatTime(s.startedAt)}</time>,
    },
    {
      id: 'duration',
      header: t('sessions.col.duration'),
      className: 'whitespace-nowrap',
      cell: (s) => <SessionDuration session={s} />,
    },
    {
      id: 'member',
      header: t('sessions.col.member'),
      cell: (s) => (
        <div className="min-w-0">
          <p className="font-medium">{s.memberLogin}</p>
          <p className="truncate text-caption text-muted-foreground">{s.deviceName}</p>
        </div>
      ),
    },
    {
      id: 'target',
      header: t('sessions.col.target'),
      cell: (s) => (
        <span className="inline-flex items-center gap-2 whitespace-nowrap">
          <EnvBadge env={s.environment} />
          <span className="font-mono text-mono">
            {s.osUser}@{s.serverName}
          </span>
        </span>
      ),
    },
    {
      id: 'gateway',
      header: t('sessions.col.gateway'),
      cell: (s) => s.gatewayName || <span className="font-mono text-mono">{s.gatewayId}</span>,
    },
    {
      id: 'recording',
      header: t('sessions.col.recording'),
      cell: (s) => <RecordingCell session={s} />,
    },
    {
      id: 'end',
      header: t('sessions.col.endReason'),
      cell: (s) =>
        s.status === 'live' ? (
          <span className="text-subtle-foreground">—</span>
        ) : (
          <span title={s.endReason}>{endReasonText(s.endReason)}</span>
        ),
    },
  ];

  const open = (s: GatewaySession) =>
    navigate(recordings ? recordingPath(s.id) : sessionPath(s.id));

  return (
    <Page
      title={recordings ? t('nav.recordings') : t('nav.sessions')}
      subtitle={recordings ? t('recordings.subtitle') : t('sessions.subtitle')}
      actions={
        <IconButton
          label={t('common.refresh')}
          icon={<RefreshCw />}
          busy={pages.first.refreshing}
          onClick={pages.first.reload}
        />
      }
    >
      {recordings && (
        <p
          role="note"
          className="max-w-3xl rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption"
        >
          {t('recordings.secrets')}
        </p>
      )}
      <form
        role="search"
        aria-label={t('sessions.filters')}
        className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] items-end gap-3 rounded-xl border border-border bg-card p-3"
        onSubmit={(e) => e.preventDefault()}
      >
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
              onValueChange={(v) => set({ status: v === ANY ? '' : (v as GatewaySessionStatus) })}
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
        <div>
          <Button
            type="button"
            variant="outline"
            disabled={!filtered}
            onClick={() => setFilters(EMPTY_SESSION_FILTERS)}
          >
            <FilterX aria-hidden />
            {t('audit.filter.reset')}
          </Button>
        </div>
      </form>
      {!recordings && live > 0 && (
        <p role="status" className="text-caption text-success">
          {t('sessions.liveCount', { n: live })}
        </p>
      )}
      <QueryView
        query={pages.first}
        isEmpty={() => pages.items.length === 0}
        empty={
          filtered ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => setFilters(EMPTY_SESSION_FILTERS)}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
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
            <DataTable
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
            />
            {pages.moreError !== undefined && (
              <ErrorState
                variant="inline"
                message={errorMessage(pages.moreError)}
                details={errorDetails(pages.moreError)}
                onRetry={() => void pages.loadMore()}
              />
            )}
            {pages.next && (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  loading={pages.loadingMore}
                  onClick={() => void pages.loadMore()}
                >
                  {t('sessions.more')}
                </Button>
              </div>
            )}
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
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      {formatBytes(s.recordingBytes)}
      {s.recordInput && (
        <span
          className="text-caption font-medium text-destructive"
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
      actions={
        <>
          <Button variant="outline" onClick={() => navigate('/sessions')}>
            <ArrowLeft aria-hidden />
            {t('sessions.back')}
          </Button>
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
              <p
                role="status"
                className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body"
              >
                {t('sessions.terminate.pending')}
              </p>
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

export function SessionFacts({ session: s }: { session: GatewaySession }) {
  return (
    <Section title={t('sessions.details.facts')}>
      <dl className="grid grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-xl border border-border bg-card p-4">
        <DetailRow label={t('sessions.col.status')}>
          <span className="inline-flex items-center gap-2">
            <SessionStatusBadge session={s} />
            <SessionDuration session={s} />
          </span>
        </DetailRow>
        <DetailRow label={t('sessions.col.member')}>
          {s.memberLogin}{' '}
          <span className="font-mono text-mono text-muted-foreground">{s.memberId}</span>
        </DetailRow>
        <DetailRow label={t('sessions.device')}>
          {s.deviceName}{' '}
          <span className="font-mono text-mono text-muted-foreground">{s.deviceId}</span>
        </DetailRow>
        <DetailRow label={t('sessions.col.target')}>
          <span className="inline-flex items-center gap-2">
            <EnvBadge env={s.environment} />
            {s.serverName}
          </span>
        </DetailRow>
        <DetailRow label={t('sessions.osUser')}>
          <span className="font-mono text-mono">{s.osUser}</span>
        </DetailRow>
        <DetailRow label={t('sessions.col.gateway')}>
          <Link
            to={`/gateways?id=${encodeURIComponent(s.gatewayId)}`}
            className="text-primary underline-offset-4 hover:underline"
          >
            {s.gatewayName || s.gatewayId}
          </Link>
        </DetailRow>
        <DetailRow label={t('sessions.clientAddress')}>
          <span className="font-mono text-mono">{s.clientAddress}</span>
        </DetailRow>
        <DetailRow label={t('sessions.col.started')}>{formatTime(s.startedAt)}</DetailRow>
        <DetailRow label={t('sessions.deadline')}>{formatTime(s.deadline)}</DetailRow>
        <DetailRow label={t('sessions.ended')}>{formatTime(s.endedAt)}</DetailRow>
        <DetailRow label={t('sessions.col.endReason')}>
          {s.status === 'live' ? (
            '—'
          ) : (
            <>
              {endReasonText(s.endReason)}{' '}
              <span className="font-mono text-mono text-muted-foreground">{s.endReason}</span>
            </>
          )}
        </DetailRow>
        <DetailRow label={t('sessions.serials')}>
          <span className="font-mono text-mono">
            {t('sessions.serials.value', { user: s.userCertSerial, session: s.sessionCertSerial })}
          </span>
        </DetailRow>
        <DetailRow label={t('sessions.col.recording')}>
          {!s.recorded ? (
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
                <span className="text-caption font-medium text-destructive">
                  {t('sessions.withInput.hint')}
                </span>
              )}
            </span>
          )}
        </DetailRow>
      </dl>
      {s.recorded && s.recordingSha256 && (
        <div className="flex flex-col gap-1">
          <p className="text-label">{t('recordings.sha256')}</p>
          <CodeBlock value={s.recordingSha256} copyLabel={t('recordings.copySha')} />
        </div>
      )}
    </Section>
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
      className: 'whitespace-nowrap',
      cell: (r) => <time dateTime={isoTime(r.at)}>{formatTime(r.at)}</time>,
    },
    { id: 'kind', header: t('audit.col.kind'), cell: (r) => <AuditKind record={r} /> },
    {
      id: 'details',
      header: t('audit.col.details'),
      className: 'max-w-md',
      cell: (r) => <EventDetails record={r} />,
    },
  ];
  return (
    <Section
      title={t('sessions.details.events')}
      description={t('sessions.details.eventsHint')}
      actions={
        <Link
          to={`/audit?kind=${encodeURIComponent('gateway.session.*')}&memberId=${encodeURIComponent(session.memberId)}&serverId=${encodeURIComponent(session.serverId)}`}
          className="text-caption text-primary underline-offset-4 hover:underline"
        >
          {t('sessions.details.inAudit')}
        </Link>
      }
    >
      {audit.loading ? (
        <LoadingState variant="rows" rows={3} columns={3} />
      ) : audit.data === undefined ? (
        <ErrorState
          variant="inline"
          message={errorMessage(audit.error)}
          details={errorDetails(audit.error)}
          onRetry={audit.reload}
        />
      ) : (
        <>
          {audit.data.denied.length > 0 && (
            <p role="note" className="text-caption font-medium text-warning">
              {t('sessions.details.denied', { n: audit.data.denied.length })}
            </p>
          )}
          {audit.data.records.length ? (
            <DataTable
              caption={t('sessions.details.events')}
              columns={columns}
              rows={audit.data.records}
              rowKey={(r) => String(r.seq)}
              rowClassName={(r) =>
                r.kind === 'gateway.session.denied_request' ? 'bg-warning/5' : undefined
              }
            />
          ) : (
            <EmptyState bordered fill={false} title={t('sessions.details.noEvents')} />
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
    <span className="line-clamp-1 text-caption break-all text-muted-foreground">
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
