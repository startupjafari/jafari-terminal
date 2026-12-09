import { useState } from 'react';
import { Check, GitPullRequestArrow, Undo2, X } from 'lucide-react';
import type { PendingChange, PendingChangeStatus } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useLocation } from '../app/router';
import { useMe } from '../app/session';
import { DecisionStatusBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { changeActions, diffChange, type DiffContext } from '../lib/change-diff';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';

const STATUSES: readonly PendingChangeStatus[] = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'expired',
];
const ANY = '__any';

function kindLabel(kind: string): string {
  const key = `change.kind.${kind}`;
  return hasMessage(key) ? t(key) : kind;
}

function ChangeCard({
  change,
  ctx,
  now,
  meId,
  meRole,
  onDecide,
  onCancel,
}: {
  change: PendingChange;
  ctx: DiffContext;
  now: number;
  meId: string;
  meRole: Parameters<typeof changeActions>[1]['role'];
  onDecide: (change: PendingChange, approve: boolean) => void;
  onCancel: (change: PendingChange) => void;
}) {
  const rows = diffChange(change, ctx);
  const can = changeActions(change, { id: meId, role: meRole }, now);
  const mine = change.authorMemberId === meId;
  const hasBefore = rows.some((r) => r.before !== undefined);
  return (
    <article
      aria-label={change.summary}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <DecisionStatusBadge status={change.status} />
        <Badge variant="outline">{kindLabel(change.kind)}</Badge>
        <h3 className="min-w-0 flex-1 text-heading break-words">{change.summary}</h3>
      </header>
      <p className="text-caption text-muted-foreground">
        {t('changes.proposedBy', {
          login: change.authorLogin,
          ago: formatAgo(change.createdAt, now),
        })}
        {change.status === 'pending' &&
          ` · ${t('changes.expiresAt', { time: formatTime(change.expiresAt) })}`}
        {change.decidedByLogin &&
          ` · ${t('changes.decidedBy', {
            login: change.decidedByLogin,
            time: formatTime(change.decidedAt),
          })}`}
      </p>
      {change.comment && (
        <p className="rounded-lg bg-muted/50 px-3 py-2 text-body break-words">«{change.comment}»</p>
      )}
      {rows.length > 0 ? (
        <div className="min-w-0 overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-body">
            <caption className="sr-only">{t('changes.diff', { summary: change.summary })}</caption>
            <thead>
              <tr className="border-b border-border text-caption text-muted-foreground">
                <th scope="col" className="px-3 py-1 text-left font-medium">
                  {t('changes.col.field')}
                </th>
                {hasBefore && (
                  <th scope="col" className="px-3 py-1 text-left font-medium">
                    {t('changes.col.before')}
                  </th>
                )}
                <th scope="col" className="px-3 py-1 text-left font-medium">
                  {t('changes.col.after')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.field} className="border-b border-border align-top last:border-b-0">
                  <th scope="row" className="px-3 py-1 text-left font-normal text-muted-foreground">
                    {r.label}
                  </th>
                  {hasBefore && (
                    <td className="px-3 py-1 break-words text-muted-foreground line-through decoration-destructive/60">
                      {r.before ?? '—'}
                    </td>
                  )}
                  <td className="px-3 py-1 font-medium break-words">{r.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-caption text-muted-foreground">{t('changes.noDiff')}</p>
      )}
      {change.status === 'pending' && (
        <footer className="flex flex-wrap items-center justify-end gap-2">
          {mine && (
            <p className="mr-auto text-caption text-muted-foreground">{t('changes.mine')}</p>
          )}
          {!canManage(meRole) && (
            <p className="mr-auto text-caption text-muted-foreground">{t('changes.readOnly')}</p>
          )}
          {can.cancel && (
            <Button variant="outline" onClick={() => onCancel(change)}>
              <Undo2 aria-hidden />
              {t('changes.cancel')}
            </Button>
          )}
          {can.decide && (
            <>
              <Button variant="outline" onClick={() => onDecide(change, false)}>
                <X aria-hidden />
                {t('changes.reject')}
              </Button>
              <Button onClick={() => onDecide(change, true)}>
                <Check aria-hidden />
                {t('changes.approve')}
              </Button>
            </>
          )}
        </footer>
      )}
    </article>
  );
}

/**
 * Four-eyes (ADMIN_GUIDE §19): what one administrator proposed and a second
 * must approve. The author can only withdraw; the auditor only reads.
 */
export function ChangesScreen() {
  const api = useApi();
  const me = useMe().member;
  const manages = canManage(me.role);
  const { refresh: refreshCounts } = useCounts();
  const location = useLocation();
  const [focusId, setFocusId] = useState(location.search.get('id') ?? '');
  const [status, setStatus] = useState<PendingChangeStatus | ''>(focusId ? '' : 'pending');
  const [deciding, setDeciding] = useState<{ change: PendingChange; approve: boolean }>();
  const [cancelling, setCancelling] = useState<PendingChange>();
  const cancel = useAction({ withReason: true });
  const now = nowUnix();

  const query = useQuery(async () => {
    const changes = await api.listPendingChanges(status || undefined);
    // «Before» values: what the administrators can read today.
    let ctx: DiffContext = {};
    if (manages) {
      const [policies, servers, members, groups, security] = await Promise.all([
        api.listPolicies(),
        api.listServers(),
        api.listMembers(),
        api.listGroups(),
        api.getSecuritySettings(),
      ]);
      ctx = { policies, servers, members, groups, security };
    }
    return { changes, ctx };
  }, `changes:${status}`);

  const reloadAll = () => {
    query.reload();
    refreshCounts();
  };
  const shown = (list: readonly PendingChange[]) =>
    focusId ? list.filter((c) => c.id === focusId) : list;

  return (
    <Page
      title={t('nav.changes')}
      subtitle={t('changes.subtitle')}
      actions={
        <Select
          value={status || ANY}
          onValueChange={(v) => setStatus(v === ANY ? '' : (v as PendingChangeStatus))}
        >
          <SelectTrigger className="w-44" aria-label={t('changes.filter.status')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('changes.filter.any')}</SelectItem>
            {STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {t(`decision.status.${s}` as MessageKey)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    >
      <p className="text-caption text-muted-foreground">{t('changes.rules')}</p>
      {focusId && (
        <p
          role="status"
          className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground"
        >
          {t('changes.focused')}
          <Button variant="link" className="h-auto p-0" onClick={() => setFocusId('')}>
            {t('changes.focused.showAll')}
          </Button>
        </p>
      )}
      <QueryView
        query={query}
        isEmpty={(d) => shown(d.changes).length === 0}
        empty={
          status !== 'pending' || focusId ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => {
                setStatus('pending');
                setFocusId('');
              }}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
              icon={<GitPullRequestArrow />}
              title={t('changes.empty')}
              description={t('changes.emptyHint')}
            />
          )
        }
      >
        {(d) => (
          <div className="flex flex-col gap-3">
            {shown(d.changes).map((c) => (
              <ChangeCard
                key={c.id}
                change={c}
                ctx={d.ctx}
                now={now}
                meId={me.id}
                meRole={me.role}
                onDecide={(change, approve) => setDeciding({ change, approve })}
                onCancel={setCancelling}
              />
            ))}
          </div>
        )}
      </QueryView>

      {deciding && (
        <DecideChangeDialog
          change={deciding.change}
          approve={deciding.approve}
          onClose={(done) => {
            setDeciding(undefined);
            if (done) reloadAll();
          }}
        />
      )}
      <ConfirmDialog
        open={cancelling !== undefined}
        onOpenChange={(open) => !open && setCancelling(undefined)}
        title={t('changes.cancel.title')}
        confirmLabel={t('changes.cancel')}
        busy={cancel.busy}
        onConfirm={() => {
          const target = cancelling;
          if (!target) return;
          void cancel
            .run(() => api.cancelPendingChange(target.id), t('changes.cancelled'))
            .then((ok) => {
              setCancelling(undefined);
              if (ok) reloadAll();
            });
        }}
      >
        <p>{cancelling?.summary}</p>
        <p>{t('changes.cancel.effect')}</p>
      </ConfirmDialog>
    </Page>
  );
}

function DecideChangeDialog({
  change,
  approve,
  onClose,
}: {
  change: PendingChange;
  approve: boolean;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [comment, setComment] = useState('');
  const tooLong = comment.length > 500;

  const submit = () => {
    if (tooLong) return;
    void action
      .run(
        () =>
          approve
            ? api.approvePendingChange(change.id, comment.trim())
            : api.rejectPendingChange(change.id, comment.trim()),
        approve ? t('changes.approved') : t('changes.rejected'),
      )
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={approve ? t('changes.approve.title') : t('changes.reject.title')}
      description={change.summary}
      submitLabel={approve ? t('changes.approve') : t('changes.reject')}
      submitVariant={approve ? 'default' : 'destructive'}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <p className="text-body">
        {approve
          ? t('changes.approve.effect', { login: change.authorLogin })
          : t('changes.reject.effect')}
      </p>
      <Field
        label={t('changes.comment')}
        error={tooLong ? t('access.comment.long', { n: 500 }) : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={3}
            size="sm"
            value={comment}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setComment(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
