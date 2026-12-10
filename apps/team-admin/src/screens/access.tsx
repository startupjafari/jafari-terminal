import { useMemo, useState } from 'react';
import { Check, ClipboardCheck, OctagonX, X } from 'lucide-react';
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
import { DecisionStatusBadge, EnvBadge } from '../components/badges';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView, Section } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { grantRunning } from '../lib/access';
import { formatAgo, formatDuration, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery, type QueryState } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';

const STATUSES: readonly AccessRequestStatus[] = [
  'pending',
  'approved',
  'denied',
  'cancelled',
  'expired',
  'revoked',
];
const ANY = '__any';
const COMMENT_MAX = 500;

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
  if (request.environment) {
    return (
      <span className="inline-flex items-center gap-2 whitespace-nowrap">
        <EnvBadge env={request.environment} />
        <span className="font-mono text-mono text-muted-foreground">{request.principal}</span>
      </span>
    );
  }
  const group = requestGroupName(request, lookups?.groups);
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      {group && <span>{group}</span>}
      <span className="font-mono text-mono text-muted-foreground">{request.principal}</span>
    </span>
  );
}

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

  const inboxColumns: Column<AccessRequest>[] = [
    {
      id: 'who',
      header: t('access.col.requester'),
      cell: (r) => <span className="font-medium">{r.memberLogin}</span>,
    },
    {
      id: 'what',
      header: t('access.col.what'),
      cell: (r) => <Target request={r} lookups={lookups.data} />,
    },
    {
      id: 'duration',
      header: t('access.col.duration'),
      cell: (r) => <span className="whitespace-nowrap">{formatDuration(r.durationSecs)}</span>,
    },
    {
      id: 'reason',
      header: t('access.col.reason'),
      className: 'max-w-sm',
      cell: (r) => (
        <div className="flex min-w-0 flex-col">
          <span className="break-words">{r.reason}</span>
          <span className="text-caption text-muted-foreground">{r.policyName}</span>
        </div>
      ),
    },
    {
      id: 'expires',
      header: t('access.col.expires'),
      cell: (r) => (
        <span className="text-caption whitespace-nowrap" title={formatTime(r.expiresAt)}>
          {t('access.asked', { ago: formatAgo(r.createdAt, now) })}
          <br />
          {t('access.expiresAt', { time: formatTime(r.expiresAt) })}
        </span>
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (r) => (
        <>
          <Button variant="outline" onClick={() => setDeciding({ request: r, approve: false })}>
            <X aria-hidden />
            {t('access.deny')}
          </Button>
          <Button onClick={() => setDeciding({ request: r, approve: true })}>
            <Check aria-hidden />
            {t('access.approve')}
          </Button>
        </>
      ),
    },
  ];

  const historyColumns: Column<AccessRequest>[] = [
    inboxColumns[0]!,
    inboxColumns[1]!,
    inboxColumns[2]!,
    inboxColumns[3]!,
    {
      id: 'status',
      header: t('access.col.status'),
      cell: (r) => (
        <div className="flex flex-col items-start gap-1">
          <DecisionStatusBadge status={r.status} />
          {r.status === 'approved' && r.grantExpiresAt !== null && (
            <span className="text-caption whitespace-nowrap text-muted-foreground">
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
      className: 'max-w-xs',
      cell: (r) =>
        r.decidedByLogin ? (
          <div className="flex flex-col">
            <span>
              {r.decidedByLogin}{' '}
              <span className="text-caption text-muted-foreground">{formatTime(r.decidedAt)}</span>
            </span>
            {r.comment && (
              <span className="text-caption break-words text-muted-foreground">{r.comment}</span>
            )}
          </div>
        ) : r.status === 'pending' && r.memberId === me.id ? (
          <span className="text-caption text-muted-foreground">{t('access.ownPending')}</span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
  ];
  const grantedColumns: Column<AccessRequest>[] = [
    inboxColumns[0]!,
    inboxColumns[1]!,
    inboxColumns[3]!,
    {
      id: 'until',
      header: t('access.col.status'),
      cell: (r) => (
        <span className="text-caption whitespace-nowrap">
          {r.grantExpiresAt !== null &&
            t('access.grantUntil', { time: formatTime(r.grantExpiresAt) })}
          {r.decidedByLogin && (
            <>
              <br />
              <span className="text-muted-foreground">
                {t('access.granted.by', { login: r.decidedByLogin })}
              </span>
            </>
          )}
        </span>
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (r) =>
        grantRunning(r, now) ? (
          <Button variant="outline" onClick={() => setEnding(r)}>
            <OctagonX aria-hidden />
            {t('access.revoke.action')}
          </Button>
        ) : null,
    },
  ];

  if (manages) {
    historyColumns.push({
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (r) =>
        grantRunning(r, now) ? (
          <Button variant="outline" onClick={() => setRevoking(r)}>
            <OctagonX aria-hidden />
            {t('access.revoke.action')}
          </Button>
        ) : null,
    });
  }

  return (
    <Page title={t('nav.access')} subtitle={t('access.subtitle')}>
      {focusId && (
        <p
          role="status"
          className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground"
        >
          {t('access.focused')}
          <Button variant="link" className="h-auto p-0" onClick={() => setFocusId('')}>
            {t('access.focused.showAll')}
          </Button>
        </p>
      )}
      <Section title={t('access.inbox.title')} description={t('access.inbox.description')}>
        <QueryView
          query={inbox}
          skeletonRows={3}
          isEmpty={(list) => focused(list).length === 0}
          empty={
            <EmptyState
              bordered
              fill={false}
              icon={<ClipboardCheck />}
              title={t('access.inbox.empty')}
              description={reads ? undefined : t('access.inbox.emptyMember')}
            />
          }
        >
          {(list) => (
            <DataTable
              caption={t('access.inbox.title')}
              columns={inboxColumns}
              rows={focused(list)}
              rowKey={(r) => r.id}
            />
          )}
        </QueryView>
      </Section>

      {!manages && (Array.isArray(granted.data) || granted.error !== undefined) && (
        <Section title={t('access.granted.title')} description={t('access.granted.description')}>
          <QueryView
            query={granted as QueryState<AccessRequest[]>}
            skeletonRows={2}
            isEmpty={(list) => focused(list).length === 0}
            empty={<EmptyState bordered fill={false} title={t('access.granted.empty')} />}
          >
            {(list) => (
              <DataTable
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
          actions={
            <Select
              value={status || ANY}
              onValueChange={(v) => setStatus(v === ANY ? '' : (v as AccessRequestStatus))}
            >
              <SelectTrigger className="w-44" aria-label={t('access.filter.status')}>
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
          }
        >
          <QueryView
            query={history}
            isEmpty={(list) => focused(list).length === 0}
            empty={
              status || focusId ? (
                <EmptyState
                  kind="filtered"
                  bordered
                  fill={false}
                  onResetFilter={() => {
                    setStatus('');
                    setFocusId('');
                  }}
                />
              ) : (
                <EmptyState bordered fill={false} title={t('access.history.empty')} />
              )
            }
          >
            {(list) => (
              <DataTable
                caption={t('access.history.title')}
                columns={historyColumns}
                rows={focused(list)}
                rowKey={(r) => r.id}
              />
            )}
          </QueryView>
        </Section>
      )}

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

function CommentField({
  value,
  onChange,
  label,
  hint,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  hint?: string;
}) {
  return (
    <Field
      label={label}
      hint={hint}
      error={value.length > COMMENT_MAX ? t('access.comment.long', { n: COMMENT_MAX }) : undefined}
    >
      {({ id, describedBy, invalid }) => (
        <Textarea
          id={id}
          rows={3}
          size="sm"
          value={value}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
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
      <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-body">
        <dt className="text-muted-foreground">{t('access.col.what')}</dt>
        <dd>
          <Target request={request} lookups={lookups} />
        </dd>
        <dt className="text-muted-foreground">{t('access.col.duration')}</dt>
        <dd>{formatDuration(request.durationSecs)}</dd>
        <dt className="text-muted-foreground">{t('access.col.reason')}</dt>
        <dd className="break-words">{request.reason}</dd>
        <dt className="text-muted-foreground">{t('access.col.policy')}</dt>
        <dd>{request.policyName}</dd>
      </dl>
      {approve && (
        <p className="rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-caption">
          {t('access.approve.effect', {
            duration: formatDuration(request.durationSecs),
            time: formatTime(now + request.durationSecs),
          })}
        </p>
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
      <p className="text-body">
        <Target request={request} lookups={lookups} />{' '}
        {request.grantExpiresAt !== null &&
          t('access.grantUntil', { time: formatTime(request.grantExpiresAt) })}
      </p>
      <ul className="list-disc pl-5 text-body text-muted-foreground">
        <li>{t('access.revoke.effect.new')}</li>
        <li>{t('access.revoke.effect.issued')}</li>
        {/* Revoking a device is the administrators' tool. */}
        {!asApprover && <li>{t('access.revoke.effect.now')}</li>}
      </ul>
      <CommentField value={comment} onChange={setComment} label={t('access.comment')} />
    </FormDialog>
  );
}
