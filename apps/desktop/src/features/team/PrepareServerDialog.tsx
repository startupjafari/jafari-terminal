import { useState, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info, RefreshCw, TriangleAlert } from 'lucide-react';
import type { TeamPrepareIssue, TeamPreparePlan } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field } from '../../components/Field';
import { describeError } from '../../ipc/errors';
import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Checkbox } from '../../shared/ui/checkbox';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { getSudoChoice, SudoControl, useSudo } from '../server/sudo';
import { formatTeamTime } from './format';
import { teamAddress } from './ids';
import {
  closePrepare,
  issueText,
  personalSessions,
  prepareFailure,
  stepLines,
  usePrepare,
  type PrepareStage,
  type StepState,
} from './prepare';

const STAGES: readonly PrepareStage[] = ['pick', 'plan', 'confirm', 'run'];

/**
 * The wizard «Подготовить сервер» (owner and administrator): pick the team
 * server and the personal session to work over → the plan as the core made it
 * (exact files, steps, what is in the way) → how to get root and an explicit
 * confirmation → the run, step by step, and how it ended.
 *
 * The core applies and rolls back by itself and cannot be told to stop, so the
 * dialog never pretends to cancel: closing it mid-run says what goes on.
 */
export function PrepareServerDialog() {
  const open = usePrepare((s) => s.open);
  const stage = usePrepare((s) => s.stage);
  const running = usePrepare((s) => s.running);
  const [leaving, setLeaving] = useState(false);
  // The question belongs to one run: it goes away with it.
  if (leaving && !running) setLeaving(false);
  const close = () => {
    // Mid-run: not without saying that the run goes on (see `RunStep`).
    if (running) setLeaving(true);
    else closePrepare();
  };
  const hide = () => {
    setLeaving(false);
    closePrepare();
  };
  return (
    <Dialog
      open={open}
      title={t('team.prepare.title')}
      description={t('team.prepare.stage', {
        n: STAGES.indexOf(stage) + 1,
        total: STAGES.length,
        name: t(`team.prepare.stage.${stage}` as MessageKey),
      })}
      onClose={close}
      width={680}
    >
      {stage === 'pick' && <PickStep onClose={close} />}
      {stage === 'plan' && <PlanStep onClose={close} />}
      {stage === 'confirm' && <ConfirmStep onClose={close} />}
      {stage === 'run' && (
        <RunStep
          leaving={leaving && running}
          onStay={() => setLeaving(false)}
          onHide={hide}
          onClose={close}
        />
      )}
    </Dialog>
  );
}

// ---- 1: what and where --------------------------------------------------------------

function PickStep({ onClose }: { onClose: () => void }) {
  const servers = useTeam((s) => s.catalog?.servers);
  const sessions = useSessions((s) => s.sessions);
  const serverId = usePrepare((s) => s.serverId);
  const sessionId = usePrepare((s) => s.sessionId);
  const planning = usePrepare((s) => s.planning);
  const planError = usePrepare((s) => s.planError);
  const personal = personalSessions(sessions);
  // A session that ended meanwhile is no longer a choice.
  const session = personal.find((s) => s.id === sessionId) ?? null;
  const server = servers?.find((s) => s.id === serverId) ?? null;

  return (
    <div className="flex flex-col gap-3 text-body">
      <p>{t('team.prepare.intro')}</p>
      <div className="rounded-xl bg-muted px-4 py-3">
        <p className="text-label">{t('team.prepare.needs')}</p>
        <ul className="mt-1 list-disc pl-5 text-caption text-muted-foreground">
          <li>{t('team.prepare.needs.openssh')}</li>
          <li>{t('team.prepare.needs.root')}</li>
          <li>{t('team.prepare.needs.noAgent')}</li>
          <li>{t('team.prepare.needs.session')}</li>
        </ul>
      </div>
      <Field
        label={t('team.prepare.server')}
        hint={servers && servers.length > 0 ? t('team.prepare.serverHint') : undefined}
        error={servers && servers.length === 0 ? t('team.prepare.noServers') : undefined}
      >
        {(id) => (
          <Choice
            id={id}
            value={server?.id ?? ''}
            onChange={(v) => usePrepare.getState().pick({ serverId: v || null })}
            placeholder={t('team.prepare.serverPlaceholder')}
            disabled={!servers || servers.length === 0 || planning}
            options={(servers ?? []).map((s) => ({
              value: s.id,
              label: `${s.name} — ${teamAddress(s)}`,
            }))}
          />
        )}
      </Field>
      <Field
        label={t('team.prepare.session')}
        hint={personal.length > 0 ? t('team.prepare.sessionHint') : undefined}
        error={personal.length === 0 ? t('team.prepare.noSessions') : undefined}
      >
        {(id) => (
          <Choice
            id={id}
            value={session?.id ?? ''}
            onChange={(v) => usePrepare.getState().pick({ sessionId: v || null })}
            placeholder={t('team.prepare.sessionPlaceholder')}
            disabled={personal.length === 0 || planning}
            options={personal.map((s) => ({
              value: s.id,
              label:
                s.kind.type === 'ssh'
                  ? `${s.kind.profileName} — ${s.kind.username}@${s.kind.host}`
                  : s.title,
            }))}
          />
        )}
      </Field>
      {planError && (
        <p role="alert" className="text-caption text-destructive">
          {describeError(planError)}
        </p>
      )}
      <DialogActions
        primary={{
          label: t('team.prepare.showPlan'),
          busy: planning,
          disabled: !server || !session,
          onClick: () => void usePrepare.getState().loadPlan(),
        }}
        cancel={onClose}
      />
    </div>
  );
}

