import { useMemo, useState } from 'react';
import { Check, ClipboardCheck, Clock, History, Info, OctagonX, TimerReset, X } from 'lucide-react';
import type {
  AccessRequest,
  AccessRequestStatus,
  Member,
  Paged,
  ServerGroup,
} from '@jafari-terminal/shared-types/team';

import { toast } from 'sonner';

import { errorMessage, isApiError, serverReason } from '../api/errors';
import type { PageQuery } from '../api/types';
import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useLocation } from '../app/router';
import { useMe } from '../app/session';
import {
  ApprovalsColumn,
  COMMENT_MAX,
  CommentField,
  FocusNotice,
  RowAction,
} from '../components/approvals-bits';
import { DecisionStatusBadge, EnvBadge } from '../components/badges';
import { DataTable, type Column } from '../components/data-table';
import { FormDialog } from '../components/form-dialog';
import { DetailsList } from '../components/layout';
import { FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView, Section } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { grantRunning } from '../lib/access';
import { formatAgo, formatDuration, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useServerTable, type ServerTable } from '../lib/use-server-table';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { EmptyState } from '../ui/empty-state';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

const STATUSES: readonly AccessRequestStatus[] = [
  'pending',
  'approved',
  'denied',
  'cancelled',
  'expired',
  'revoked',
];
const ANY = '__any';

interface Lookups {
  members: readonly Member[];
  groups: readonly ServerGroup[];
}

/**
 * Name of the server group a request asks for: the one the server kept with
 * the request (`AccessRequest.groupName`, as it was when asked — and readable
 * by an approver who may not list groups); from an older server, today's name
 * by id when the groups are readable.
 */
export function requestGroupName(
  request: Pick<AccessRequest, 'groupId' | 'groupName'>,
  groups: readonly Pick<ServerGroup, 'id' | 'name'>[] | undefined,
): string | undefined {
  if (request.groupName) return request.groupName;
  if (!request.groupId) return undefined;
  return groups?.find((g) => g.id === request.groupId)?.name;
}

/** What a request is for: the environment chip, or the server group by name. */
function Target({ request, lookups }: { request: AccessRequest; lookups: Lookups | undefined }) {
  const group = request.environment ? undefined : requestGroupName(request, lookups?.groups);
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      {request.environment ? (
        <EnvBadge env={request.environment} />
      ) : (
        group && <span className="font-medium">{group}</span>
      )}
      <span className="font-mono text-mono break-all text-muted-foreground">
        {request.principal}
      </span>
    </span>
  );
}

/** A page of a table the caller has no right to (nothing is asked of the server). */
function emptyPage<T>(query: PageQuery): Paged<T> {
  return { items: [], total: 0, page: 1, limit: query.limit ?? 25, unfiltered: 0, counts: {} };
}

/** A second line of a table cell: small and muted. */
const CELL_NOTE = 'text-xs leading-4 text-muted-foreground';

type Deciding = { request: AccessRequest; approve: boolean };

/**
 * Access on request (ADMIN_GUIDE §18). Everybody who may decide sees the
 * inbox (`?scope=approve`: never their own requests); admins, the owner and
 * the auditor also see the history; admins and the owner can end a running
 * grant early from it, and an approver who is neither sees the running grants
 * of the policies they approve for and can end those (`?scope=granted`,
 * `…/end`, TD-040) — never their own.
 */
