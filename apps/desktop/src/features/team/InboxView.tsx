import { useEffect, useState, type ReactNode } from 'react';
import { Inbox, UserRound } from 'lucide-react';
import type { AccessRequest, RequestableAccess } from '@jafari-terminal/shared-types/team';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { ListRow } from '../../shared/ui/list-row';
import { Panel } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { ListSkeleton } from '../../shared/ui/skeletons';
import { Textarea } from '../../shared/ui/textarea';
import { useTeam } from '../../stores/team';
import { useTeamAccess } from '../../stores/teamAccess';
import { toast } from '../../stores/toasts';
import { charCount, formatDuration, MAX_COMMENT_CHARS, requestTarget } from './access';
import { TargetLabel } from './AccessView';
import { formatTeamTime } from './format';
import { GrantedPanel } from './GrantedPanel';

type Decision = { request: AccessRequest; approve: boolean };

/**
 * «Ожидают моего решения»: requests of others that this member may decide —
 * who, what, for how long and why — with «Одобрить» / «Отклонить». Shown only
 * to approvers (`capabilities.approveAccess`); the Team Server still decides
 * who may, and its refusal is said in plain words. Next to it (phase 3): the
 * grants in force this member may end early.
 */
export function InboxView() {
  return (
    <PanelGrid cols={2}>
      <InboxPanel />
      <GrantedPanel />
    </PanelGrid>
  );
}

function InboxPanel() {
  useEffect(() => {
    const s = useTeamAccess.getState();
    void s.loadInbox();
    // Group names for the targets, when the approver may ask for them too.
    if (s.requestable.phase === 'idle') void s.loadRequestable();
  }, []);
  const list = useTeamAccess((s) => s.inbox);
  const offer = useTeamAccess((s) => s.requestable.items);
  const me = useTeam((s) => s.status?.member?.id ?? null);
  const [deciding, setDeciding] = useState<Decision | null>(null);
  const items = list.items;

  let body: ReactNode;
  if (items === null && list.phase === 'error')
    body = (
      <ErrorState
        title={t('team.inbox.error')}
        message={list.error ? describeError(list.error) : undefined}
        onRetry={() => void useTeamAccess.getState().loadInbox()}
      />
    );
  else if (items === null) body = <ListSkeleton rows={4} trailing />;
  else if (items.length === 0)
    body = (
      <EmptyState
        icon={<Inbox />}
        title={t('team.inbox.empty.title')}
        description={t('team.inbox.empty.hint')}
      />
    );
  else
    body = (
      <ul
        className="min-h-0 flex-1 divide-y divide-border overflow-y-auto"
        data-testid="team-inbox"
      >
        {items.map((r) => (
          <li key={r.id}>
            <InboxRow
              request={r}
              offer={offer}
              own={r.memberId === me}
              onDecide={(approve) => setDeciding({ request: r, approve })}
            />
          </li>
        ))}
      </ul>
    );

  return (
    <Panel
      aria-label={t('team.inbox.title')}
      title={t('team.inbox.title')}
      description={t('team.inbox.description')}
      footer={
        items && items.length > 0 ? t('team.inbox.count', { count: items.length }) : undefined
      }
    >
      {list.error && items !== null && (
        <p
          role="alert"
          className="border-b border-destructive/50 bg-destructive/10 px-(--pad-x) py-2 text-body"
        >
          {describeError(list.error)}
        </p>
      )}
      {body}
      <DecideDialog decision={deciding} offer={offer} onClose={() => setDeciding(null)} />
    </Panel>
  );
}

function InboxRow({
  request: r,
  offer,
  own,
  onDecide,
}: {
  request: AccessRequest;
  offer: readonly RequestableAccess[] | null;
  own: boolean;
  onDecide: (approve: boolean) => void;
}) {
  const label = t('team.inbox.row', {
    who: r.memberLogin,
    target: requestTarget(r, offer),
    duration: formatDuration(r.durationSecs),
  });
  return (
    <div data-request={r.id}>
      <ListRow
        tabIndex={0}
        aria-label={label}
        icon={<UserRound />}
        trailing={
          own ? undefined : (
            <>
              <Button
                variant="primary"
                aria-label={`${t('team.inbox.approve')}: ${label}`}
                onClick={() => onDecide(true)}
              >
                {t('team.inbox.approve')}
              </Button>
              <Button
                aria-label={`${t('team.inbox.deny')}: ${label}`}
                onClick={() => onDecide(false)}
              >
                {t('team.inbox.deny')}
              </Button>
            </>
          )
        }
      >
        <span className="shrink-0 font-medium text-foreground" data-selectable>
          {r.memberLogin}
        </span>
        <TargetLabel request={r} offer={offer} />
        <span className="shrink-0 text-caption text-muted-foreground">
          {formatDuration(r.durationSecs)}
        </span>
        <span className="ml-auto min-w-0 truncate text-caption text-muted-foreground">
          {t('team.inbox.asked', { time: formatTeamTime(r.createdAt) })}
        </span>
      </ListRow>
      <div className="flex flex-col gap-0.5 px-(--pad-x) pb-2 pl-[calc(var(--pad-x)+var(--icon)+0.5rem)] text-caption text-muted-foreground">
        <p className="break-words" data-selectable>
          {t('team.access.reasonLine', { reason: r.reason })}
        </p>
        <p>{t('team.access.pendingUntil', { time: formatTeamTime(r.expiresAt) })}</p>
        {own && <p className="text-foreground">{t('team.inbox.yours')}</p>}
      </div>
    </div>
  );
}

