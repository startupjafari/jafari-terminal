import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Info, KeyRound, ShieldQuestion } from 'lucide-react';
import type { AccessRequest, RequestableAccess } from '@jafari-terminal/shared-types/team';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Field } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t, type MessageKey } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { ListRow } from '../../shared/ui/list-row';
import { Panel } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { FormSkeleton, ListSkeleton } from '../../shared/ui/skeletons';
import { Textarea } from '../../shared/ui/textarea';
import { useTeamAccess } from '../../stores/teamAccess';
import { toast } from '../../stores/toasts';
import { EnvironmentBadge } from '../server/environment';
import {
  accessTargets,
  charCount,
  defaultDuration,
  durationChoices,
  formatDuration,
  formatLeft,
  MAX_REASON_CHARS,
  requestState,
  requestTarget,
  STATE_TONE,
  useNowSecs,
  validateAccessForm,
  type AccessFormErrors,
  type AccessTarget,
} from './access';
import { formatTeamTime } from './format';
import { teamEnvironment } from './ids';

/**
 * «Доступ по запросу»: the form to ask for an environment or a group for a
 * while, and the member's own requests with what became of them. Two equal
 * panels; on a narrow window they stack.
 */
export function AccessView() {
  useEffect(() => {
    const s = useTeamAccess.getState();
    void s.loadRequestable();
    void s.loadMine();
  }, []);
  const unsupported = useTeamAccess((s) => s.unsupported);
  if (unsupported)
    return (
      <Panel className="flex-1">
        <EmptyState
          icon={<ShieldQuestion />}
          title={t('team.access.unsupported.title')}
          description={t('team.access.unsupported.hint')}
        />
      </Panel>
    );
  return (
    <PanelGrid cols={2}>
      <RequestPanel />
      <MyRequestsPanel />
    </PanelGrid>
  );
}

// ---- the form -------------------------------------------------------------------

function RequestPanel() {
  const list = useTeamAccess((s) => s.requestable);
  let body: ReactNode;
  if (list.items === null && list.phase === 'error')
    body = (
      <ErrorState
        title={t('team.access.offer.error')}
        message={list.error ? describeError(list.error) : undefined}
        onRetry={() => void useTeamAccess.getState().loadRequestable()}
      />
    );
  else if (list.items === null) body = <FormSkeleton fields={3} padded={false} />;
  else if (accessTargets(list.items).length === 0)
    body = (
      <EmptyState
        icon={<KeyRound />}
        title={t('team.access.offer.empty.title')}
        description={t('team.access.offer.empty.hint')}
      />
    );
  else body = <RequestForm offer={list.items} />;
  return (
    <Panel
      aria-label={t('team.access.request.title')}
      title={t('team.access.request.title')}
      description={t('team.access.request.description')}
      padded
      scroll
    >
      {body}
    </Panel>
  );
}

