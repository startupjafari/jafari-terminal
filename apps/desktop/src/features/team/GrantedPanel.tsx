import { useEffect, useState, type ReactNode } from 'react';
import { KeyRound, ShieldQuestion } from 'lucide-react';
import type { AccessRequest, RequestableAccess } from '@jafari-terminal/shared-types/team';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { ListRow } from '../../shared/ui/list-row';
import { Panel } from '../../shared/ui/panel';
import { ListSkeleton } from '../../shared/ui/skeletons';
import { Textarea } from '../../shared/ui/textarea';
import { useTeamAccess } from '../../stores/teamAccess';
import { toast } from '../../stores/toasts';
import {
  charCount,
  formatDuration,
  formatLeft,
  MAX_COMMENT_CHARS,
  requestTarget,
  useNowSecs,
} from './access';
import { TargetLabel } from './AccessView';
import { formatTeamTime } from './format';

/**
 * «Действующие разрешения» (phase 3): grants of other members that are in
 * force and that this member may end before their time — as an approver of
 * the policy, an administrator or the owner. «Завершить досрочно» asks first
 * and takes an optional comment the member will see. The Team Server decides
 * who may; a phase 2 server cannot do it at all, which is said instead of a
 * list.
 */
export function GrantedPanel() {
  useEffect(() => {
    void useTeamAccess.getState().loadGranted();
  }, []);
  const list = useTeamAccess((s) => s.granted);
  const unsupported = useTeamAccess((s) => s.endGrantUnsupported);
  const offer = useTeamAccess((s) => s.requestable.items);
  const now = useNowSecs();
  const [ending, setEnding] = useState<AccessRequest | null>(null);
  // A grant whose time ran out while the list is on screen is no longer in force.
  const items = list.items?.filter((r) => (r.grantExpiresAt ?? 0) > now) ?? null;

  let body: ReactNode;
  if (unsupported)
    body = (
      <EmptyState
        icon={<ShieldQuestion />}
        title={t('team.granted.unsupported.title')}
        description={t('team.granted.unsupported.hint')}
      />
    );
  else if (items === null && list.phase === 'error')
    body = (
      <ErrorState
        title={t('team.granted.error')}
        message={list.error ? describeError(list.error) : undefined}
        onRetry={() => void useTeamAccess.getState().loadGranted()}
      />
    );
  else if (items === null) body = <ListSkeleton rows={3} trailing />;
  else if (items.length === 0)
    body = (
      <EmptyState
        icon={<KeyRound />}
        title={t('team.granted.empty.title')}
        description={t('team.granted.empty.hint')}
      />
    );
  else
    body = (
      <ul
        className="min-h-0 flex-1 divide-y divide-border overflow-y-auto"
        data-testid="team-granted"
      >
        {items.map((r) => (
          <li key={r.id}>
            <GrantRow request={r} offer={offer} now={now} onEnd={() => setEnding(r)} />
          </li>
        ))}
      </ul>
    );

  return (
    <Panel
      aria-label={t('team.granted.title')}
      title={t('team.granted.title')}
      description={t('team.granted.description')}
      footer={
        !unsupported && items && items.length > 0
          ? t('team.granted.count', { count: items.length })
          : undefined
      }
    >
      {list.error && items !== null && !unsupported && (
        <p
          role="alert"
          className="border-b border-destructive/50 bg-destructive/10 px-(--pad-x) py-2 text-body"
        >
          {describeError(list.error)}
        </p>
      )}
      {body}
      <Dialog
        open={ending !== null}
        title={t('team.granted.dialog.title', { who: ending?.memberLogin ?? '' })}
        onClose={() => setEnding(null)}
        width={480}
      >
        {ending && (
          <EndForm key={ending.id} request={ending} offer={offer} onClose={() => setEnding(null)} />
        )}
      </Dialog>
    </Panel>
  );
}

function GrantRow({
  request: r,
  offer,
  now,
  onEnd,
}: {
  request: AccessRequest;
  offer: readonly RequestableAccess[] | null;
  now: number;
  onEnd: () => void;
}) {
  const end = r.grantExpiresAt ?? now;
  const label = t('team.granted.row', {
    who: r.memberLogin,
    target: requestTarget(r, offer),
    time: formatTeamTime(end),
  });
  return (
    <div data-grant={r.id}>
      <ListRow
        tabIndex={0}
        aria-label={label}
        icon={<KeyRound />}
        trailing={
          <>
            <Badge variant="success">{formatLeft(end - now)}</Badge>
            <Button aria-label={`${t('team.granted.end')}: ${label}`} onClick={onEnd}>
              {t('team.granted.end')}
            </Button>
          </>
        }
      >
        <span className="shrink-0 font-medium text-foreground" data-selectable>
          {r.memberLogin}
        </span>
        <TargetLabel request={r} offer={offer} />
        <span className="ml-auto min-w-0 truncate text-caption text-muted-foreground">
          {t('team.access.until', { time: formatTeamTime(end) })}
        </span>
      </ListRow>
      <div className="flex flex-col gap-0.5 px-(--pad-x) pb-2 pl-[calc(var(--pad-x)+var(--icon)+0.5rem)] text-caption text-muted-foreground">
        <p className="break-words" data-selectable>
          {t('team.access.reasonLine', { reason: r.reason })}
        </p>
        {r.decidedByLogin && <p>{t('team.granted.by', { who: r.decidedByLogin })}</p>}
      </div>
    </div>
  );
}

function EndForm({
  request: r,
  offer,
  onClose,
}: {
  request: AccessRequest;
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
      await useTeamAccess.getState().endGrant(r.id, text);
      toast.success(t('team.granted.ended', { who: r.memberLogin }));
      onClose();
    } catch (e) {
      const err = toIpcError(e);
      if (err.code === 'team.forbidden') setFailure(t('team.granted.forbidden'));
      else if (err.code === 'team.conflict' || err.code === 'team.not_found') {
        toast.info(t('team.granted.conflict'));
        onClose();
      } else if (err.code === 'team.end_grant_unsupported') {
        // The panel now says it instead of the list.
        toast.error(t('team.error.end_grant_unsupported'));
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
        <dt className="text-caption text-muted-foreground">{t('team.granted.dialog.until')}</dt>
        <dd>
          {r.grantExpiresAt ? formatTeamTime(r.grantExpiresAt) : formatDuration(r.durationSecs)}
        </dd>
        <dt className="text-caption text-muted-foreground">{t('team.access.reason')}</dt>
        <dd className="break-words whitespace-pre-wrap" data-selectable>
          {r.reason}
        </dd>
      </dl>
      <p className="text-caption text-muted-foreground">{t('team.granted.dialog.note')}</p>
      <Field
        label={t('team.inbox.comment')}
        hint={t('team.granted.commentHint')}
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
        primary={{ label: t('team.granted.end'), submit: true, destructive: true, busy }}
        cancel={onClose}
      />
    </form>
  );
}
