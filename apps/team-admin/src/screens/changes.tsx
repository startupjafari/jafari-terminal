import { useState } from 'react';
import { Check, GitPullRequestArrow, Info, Undo2, X } from 'lucide-react';
import type { PendingChange, PendingChangeStatus } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useLocation } from '../app/router';
import { useMe } from '../app/session';
import {
  COMMENT_MAX,
  ChangeDiffView,
  CommentField,
  FocusNotice,
} from '../components/approvals-bits';
import { DecisionStatusBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { FormDialog } from '../components/form-dialog';
import { PanelGrid, Toolbar, ToolbarCount } from '../components/layout';
import { FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { changeActions, type DiffContext } from '../lib/change-diff';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SectionPanel } from '../ui/section-panel';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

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

/**
 * One proposed change as a card of the grid: what and who in the header, the
 * before / after halves in the body, the decision in the footer. Cards of one
 * row are equally tall, so their footers stand on one line.
 */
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
  const can = changeActions(change, { id: meId, role: meRole }, now);
  const mine = change.status === 'pending' && change.authorMemberId === meId;
  const meta = [
    kindLabel(change.kind),
    t('changes.proposedBy', { login: change.authorLogin, ago: formatAgo(change.createdAt, now) }),
    change.status === 'pending' && t('changes.expiresAt', { time: formatTime(change.expiresAt) }),
    change.decidedByLogin &&
      t('changes.decidedBy', { login: change.decidedByLogin, time: formatTime(change.decidedAt) }),
  ].filter(Boolean);
  return (
    <article aria-label={change.summary} className="h-full min-w-0">
      <SectionPanel
        title={<span className="break-words">{change.summary}</span>}
        subtitle={meta.map((part, i) => (
          <span key={i}>
            {i > 0 && ' · '}
            <span className="whitespace-nowrap">{part}</span>
          </span>
        ))}
        actions={<DecisionStatusBadge status={change.status} />}
        bodyClassName="gap-4"
        footer={
          (mine || can.cancel || can.decide) && (
            <>
              {mine && (
                <p className="mr-auto min-w-0 text-xs leading-4 text-pretty text-muted-foreground">
                  {t('changes.mine')}
                </p>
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
            </>
          )
        }
      >
        {change.comment && (
          <p className="rounded-xl bg-muted/50 px-4 py-2.5 text-sm break-words">
            «{change.comment}»
          </p>
        )}
        <ChangeDiffView change={change} ctx={ctx} />
      </SectionPanel>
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

  const list = query.data ? shown(query.data.changes) : undefined;

  const filters = (
    <FilterPanel
      label={t('filterPanel.title')}
      active={status === 'pending' ? 0 : 1}
      onReset={() => setStatus('pending')}
    >
      <FilterField label={t('changes.filter.status')}>
        {(id) => (
          <Select
            value={status || ANY}
            onValueChange={(v) => setStatus(v === ANY ? '' : (v as PendingChangeStatus))}
          >
            <SelectTrigger id={id}>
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
        )}
      </FilterField>
    </FilterPanel>
  );

  return (
    <Page title={t('nav.changes')} subtitle={t('changes.subtitle')} actions={filters}>
      <Alert role="note" variant="info">
        <Info aria-hidden />
        <AlertDescription>
          <p>{t('changes.rules')}</p>
          {!manages && <p>{t('changes.readOnly')}</p>}
        </AlertDescription>
      </Alert>
      {focusId && (
        <FocusNotice
          text={t('changes.focused')}
          showAllLabel={t('changes.focused.showAll')}
          onShowAll={() => setFocusId('')}
        />
      )}
      <Toolbar
        actions={list && <ToolbarCount>{t('changes.count', { n: list.length })}</ToolbarCount>}
      />
      <QueryView
        query={query}
        isEmpty={(d) => shown(d.changes).length === 0}
        empty={
          status !== 'pending' || focusId ? (
            <EmptyState
              kind="filtered"
              bordered
              onResetFilter={() => {
                setStatus('pending');
                setFocusId('');
              }}
            />
          ) : (
            <EmptyState
              bordered
              icon={<GitPullRequestArrow />}
              title={t('changes.empty')}
              description={t('changes.emptyHint')}
            />
          )
        }
      >
        {(d) => (
          <PanelGrid columns={2} minWidth={480} fill>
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
          </PanelGrid>
        )}
      </QueryView>

      {deciding && (
        <DecideChangeDialog
          change={deciding.change}
          approve={deciding.approve}
          ctx={query.data?.ctx ?? {}}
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
  ctx,
  onClose,
}: {
  change: PendingChange;
  approve: boolean;
  ctx: DiffContext;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [comment, setComment] = useState('');
  const tooLong = comment.length > COMMENT_MAX;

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
      size="lg"
      onOpenChange={(open) => !open && onClose(false)}
      title={approve ? t('changes.approve.title') : t('changes.reject.title')}
      description={change.summary}
      submitLabel={approve ? t('changes.approve') : t('changes.reject')}
      submitVariant={approve ? 'default' : 'destructive'}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <p className="text-sm text-pretty text-muted-foreground">
        {approve
          ? t('changes.approve.effect', { login: change.authorLogin })
          : t('changes.reject.effect')}
      </p>
      {/* What exactly is being decided, right where the decision is made. */}
      <ChangeDiffView change={change} ctx={ctx} />
      <CommentField value={comment} onChange={setComment} label={t('changes.comment')} />
    </FormDialog>
  );
}