export function AccessScreen() {
  const api = useApi();
  const me = useMe().member;
  const reads = me.role !== 'member';
  const manages = canManage(me.role);
  const { refresh: refreshCounts } = useCounts();
  const location = useLocation();
  // One request opened from a notification: each table asks the server for it by id.
  const [focusId, setFocusId] = useState(location.search.get('id') ?? '');
  const [deciding, setDeciding] = useState<Deciding>();
  const [revoking, setRevoking] = useState<AccessRequest>();
  const [ending, setEnding] = useState<AccessRequest>();
  const now = nowUnix();
  const focus = focusId ? { id: focusId } : {};

  const inbox = useServerTable({
    key: `access:inbox:${focusId}`,
    fetch: (q) => api.pageAccessRequestsToDecide({ ...q, ...focus }),
    initialFilters: {},
    pollMs: 30_000,
  });
  const history = useServerTable({
    key: `access:history:${reads}:${focusId}`,
    fetch: (q) =>
      reads
        ? api.pageAccessRequests({ ...q, ...focus })
        : Promise.resolve(emptyPage<AccessRequest>(q)),
    initialFilters: { status: null as AccessRequestStatus | null },
    // The server's own order is newest first too; the sort says so on the header.
    initialSort: { key: 'requested', dir: 'desc' },
  });
  const status = history.filters.status;
  // Names of members and groups: the lists are the administrators' only.
  const lookups = useQuery(
    async (): Promise<Lookups | undefined> =>
      manages ? { members: await api.listMembers(), groups: await api.listGroups() } : undefined,
    `access:lookups:${manages}`,
  );

  // Running grants a named approver may end early (TD-040). Admins and the
  // owner end grants from the history below (`…/revoke`), so this is for the
  // others; a server without the routes (`404`) simply has no such section.
  const approver = useQuery(async () => {
    if (manages) return false;
    try {
      return (await api.accessCapabilities()).approver;
    } catch (e) {
      if (isApiError(e) && (e.status === 404 || e.status === 400)) return false;
      throw e;
    }
  }, `access:approver:${manages}`);
  const grants: 'yes' | 'no' | 'error' =
    approver.error !== undefined ? 'error' : approver.data ? 'yes' : 'no';
  const granted = useServerTable({
    key: `access:granted:${grants}:${focusId}`,
    fetch: async (q) => {
      if (grants === 'error') throw approver.error;
      if (grants === 'no') return emptyPage<AccessRequest>(q);
      return api.pageAccessGrantsToEnd({ ...q, ...focus });
    },
    initialFilters: {},
  });

  const reloadAll = () => {
    inbox.query.reload();
    history.query.reload();
    granted.query.reload();
    refreshCounts();
  };

  // Shared by the three tables, with the same widths, so that the columns of
  // the sections stand on the same vertical lines.
  const who: Column<AccessRequest> = {
    id: 'member',
    header: t('access.col.requester'),
    className: 'w-[14%]',
    sortable: true,
    cell: (r) => (
      <div className="flex min-w-0 flex-col">
        <span className="font-medium break-words">{r.memberLogin}</span>
        <span
          className={cn(CELL_NOTE, 'whitespace-nowrap')}
          title={`${t('access.asked', { ago: formatAgo(r.createdAt, now) })} · ${formatTime(r.createdAt)}`}
        >
          {formatAgo(r.createdAt, now)}
        </span>
      </div>
    ),
  };
  const what: Column<AccessRequest> = {
    id: 'what',
    header: t('access.col.what'),
    className: 'w-[18%]',
    cell: (r) => (
      <div className="flex min-w-0 flex-col items-start gap-0.5">
        <Target request={r} lookups={lookups.data} />
        <span
          className={cn(CELL_NOTE, 'inline-flex items-center gap-1 whitespace-nowrap')}
          title={t('access.col.duration')}
        >
          <Clock className="size-3 shrink-0" aria-hidden />
          <span className="sr-only">{t('access.col.duration')}: </span>
          {formatDuration(r.durationSecs)}
        </span>
      </div>
    ),
  };
  const reason: Column<AccessRequest> = {
    id: 'reason',
    header: t('access.col.reason'),
    cell: (r) => (
      <div className="flex min-w-0 flex-col">
        <span className="break-words">{r.reason}</span>
        <span className={CELL_NOTE}>{r.policyName}</span>
      </div>
    ),
  };
  const actionsHeader = <span className="sr-only">{t('common.actions')}</span>;

  const inboxColumns: Column<AccessRequest>[] = [
    who,
    what,
    reason,
    {
      id: 'expires',
      header: t('access.col.expires'),
      className: 'w-[18%]',
      sortable: true,
      cell: (r) => (
        <span className="whitespace-nowrap tabular-nums">{formatTime(r.expiresAt)}</span>
      ),
    },
    {
      id: 'actions',
      header: actionsHeader,
      actions: true,
      cell: (r) => (
        <>
          <RowAction
            label={t('access.deny')}
            icon={<X aria-hidden />}
            onClick={() => setDeciding({ request: r, approve: false })}
          />
          <RowAction
            variant="default"
            label={t('access.approve')}
            icon={<Check aria-hidden />}
            onClick={() => setDeciding({ request: r, approve: true })}
          />
        </>
      ),
    },
  ];

  const historyColumns: Column<AccessRequest>[] = [
    who,
    what,
    reason,
    {
      id: 'status',
      header: t('access.col.status'),
      className: 'w-[16%]',
      sortable: true,
      cell: (r) => (
        <div className="flex flex-col items-start gap-1">
          <DecisionStatusBadge status={r.status} />
          {r.status === 'approved' && r.grantExpiresAt !== null && (
            <span className={cn(CELL_NOTE, 'tabular-nums')}>
              {r.grantExpiresAt > now
                ? t('access.grantUntil', { time: formatTime(r.grantExpiresAt) })
                : t('access.grantEnded', { time: formatTime(r.grantExpiresAt) })}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'decided',
      header: t('access.col.decision'),
      className: 'w-[16%]',
      sortable: true,
      cell: (r) =>
        r.decidedByLogin ? (
          <div className="flex min-w-0 flex-col">
            <span className="break-words">{r.decidedByLogin}</span>
            <span className={cn(CELL_NOTE, 'tabular-nums')}>{formatTime(r.decidedAt)}</span>
            {r.comment && <span className={cn(CELL_NOTE, 'break-words')}>«{r.comment}»</span>}
          </div>
        ) : r.status === 'pending' && r.memberId === me.id ? (
          <span className={CELL_NOTE}>{t('access.ownPending')}</span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
  ];
  const endAction = (onEnd: (r: AccessRequest) => void): Column<AccessRequest> => ({
    id: 'actions',
    header: actionsHeader,
    actions: true,
    cell: (r) =>
      grantRunning(r, now) ? (
        <RowAction
          label={t('access.revoke.action')}
          icon={<OctagonX aria-hidden />}
          onClick={() => onEnd(r)}
        />
      ) : null,
  });
  const grantedColumns: Column<AccessRequest>[] = [
    who,
    what,
    reason,
    {
      id: 'until',
      header: t('access.col.status'),
      className: 'w-[18%]',
      sortable: true,
      cell: (r) => (
        <div className="flex min-w-0 flex-col items-start gap-1">
          <DecisionStatusBadge status={r.status} />
          {r.grantExpiresAt !== null && (
            <span className={cn(CELL_NOTE, 'tabular-nums')}>
              {t('access.grantUntil', { time: formatTime(r.grantExpiresAt) })}
            </span>
          )}
          {r.decidedByLogin && (
            <span className={CELL_NOTE}>{t('access.granted.by', { login: r.decidedByLogin })}</span>
          )}
        </div>
      ),
    },
    endAction(setEnding),
  ];
  if (manages) historyColumns.push(endAction(setRevoking));

  // Two columns from a 1600 px window (narrower, the half width is too tight for
  // the tables, and they stand one above the other): what waits for a decision
  // (and running grants) on the left, the whole history on the right. The last
  // section of each column takes the rest of its height; its table scrolls inside.
  const showGranted = !manages && grants !== 'no';
  const last = showGranted ? 'granted' : 'inbox';
  const FILL = 'min-h-64 flex-[1_1_0]!';
  // Focused on a request that is not in this list (and not searched away): the
  // list says it is empty, not that a filter hides everything.
  const nothingToShow = (table: ServerTable<AccessRequest, object>) => (p: Paged<AccessRequest>) =>
    p.unfiltered === 0 || (focusId !== '' && p.total === 0 && !table.narrowed);
  // An empty inbox next to the history: a compact block, so the history gets the
  // height in one column; side by side (≥100rem) it fills its column again.
  const inboxEmpty = inbox.query.data !== undefined && nothingToShow(inbox)(inbox.query.data);
  const compactInbox = reads && inboxEmpty;
  const WIDE_FILL = 'min-[100rem]:min-h-64 min-[100rem]:flex-[1_1_0]!';
  // The history below the inbox (columns one above the other, <100rem): the inbox
  // takes the height of its rows, at most ~half the window, the history the rest.
  const fitInbox = reads && !showGranted;

  /** The table of one section with its own search and the server's page footer. */
  const sectionTable = (
    table: ServerTable<AccessRequest, object>,
    caption: string,
    columns: Column<AccessRequest>[],
    fill: boolean,
    onResetFilter: () => void = table.reset,
    className?: string,
  ) => (
    <DataTable
      fill={fill}
      className={className}
      caption={caption}
      columns={columns}
      rows={table.rows}
      sort={table.sort}
      onSortChange={table.onSortChange}
      pagination={table.pagination}
      busy={table.query.refreshing}
      rowKey={(r) => r.id}
      toolbar={
        <SearchInput
          className="w-80 max-w-full"
          value={table.search}
          onValueChange={table.setSearch}
          placeholder={t('access.search')}
          aria-label={`${caption}: ${t('ui.search.placeholder')}`}
        />
      }
      empty={<EmptyState kind="filtered" onResetFilter={onResetFilter} />}
    />
  );

  return (
    <Page
      title={t('nav.access')}
      subtitle={t('access.subtitle')}
      actions={
        reads && (
          <FilterPanel
            label={t('filterPanel.title')}
            active={status ? 1 : 0}
            onReset={() => history.setFilters({ status: null })}
          >
            <FilterField label={t('access.filter.status')}>
              {(id) => (
                <Select
                  value={status ?? ANY}
                  onValueChange={(v) =>
                    history.setFilters({ status: v === ANY ? null : (v as AccessRequestStatus) })
                  }
                >
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY}>{t('access.filter.any')}</SelectItem>
                    {STATUSES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(`decision.status.${s}` as MessageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </FilterField>
          </FilterPanel>
        )
      }
    >
      {focusId && (
        <FocusNotice
          text={t('access.focused')}
          showAllLabel={t('access.focused.showAll')}
          onShowAll={() => setFocusId('')}
        />
      )}
      <div className="flex min-h-0 flex-[1_1_0]! flex-col gap-(--page-gap) min-[100rem]:flex-row">
        <ApprovalsColumn className={fitInbox ? 'max-[100rem]:flex-[0_1_auto]!' : undefined}>
          <Section
            title={t('access.inbox.title')}
            description={t('access.inbox.description')}
            className={fitInbox ? WIDE_FILL : last === 'inbox' ? FILL : undefined}
          >
            <QueryView
              query={inbox.query}
              fill={last === 'inbox'}
              skeletonRows={3}
              skeletonColumns={5}
              isEmpty={nothingToShow(inbox)}
              inTable={!compactInbox}
              empty={
                <EmptyState
                  bordered
                  fill={last === 'inbox' && !compactInbox}
                  className={compactInbox ? 'p-6 min-[100rem]:flex-1' : undefined}
                  icon={<ClipboardCheck />}
                  title={t('access.inbox.empty')}
                  description={reads ? undefined : t('access.inbox.emptyMember')}
                />
              }
            >
              {() =>
                sectionTable(
                  inbox,
                  t('access.inbox.title'),
                  inboxColumns,
                  last === 'inbox',
                  inbox.reset,
                  fitInbox ? 'max-[100rem]:flex-none! max-[100rem]:max-h-[45vh]' : undefined,
                )
              }
            </QueryView>
          </Section>

          {showGranted && (
            <Section
              title={t('access.granted.title')}
              description={t('access.granted.description')}
              className={last === 'granted' ? FILL : undefined}
            >
              <QueryView
                query={granted.query}
                skeletonRows={2}
                skeletonColumns={5}
                isEmpty={nothingToShow(granted)}
                inTable
                empty={
                  <EmptyState bordered icon={<TimerReset />} title={t('access.granted.empty')} />
                }
              >
                {() => sectionTable(granted, t('access.granted.title'), grantedColumns, true)}
              </QueryView>
            </Section>
          )}
        </ApprovalsColumn>

        {reads && (
          <ApprovalsColumn>
            <Section
              title={t('access.history.title')}
              description={t('access.history.description')}
              className={FILL}
            >
              <QueryView
                query={history.query}
                skeletonColumns={6}
                isEmpty={(p) => p.unfiltered === 0}
                inTable
                empty={<EmptyState bordered icon={<History />} title={t('access.history.empty')} />}
              >
                {() =>
                  sectionTable(history, t('access.history.title'), historyColumns, true, () => {
                    history.reset();
                    setFocusId('');
                  })
                }
              </QueryView>
            </Section>
          </ApprovalsColumn>
        )}
      </div>

      {deciding && (
        <DecideDialog
          deciding={deciding}
          lookups={lookups.data}
          onClose={(done) => {
            setDeciding(undefined);
            if (done) reloadAll();
          }}
        />
      )}
      {ending && (
        <RevokeGrantDialog
          request={ending}
          lookups={lookups.data}
          asApprover
          onClose={(done) => {
            setEnding(undefined);
            if (done) reloadAll();
          }}
        />
      )}
      {revoking && (
        <RevokeGrantDialog
          request={revoking}
          lookups={lookups.data}
          onClose={(done) => {
            setRevoking(undefined);
            if (done) reloadAll();
          }}
        />
      )}
    </Page>
  );
}

function DecideDialog({
  deciding: { request, approve },
  lookups,
  onClose,
}: {
  deciding: Deciding;
  lookups: Lookups | undefined;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [comment, setComment] = useState('');
  const now = nowUnix();

  const submit = () => {
    if (comment.length > COMMENT_MAX) return;
    setBusy(true);
    setError(undefined);
    api.decideAccessRequest(request.id, { approve, comment: comment.trim() }).then(
      () => {
        toast.success(
          approve
            ? t('access.approved', { login: request.memberLogin })
            : t('access.denied', { login: request.memberLogin }),
        );
        onClose(true);
      },
      (e: unknown) => {
        setBusy(false);
        // Nobody decides their own request, whatever their role (server: 403).
        setError(
          isApiError(e, 'forbidden')
            ? t('access.decide.self')
            : [errorMessage(e), serverReason(e)].filter(Boolean).join(' — '),
        );
      },
    );
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={
        approve
          ? t('access.approve.title', { login: request.memberLogin })
          : t('access.deny.title', { login: request.memberLogin })
      }
      submitLabel={approve ? t('access.approve') : t('access.deny')}
      submitVariant={approve ? 'default' : 'destructive'}
      busy={busy}
      error={error}
      onSubmit={submit}
    >
      <DetailsList
        columns={2}
        items={[
          { label: t('access.col.what'), value: <Target request={request} lookups={lookups} /> },
          { label: t('access.col.duration'), value: formatDuration(request.durationSecs) },
          { label: t('access.col.policy'), value: request.policyName, full: true },
          { label: t('access.col.reason'), value: request.reason, full: true },
        ]}
      />
      {approve && (
        <Alert role="note" variant="info">
          <Info aria-hidden />
          <AlertDescription>
            {t('access.approve.effect', {
              duration: formatDuration(request.durationSecs),
              time: formatTime(now + request.durationSecs),
            })}
          </AlertDescription>
        </Alert>
      )}
      <CommentField
        value={comment}
        onChange={setComment}
        label={t('access.comment')}
        hint={t('access.comment.hint')}
      />
    </FormDialog>
  );
}

/**
 * Confirms ending a running grant: an administrator through
 * `…/admin/access-requests/{id}/revoke`, a named approver (`asApprover`)
 * through `…/access/requests/{id}/end`. The audit record says which (`via`).
 */
function RevokeGrantDialog({
  request,
  lookups,
  asApprover = false,
  onClose,
}: {
  request: AccessRequest;
  lookups: Lookups | undefined;
  asApprover?: boolean;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [comment, setComment] = useState('');
  const requester = useMemo(
    () => lookups?.members.find((m) => m.id === request.memberId),
    [lookups, request.memberId],
  );

  const submit = () => {
    if (comment.length > COMMENT_MAX) return;
    void action
      .run(
        () =>
          asApprover
            ? api.endAccessGrant(request.id, comment.trim())
            : api.revokeAccessGrant(request.id, comment.trim()),
        t('access.revoke.done', { login: request.memberLogin }),
      )
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('access.revoke.title', { login: requester?.displayName ?? request.memberLogin })}
      submitLabel={t('access.revoke.confirm')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <DetailsList
        columns={2}
        items={[
          { label: t('access.col.what'), value: <Target request={request} lookups={lookups} /> },
          request.grantExpiresAt !== null && {
            label: t('access.col.status'),
            value: t('access.grantUntil', { time: formatTime(request.grantExpiresAt) }),
          },
        ]}
      />
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-pretty text-muted-foreground">
        <li>{t('access.revoke.effect.new')}</li>
        <li>{t('access.revoke.effect.issued')}</li>
        {/* Revoking a device is the administrators' tool. */}
        {!asApprover && <li>{t('access.revoke.effect.now')}</li>}
      </ul>
      <CommentField value={comment} onChange={setComment} label={t('access.comment')} />
    </FormDialog>
  );
}