function DecideDialog({
  decision,
  offer,
  onClose,
}: {
  decision: Decision | null;
  offer: readonly RequestableAccess[] | null;
  onClose: () => void;
}) {
  const who = decision?.request.memberLogin ?? '';
  return (
    <Dialog
      open={decision !== null}
      title={t(
        decision?.approve === false ? 'team.inbox.dialog.deny' : 'team.inbox.dialog.approve',
        {
          who,
        },
      )}
      onClose={onClose}
      width={480}
    >
      {decision && (
        <DecideForm
          key={`${decision.request.id}:${decision.approve}`}
          decision={decision}
          offer={offer}
          onClose={onClose}
        />
      )}
    </Dialog>
  );
}

function DecideForm({
  decision: { request: r, approve },
  offer,
  onClose,
}: {
  decision: Decision;
  offer: readonly RequestableAccess[] | null;
  onClose: () => void;
}) {
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const text = comment.trim();
    if (charCount(text) > MAX_COMMENT_CHARS) {
      setError(t('team.inbox.commentLong', { max: MAX_COMMENT_CHARS }));
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await useTeamAccess.getState().decide(r.id, approve, text);
      toast.success(
        approve ? t('team.inbox.approved', { who: r.memberLogin }) : t('team.inbox.denied'),
      );
      onClose();
    } catch (e) {
      const err = toIpcError(e);
      if (err.code === 'team.forbidden') setFailure(t('team.inbox.forbidden'));
      else if (err.code === 'team.conflict' || err.code === 'team.not_found') {
        toast.info(t('team.inbox.conflict'));
        onClose();
      } else if (err.code === 'validation.invalid')
        setError(t('team.inbox.commentLong', { max: MAX_COMMENT_CHARS }));
      else setFailure(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-3 text-body"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <dl className="grid grid-cols-[--spacing(28)_1fr] items-baseline gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-3">
        <dt className="text-caption text-muted-foreground">{t('team.inbox.dialog.who')}</dt>
        <dd className="font-medium" data-selectable>
          {r.memberLogin}
        </dd>
        <dt className="text-caption text-muted-foreground">{t('team.access.target')}</dt>
        <dd className="flex min-w-0 items-center gap-2">
          <TargetLabel request={r} offer={offer} />
        </dd>
        <dt className="text-caption text-muted-foreground">{t('team.access.duration')}</dt>
        <dd>{formatDuration(r.durationSecs)}</dd>
        <dt className="text-caption text-muted-foreground">{t('team.access.reason')}</dt>
        <dd className="break-words whitespace-pre-wrap" data-selectable>
          {r.reason}
        </dd>
        <dt className="text-caption text-muted-foreground">{t('team.inbox.dialog.policy')}</dt>
        <dd className="break-words">{r.policyName}</dd>
      </dl>
      {approve && (
        <p className="text-caption text-muted-foreground">
          {t('team.inbox.dialog.approveNote', { duration: formatDuration(r.durationSecs) })}
        </p>
      )}
      <Field
        label={t('team.inbox.comment')}
        hint={t(approve ? 'team.inbox.commentHint.approve' : 'team.inbox.commentHint.deny')}
        error={error}
      >
        {(id) => (
          <Textarea
            id={id}
            rows={2}
            value={comment}
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setComment(e.target.value);
              setError(null);
            }}
            className="resize-y"
          />
        )}
      </Field>
      {failure && (
        <p role="alert" className="text-caption text-destructive">
          {failure}
        </p>
      )}
      <DialogActions
        primary={{
          label: approve ? t('team.inbox.approve') : t('team.inbox.deny'),
          submit: true,
          busy,
        }}
        cancel={onClose}
      />
    </form>
  );
}
