import { useMemo, useState } from 'react';
import { Check, ClipboardCheck, Clock, History, Info, OctagonX, TimerReset, X } from 'lucide-react';
import type {
  AccessRequest,
  AccessRequestStatus,
  Member,
  ServerGroup,
} from '@jafari-terminal/shared-types/team';

import { toast } from 'sonner';

import { errorMessage, isApiError, serverReason } from '../api/errors';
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
import { useQuery, type QueryState } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { EmptyState } from '../ui/empty-state';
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
  const [focusId, setFocusId] = useState(location.search.get('id') ?? '');
  const [status, setStatus] = useState<AccessRequestStatus | ''>('');
  const [deciding, setDeciding] = useState<Deciding>();
  const [revoking, setRevoking] = useState<AccessRequest>();
  const [ending, setEnding] = useState<AccessRequest>();
  const now = nowUnix();

  const inbox = useQuery(() => api.accessRequestsToDecide(), 'access:inbox', 30_000);
  const history = useQuery(
    async () => (reads ? api.listAccessRequests(status ? { status } : {}) : []),
    `access:history:${status}`,
  );
  // Names of members and groups: the lists are the administrators' only.
  const lookups = useQuery(
    async (): Promise<Lookups | undefined> =>
      manages ? { members: await api.listMembers(), groups: await api.listGroups() } : undefined,
    `access:lookups:${manages}`,
  );

  // Running grants a named approver may end early (TD-040). Admins and the
  // owner end grants from the history below (`…/revoke`), so this is for the
  // others; a server without the routes (`404`) simply has no such section.
  const granted = useQuery(async (): Promise<AccessRequest[] | null> => {
    if (manages) return null;
    try {
      if (!(await api.accessCapabilities()).approver) return null;
      return await api.accessGrantsToEnd();
    } catch (e) {
      if (isApiError(e) && (e.status === 404 || e.status === 400)) return null;
      throw e;
    }
  }, `access:granted:${manages}`);

  const reloadAll = () => {
    inbox.reload();
    history.reload();
    granted.reload();
    refreshCounts();
  };

  const focused = <T extends AccessRequest>(list: readonly T[]) =>
    focusId ? list.filter((r) => r.id === focusId) : list;

  // Shared by the three tables, with the same widths, so that the columns of
  // the sections stand on the same vertical lines.
  const who: Column<AccessRequest> = {
    id: 'who',
    header: t('access.col.requester'),
    className: 'w-[14%]',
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
      id: 'decision',
      header: t('access.col.decision'),
      className: 'w-[16%]',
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

  // The last section takes the rest of the page's height; its table scrolls inside.
  const showGranted = !manages && (Array.isArray(granted.data) || granted.error !== undefined);
  const last = reads ? 'history' : showGranted ? 'granted' : 'inbox';
  const FILL = 'min-h-64 flex-[1_1_0]!';

  return (
    <Page
      title={t('nav.access')}
      subtitle={t('access.subtitle')}
      actions={
        reads && (
          <FilterPanel
            label={t('filterPanel.title')}
            active={status ? 1 : 0}
            onReset={() => setStatus('')}
          >
            <FilterField label={t('access.filter.status')}>
              {(id) => (
                <Select
                  value={status || ANY}
                  onValueChange={(v) => setStatus(v === ANY ? '' : (v as AccessRequestStatus))}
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
      <ApprovalsColumn>
        {focusId && (
          <FocusNotice
            text={t('access.focused')}
            showAllLabel={t('access.focused.showAll')}
            onShowAll={() => setFocusId('')}
          />
        )}
        <Section
          title={t('access.inbox.title')}
          description={t('access.inbox.description')}
          className={last === 'inbox' ? FILL : undefined}
        >
          <QueryView
            query={inbox}
            fill={last === 'inbox'}
            skeletonRows={3}
            skeletonColumns={5}
            isEmpty={(list) => focused(list).length === 0}
            empty={
              <EmptyState
                bordered
                fill={last === 'inbox'}
                icon={<ClipboardCheck />}
                title={t('access.inbox.empty')}
                description={reads ? undefined : t('access.inbox.emptyMember')}
              />
            }
          >
            {(list) => (
              <DataTable
                fill={last === 'inbox'}
                caption={t('access.inbox.title')}
                columns={inboxColumns}
                rows={focused(list)}
                rowKey={(r) => r.id}
              />
            )}
          </QueryView>
        </Section>

        {showGranted && (
          <Section
            title={t('access.granted.title')}
            description={t('access.granted.description')}
            className={last === 'granted' ? FILL : undefined}
          >
            <QueryView
              query={granted as QueryState<AccessRequest[]>}
              skeletonRows={2}
              skeletonColumns={5}
              isEmpty={(list) => focused(list).length === 0}
              empty={
                <EmptyState bordered icon={<TimerReset />} title={t('access.granted.empty')} />
              }
            >
              {(list) => (
                <DataTable
                  fill
                  caption={t('access.granted.title')}
                  columns={grantedColumns}
                  rows={focused(list)}
                  rowKey={(r) => r.id}
                />
              )}
            </QueryView>
          </Section>
        )}

        {reads && (
          <Section
            title={t('access.history.title')}
            description={t('access.history.description')}
            className={FILL}
          >
            <QueryView
              query={history}
              skeletonColumns={6}
              isEmpty={(list) => focused(list).length === 0}
              empty={
                status || focusId ? (
                  <EmptyState
                    kind="filtered"
                    bordered
                    onResetFilter={() => {
                      setStatus('');
                      setFocusId('');
                    }}
                  />
                ) : (
                  <EmptyState bordered icon={<History />} title={t('access.history.empty')} />
                )
              }
            >
              {(list) => (
                <DataTable
                  fill
                  caption={t('access.history.title')}
                  columns={historyColumns}
                  rows={focused(list)}
                  rowKey={(r) => r.id}
                />
              )}
            </QueryView>
          </Section>
        )}
      </ApprovalsColumn>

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