function RequestForm({ offer }: { offer: RequestableAccess[] }) {
  const targets = useMemo(() => accessTargets(offer), [offer]);
  const [key, setKey] = useState(() => (targets.length === 1 ? targets[0]!.key : ''));
  const target: AccessTarget | null = targets.find((x) => x.key === key) ?? null;
  const [duration, setDuration] = useState(() => defaultDuration(target?.maxSecs ?? 3600));
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<AccessFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const choices = target ? durationChoices(target.maxSecs) : [];

  const pick = (next: string) => {
    setKey(next);
    setErrors((e) => ({ ...e, target: undefined, duration: undefined }));
    const max = targets.find((x) => x.key === next)?.maxSecs;
    // A shorter limit than the duration picked: back to a duration it allows.
    if (max !== undefined && (duration > max || !durationChoices(max).includes(duration)))
      setDuration(defaultDuration(max));
  };

  const submit = async () => {
    const found = validateAccessForm({ target, durationSecs: duration, reason });
    setErrors(found);
    setFailure(null);
    if (Object.keys(found).length > 0 || !target) return;
    setBusy(true);
    try {
      await useTeamAccess.getState().request({
        environment: target.environment,
        groupId: target.groupId,
        durationSecs: duration,
        reason: reason.trim(),
      });
      toast.success(t('team.access.sent'));
      setReason('');
    } catch (e) {
      const err = toIpcError(e);
      const field = (err.details as { field?: unknown } | undefined)?.field;
      if (err.code === 'validation.invalid' && field === 'reason')
        setErrors({ reason: t('team.access.error.reasonEmpty') });
      else if (err.code === 'validation.invalid')
        setErrors({ target: t('team.access.error.target') });
      else if (err.code === 'team.no_access') {
        setFailure(t('team.access.error.noPolicy'));
        void useTeamAccess.getState().loadRequestable();
      } else if (err.code === 'team.invalid') setFailure(t('team.access.error.rejected'));
      else setFailure(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const count = charCount(reason.trim());
  return (
    <form
      noValidate
      aria-label={t('team.access.request.title')}
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Field
        label={t('team.access.target')}
        hint={t('team.access.targetHint')}
        error={errors.target}
      >
        {(id) => (
          <Choice
            id={id}
            value={key}
            onChange={pick}
            placeholder={t('team.access.targetPlaceholder')}
            options={targets.map((x) => ({
              value: x.key,
              label: x.environment
                ? t('team.access.target.env', { name: x.name })
                : t('team.access.target.group', { name: x.name }),
            }))}
          />
        )}
      </Field>
      <Field
        label={t('team.access.duration')}
        hint={
          target
            ? t('team.access.durationHint', { max: formatDuration(target.maxSecs) })
            : undefined
        }
        error={errors.duration}
      >
        {(id) => (
          <Choice
            id={id}
            value={String(duration)}
            onChange={(v) => {
              setDuration(Number(v));
              setErrors((e) => ({ ...e, duration: undefined }));
            }}
            disabled={!target}
            options={(choices.length ? choices : [duration]).map((s) => ({
              value: String(s),
              label: formatDuration(s),
            }))}
          />
        )}
      </Field>
      <Field
        label={t('team.access.reason')}
        hint={t('team.access.reasonCount', { count, max: MAX_REASON_CHARS })}
        error={errors.reason}
      >
        {(id) => (
          <Textarea
            id={id}
            rows={3}
            value={reason}
            placeholder={t('team.access.reasonPlaceholder')}
            aria-invalid={errors.reason ? true : undefined}
            onChange={(e) => {
              setReason(e.target.value);
              setErrors((x) => ({ ...x, reason: undefined }));
            }}
            className="resize-y"
          />
        )}
      </Field>
      <p className="flex gap-2 text-caption text-muted-foreground">
        <Info size={16} aria-hidden className="mt-0.5 shrink-0" />
        <span>{t('team.access.honest')}</span>
      </p>
      {failure && (
        <p role="alert" className="text-caption text-destructive">
          {failure}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" variant="primary" busy={busy}>
          {t('team.access.submit')}
        </Button>
      </div>
    </form>
  );
}

// ---- own requests ---------------------------------------------------------------

function MyRequestsPanel() {
  const list = useTeamAccess((s) => s.mine);
  const offer = useTeamAccess((s) => s.requestable.items);
  const now = useNowSecs();
  const items = list.items;
  let body: ReactNode;
  if (items === null && list.phase === 'error')
    body = (
      <ErrorState
        title={t('team.access.mine.error')}
        message={list.error ? describeError(list.error) : undefined}
        onRetry={() => void useTeamAccess.getState().loadMine()}
      />
    );
  else if (items === null) body = <ListSkeleton rows={4} trailing />;
  else if (items.length === 0)
    body = (
      <EmptyState
        icon={<KeyRound />}
        title={t('team.access.mine.empty.title')}
        description={t('team.access.mine.empty.hint')}
      />
    );
  else
    body = (
      <ul
        className="min-h-0 flex-1 divide-y divide-border overflow-y-auto"
        data-testid="team-my-requests"
      >
        {items.map((r) => (
          <li key={r.id}>
            <RequestRow request={r} offer={offer} now={now} />
          </li>
        ))}
      </ul>
    );
  return (
    <Panel
      aria-label={t('team.access.mine.title')}
      title={t('team.access.mine.title')}
      footer={
        items && items.length > 0 ? t('team.access.count', { count: items.length }) : undefined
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
    </Panel>
  );
}

/** The target of a request: the environment's badge and name, or the group's. */
export function TargetLabel({
  request,
  offer,
}: {
  request: Pick<AccessRequest, 'environment' | 'groupId' | 'principal' | 'groupName'>;
  offer: readonly RequestableAccess[] | null;
}) {
  return (
    <>
      {request.environment && <EnvironmentBadge env={teamEnvironment(request.environment)} />}
      <span className="min-w-0 truncate font-medium text-foreground">
        {requestTarget(request, offer)}
      </span>
    </>
  );
}

function RequestRow({
  request: r,
  offer,
  now,
}: {
  request: AccessRequest;
  offer: readonly RequestableAccess[] | null;
  now: number;
}) {
  const [busy, setBusy] = useState(false);
  const state = requestState(r, now);
  const word = t(`team.access.status.${state}` as MessageKey);
  const badge =
    state === 'active' && r.grantExpiresAt
      ? `${word} · ${formatLeft(r.grantExpiresAt - now)}`
      : word;
  const when =
    state === 'pending'
      ? t('team.access.pendingUntil', { time: formatTeamTime(r.expiresAt) })
      : state === 'active' && r.grantExpiresAt
        ? t('team.access.until', { time: formatTeamTime(r.grantExpiresAt) })
        : (state === 'ended' || state === 'revoked') && r.grantExpiresAt
          ? t('team.access.endedAt', { time: formatTeamTime(r.grantExpiresAt) })
          : formatTeamTime(r.decidedAt ?? r.createdAt);
  const cancel = async () => {
    setBusy(true);
    try {
      await useTeamAccess.getState().cancel(r.id);
      toast.success(t('team.access.cancelled'));
    } catch (e) {
      toast.error(describeError(e));
      void useTeamAccess.getState().loadMine();
    } finally {
      setBusy(false);
    }
  };
  const label = t('team.access.row', {
    target: requestTarget(r, offer),
    duration: formatDuration(r.durationSecs),
    status: badge,
  });
  return (
    <div data-request={r.id} data-state={state}>
      <ListRow
        tabIndex={0}
        aria-label={label}
        icon={<KeyRound />}
        trailing={
          <>
            <Badge variant={STATE_TONE[state]}>{badge}</Badge>
            {state === 'pending' && (
              <Button busy={busy} onClick={() => void cancel()}>
                {t('team.access.cancel')}
              </Button>
            )}
          </>
        }
      >
        <TargetLabel request={r} offer={offer} />
        <span className="shrink-0 text-caption text-muted-foreground">
          {formatDuration(r.durationSecs)}
        </span>
        <span className="ml-auto min-w-0 truncate text-caption text-muted-foreground">{when}</span>
      </ListRow>
      <Details request={r} state={state} />
    </div>
  );
}

/** The second lines of a request: why it was asked, and what the approver said. */
function Details({ request: r, state }: { request: AccessRequest; state: string }) {
  const who = r.decidedByLogin ?? '';
  return (
    <div className="flex flex-col gap-0.5 px-(--pad-x) pb-2 pl-[calc(var(--pad-x)+var(--icon)+0.5rem)] text-caption text-muted-foreground">
      <p className="break-words" data-selectable>
        {t('team.access.reasonLine', { reason: r.reason })}
      </p>
      {state === 'revoked' && (
        <p className="text-foreground">{t('team.access.revokedLine', { who })}</p>
      )}
      {r.comment && (
        <p
          className={state === 'denied' ? 'break-words text-foreground' : 'break-words'}
          data-selectable
        >
          {t('team.access.commentLine', { who, comment: r.comment })}
        </p>
      )}
    </div>
  );
}