// ---- 2: the plan --------------------------------------------------------------------

function PlanStep({ onClose }: { onClose: () => void }) {
  const plan = usePrepare((s) => s.plan);
  const planning = usePrepare((s) => s.planning);
  const planError = usePrepare((s) => s.planError);
  const { setStage, loadPlan } = usePrepare.getState();
  const blocked = !plan || plan.blockers.length > 0;
  return (
    <div className="flex flex-col gap-3 text-body">
      {planError && (
        <p role="alert" className="text-caption text-destructive">
          {describeError(planError)}
        </p>
      )}
      {plan && <PlanBody plan={plan} />}
      <DialogActions
        primary={{
          label: t('team.prepare.next'),
          disabled: blocked || planning,
          onClick: () => setStage('confirm'),
        }}
        cancel={onClose}
        extra={
          <>
            <Button disabled={planning} onClick={() => setStage('pick')}>
              {t('team.prepare.back')}
            </Button>
            <Button icon={<RefreshCw size={16} />} busy={planning} onClick={() => void loadPlan()}>
              {t('team.prepare.replan')}
            </Button>
          </>
        }
      />
    </div>
  );
}

function PlanBody({ plan }: { plan: TeamPreparePlan }) {
  const facts: [string, ReactNode][] = [
    [t('team.prepare.plan.server'), plan.serverName],
    [t('team.prepare.plan.address'), <Mono key="a">{plan.address}</Mono>],
    [t('team.prepare.plan.access'), t(`team.gateway.details.${plan.access}`)],
    [
      t('team.prepare.plan.openssh'),
      plan.opensshVersion ? <Mono key="v">{plan.opensshVersion}</Mono> : t('team.prepare.unknown'),
    ],
    [
      t('team.prepare.plan.hostKey'),
      plan.hostKeyFingerprint ? (
        <Mono key="k">{plan.hostKeyFingerprint}</Mono>
      ) : (
        t('team.prepare.unknown')
      ),
    ],
    [
      t('team.prepare.plan.verify'),
      plan.verifyOsUser
        ? t('team.prepare.plan.verifyAs', { user: plan.verifyOsUser })
        : t('team.prepare.plan.verifyNone'),
    ],
    [
      t('team.prepare.plan.rollback'),
      t('team.prepare.plan.rollbackIn', { secs: plan.rollbackSecs }),
    ],
  ];
  return (
    <>
      {plan.blockers.length > 0 && (
        <Issues
          tone="error"
          title={t('team.prepare.blockers')}
          issues={plan.blockers}
          testId="prepare-blockers"
        />
      )}
      {plan.warnings.length > 0 && (
        <Issues
          tone="warning"
          title={t('team.prepare.warnings')}
          issues={plan.warnings}
          testId="prepare-warnings"
        />
      )}
      {plan.alreadyPrepared && !plan.warnings.some((w) => w.code === 'already_prepared') && (
        <p className="flex gap-2 text-caption text-muted-foreground">
          <Info size={16} aria-hidden className="mt-0.5 shrink-0" />
          <span>{t('team.prepare.issue.already_prepared')}</span>
        </p>
      )}
      <dl className="grid grid-cols-[--spacing(36)_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-xl bg-muted px-4 py-3">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-caption text-muted-foreground">{name}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <section aria-label={t('team.prepare.files')} className="flex flex-col gap-2">
        <h3 className="text-label">{t('team.prepare.files')}</h3>
        {plan.files.length === 0 && (
          <p className="text-caption text-muted-foreground">{t('team.prepare.filesNone')}</p>
        )}
        <ul className="flex flex-col gap-2" data-testid="prepare-files">
          {plan.files.map((f) => (
            <li key={f.path} className="rounded-lg border border-border">
              <p className="flex items-baseline gap-2 border-b border-border px-3 py-1.5">
                <span className="min-w-0 font-mono text-caption break-all" data-selectable>
                  {f.path}
                </span>
                <span className="ml-auto shrink-0 text-caption text-muted-foreground tabular-nums">
                  {t('team.prepare.fileMode', { mode: f.mode })}
                </span>
              </p>
              {f.described ? (
                <p className="px-3 py-1.5 text-caption text-muted-foreground">{f.content}</p>
              ) : (
                <pre
                  tabIndex={0}
                  className="max-h-40 overflow-auto px-3 py-1.5 font-mono text-caption whitespace-pre"
                  data-selectable
                >
                  {f.content}
                </pre>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section aria-label={t('team.prepare.commands')} className="flex flex-col gap-2">
        <h3 className="text-label">{t('team.prepare.commands')}</h3>
        <ol
          className="list-decimal rounded-lg bg-muted py-2 pr-3 pl-8 font-mono text-caption"
          data-testid="prepare-commands"
          data-selectable
        >
          {plan.commands.map((c, i) => (
            <li key={i} className="break-all">
              {c}
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return (
    <span className="font-mono text-caption break-all" data-selectable>
      {children}
    </span>
  );
}

function Issues({
  tone,
  title,
  issues,
  testId,
}: {
  tone: 'error' | 'warning';
  title: string;
  issues: TeamPrepareIssue[];
  testId: string;
}) {
  const Icon = tone === 'error' ? CircleAlert : TriangleAlert;
  return (
    <section
      role={tone === 'error' ? 'alert' : 'status'}
      aria-label={title}
      data-testid={testId}
      className={cn(
        'flex gap-2 rounded-lg border px-3 py-2',
        tone === 'error'
          ? 'border-destructive/50 bg-destructive/10'
          : 'border-warning/40 bg-warning/10',
      )}
    >
      <Icon
        size={16}
        aria-hidden
        className={cn('mt-0.5 shrink-0', tone === 'error' ? 'text-destructive' : 'text-warning')}
      />
      <div className="min-w-0">
        <p className="text-label">{title}</p>
        <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-caption">
          {issues.map((issue, i) => (
            <li key={`${issue.code}:${i}`} data-issue={issue.code}>
              {issueText(issue)}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ---- 3: root and the confirmation ---------------------------------------------------

function ConfirmStep({ onClose }: { onClose: () => void }) {
  const plan = usePrepare((s) => s.plan);
  const sessionId = usePrepare((s) => s.sessionId) ?? '';
  const sudo = useSudo(sessionId);
  const [confirmed, setConfirmed] = useState(false);
  const alive = useSessions((s) => s.sessions[sessionId]?.state === 'connected');
  if (!plan) return null;
  return (
    <div className="flex flex-col gap-3 text-body">
      <div className="flex flex-col gap-1">
        <p className="text-label">{t('team.prepare.sudo.title')}</p>
        <SudoControl sudo={sudo} />
        <p className="text-caption text-muted-foreground">{t('team.prepare.sudo.hint')}</p>
        {sudo.missingPassword && (
          <p className="text-caption text-muted-foreground">{t('team.prepare.sudo.missing')}</p>
        )}
      </div>
      <div className="rounded-xl bg-muted px-4 py-3 text-caption text-muted-foreground">
        <p>
          {t('team.prepare.confirm.what', { server: plan.serverName, count: plan.files.length })}
        </p>
        <p className="mt-1">{t('team.prepare.confirm.safety', { secs: plan.rollbackSecs })}</p>
      </div>
      <label className="flex items-start gap-2">
        <Checkbox
          className="mt-0.5"
          checked={confirmed}
          onCheckedChange={(c) => setConfirmed(c === true)}
        />
        <span>{t('team.prepare.confirm.check', { server: plan.serverName })}</span>
      </label>
      {!alive && (
        <p role="alert" className="text-caption text-destructive">
          {t('team.prepare.sessionLost')}
        </p>
      )}
      <DialogActions
        primary={{
          label: t('team.prepare.apply'),
          disabled: !confirmed || sudo.missingPassword || !alive,
          // Changes a server: one stray Enter must not start it.
          isDefault: false,
          // Read at the click: a password typed just now is committed by then.
          onClick: () => void usePrepare.getState().apply(getSudoChoice(sessionId)),
        }}
        cancel={onClose}
        extra={
          <Button onClick={() => usePrepare.getState().setStage('plan')}>
            {t('team.prepare.back')}
          </Button>
        }
      />
    </div>
  );
}

// ---- 4: the run ---------------------------------------------------------------------

const STEP_STATUS: Record<StepState, Status> = {
  pending: 'unknown',
  running: 'connecting',
  done: 'ok',
  failed: 'error',
};

function RunStep({
  leaving,
  onStay,
  onHide,
  onClose,
}: {
  leaving: boolean;
  onStay: () => void;
  onHide: () => void;
  onClose: () => void;
}) {
  const plan = usePrepare((s) => s.plan);
  const running = usePrepare((s) => s.running);
  const seen = usePrepare((s) => s.seen);
  const outcome = usePrepare((s) => s.outcome);
  const error = usePrepare((s) => s.error);
  const secs = plan?.rollbackSecs ?? 180;
  const failure = error ? prepareFailure(error, secs) : null;
  const lines = stepLines(seen, running, error);

  return (
    <div className="flex flex-col gap-3 text-body">
      <ol className="flex flex-col gap-1.5" aria-label={t('team.prepare.steps')}>
        {lines.map((l) => (
          <li
            key={l.step}
            data-step={l.step}
            data-state={l.state}
            className="flex items-center gap-2"
          >
            <StatusIndicator
              status={STEP_STATUS[l.state]}
              label={t(`team.prepare.step.${l.step}` as MessageKey)}
              className="min-w-0 flex-1"
            />
            <span className="shrink-0 text-caption text-muted-foreground">
              {l.step === 'rollback' && l.state === 'running' && !running
                ? t('team.prepare.stepState.byServer')
                : t(`team.prepare.stepState.${l.state}` as MessageKey)}
            </span>
          </li>
        ))}
      </ol>

      {running && (
        <p role="status" className="flex gap-2 text-caption text-muted-foreground">
          <Info size={16} aria-hidden className="mt-0.5 shrink-0" />
          <span>{t('team.prepare.run.note', { secs })}</span>
        </p>
      )}
      {leaving && (
        <div
          role="alert"
          data-testid="prepare-leaving"
          className="flex flex-col gap-2 rounded-lg border border-warning/60 bg-warning/10 px-3 py-2"
        >
          <p>{t('team.prepare.leave.text', { secs })}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={onHide}>{t('team.prepare.leave.hide')}</Button>
            <Button variant="primary" onClick={onStay}>
              {t('team.prepare.leave.stay')}
            </Button>
          </div>
        </div>
      )}

      {outcome && (
        <section
          role="status"
          data-testid="prepare-done"
          className="flex gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2"
        >
          <CircleCheck size={16} aria-hidden className="mt-0.5 shrink-0 text-success" />
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-label">
              {t('team.prepare.done.title', { server: outcome.serverName })}
            </p>
            <p>
              {outcome.verifiedViaGateway
                ? t('team.prepare.done.verifiedGateway', {
                    user: outcome.verifiedAs,
                    gateway: outcome.verifiedViaGateway,
                  })
                : t('team.prepare.done.verified', { user: outcome.verifiedAs })}
            </p>
            <p className="text-caption text-muted-foreground">
              {t('team.prepare.done.hostCert', {
                serial: outcome.hostCertificateSerial,
                time: formatTeamTime(outcome.hostCertificateValidBefore),
                krl: outcome.krlVersion,
              })}
            </p>
          </div>
        </section>
      )}

      {failure && (
        <section
          role="alert"
          data-testid="prepare-failed"
          className="flex gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2"
        >
          <CircleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-destructive" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="text-label">{failure.text}</p>
            <p data-testid="prepare-server-state">{failure.state}</p>
            {failure.output && (
              <>
                <p className="text-caption text-muted-foreground">
                  {t('team.prepare.fail.output')}
                </p>
                <pre
                  tabIndex={0}
                  className="max-h-32 overflow-auto rounded-md bg-background/60 p-2 font-mono text-caption whitespace-pre-wrap"
                  data-selectable
                >
                  {failure.output}
                </pre>
              </>
            )}
          </div>
        </section>
      )}

      {running ? (
        <DialogActions
          primary={{ label: t('team.prepare.run.wait'), busy: true, disabled: true }}
          cancel={{ label: t('team.prepare.leave.hide'), onClick: onClose }}
        />
      ) : outcome ? (
        // Nothing left to decide: one button (Esc and the ✕ close as well).
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            {t('team.prepare.finish')}
          </Button>
        </div>
      ) : (
        <DialogActions
          primary={{
            label: failure?.needsSudo ? t('team.prepare.toSudo') : t('team.prepare.toPlan'),
            isDefault: false,
            onClick: () => {
              const s = usePrepare.getState();
              if (failure?.needsSudo) s.setStage('confirm');
              else {
                // The server may have changed: the plan is made anew.
                s.setStage('plan');
                void s.loadPlan();
              }
            },
          }}
          cancel={{ label: t('team.prepare.close'), onClick: onClose }}
        />
      )}
    </div>
  );
}
