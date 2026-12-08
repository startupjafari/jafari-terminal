import { useMemo, useState } from 'react';
import { KeyRound, ShieldAlert, TriangleAlert } from 'lucide-react';
import type {
  AutoPlan,
  AutoRun,
  AutoRunbook,
  AutoStepPlan,
  SudoAccess,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { TextInput } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { Checkbox } from '../../shared/ui/checkbox';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useCapabilities } from '../server/capabilities';
import { EnvironmentBadge } from '../server/environment';
import { toChoice, type SudoMode } from '../server/sudo/sudo';
import { automationApi } from './api';
import { codeLabel, commandLabel, dangerLabel, fieldLabel } from './labels';
import { connectedServers, formatValue, runArgs } from './model';
import { ValueInput } from './parts';
import { useAutomationRuns } from './runs';
import { useAutomation } from './store';

interface SudoPick {
  mode: SudoMode;
  password: string;
}

function errorText(e: unknown): string {
  const err = toIpcError(e);
  return codeLabel(err.code) ?? describeError(e);
}

/**
 * Running a runbook (ТЗ §26): pick the servers and parameters, then review
 * the plan — every step's exact command line on every server, the targets
 * and their environments — and start it. Production is always confirmed
 * here; a destructive step there needs the runbook's name typed out (the
 * core checks both again).
 */
export function RunDialog({
  runbook,
  preselect,
  initialArgs,
  onClose,
  onStarted,
}: {
  runbook: AutoRunbook;
  /** Session ids picked when the dialog opens. */
  preselect?: readonly string[];
  /** Parameter values as text («run again»). */
  initialArgs?: Record<string, string>;
  onClose: () => void;
  onStarted: (run: AutoRun) => void;
}) {
  const sessions = useSessions((s) => s.sessions);
  const profiles = useProfiles((s) => s.profiles);
  const caps = useCapabilities((s) => s.bySession);
  const servers = useMemo(() => connectedServers(sessions, profiles), [sessions, profiles]);
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set((preselect ?? []).filter((id) => servers.some((s) => s.sessionId === id))),
  );
  const [typed, setTyped] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const p of runbook.params) init[p.name] = initialArgs?.[p.name] ?? formatValue(p.default);
    return init;
  });
  const [sudo, setSudo] = useState<Record<string, SudoPick>>({});
  const [plan, setPlan] = useState<AutoPlan | null>(null);
  const [typedName, setTypedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wantsSudo = runbook.steps.some((s) => s.sudo);
  const sudoFor = (sessionId: string): SudoPick => {
    const c = caps[sessionId];
    const access = c && 'caps' in c ? c.caps?.sudo : undefined;
    return sudo[sessionId] ?? { mode: defaultSudoMode(access), password: '' };
  };
  const choice = (sessionId: string): SudoChoice => {
    if (!wantsSudo) return { mode: 'none' };
    const c = caps[sessionId];
    return toChoice(c && 'caps' in c ? c.caps?.sudo : undefined, sudoFor(sessionId));
  };

  const close = () => {
    if (plan) void automationApi.discard(plan.id).catch(() => {});
    onClose();
  };

  const prepare = async () => {
    const { args, missing, invalid } = runArgs(runbook.params, typed);
    if (missing.length || invalid.length) {
      setError(t('auto.paramsInvalid', { names: [...missing, ...invalid].join(', ') }));
      return;
    }
    const missingPassword = [...picked].some(
      (id) => wantsSudo && sudoFor(id).mode === 'password' && !sudoFor(id).password,
    );
    if (missingPassword) {
      setError(t('auto.sudoPasswordMissing'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const targets = [...picked].map((sessionId) => ({ sessionId, sudo: choice(sessionId) }));
      setPlan(await automationApi.plan(runbook.id, args, targets));
      setTypedName('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const run = await automationApi.start(plan.id, true, plan.mustType ? typedName : null);
      useAutomationRuns.getState().apply(run);
      onStarted(run);
    } catch (e) {
      const code = toIpcError(e).code;
      setError(errorText(e));
      // A spent or expired plan cannot be retried: back to the setup.
      if (code === 'automation.plan_expired') setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  const back = () => {
    if (plan) void automationApi.discard(plan.id).catch(() => {});
    setPlan(null);
    setError(null);
  };

  const production = plan?.targets.some((x) => x.target.environment === 'production') ?? false;
  const destructive =
    plan?.targets.some((x) => x.steps.some((s) => s.danger === 'destructive')) ?? false;
  const nameOk = !plan?.mustType || typedName.trim() === plan.mustType;

  return (
    <Dialog
      open
      width={860}
      title={t('auto.runTitle', { name: runbook.name })}
      description={plan ? t('auto.reviewHint') : t('auto.setupHint')}
      onClose={close}
      footer={
        plan ? (
          <DialogActions
            primary={{
              label: t('auto.start'),
              destructive: production || destructive,
              disabled: !plan.runnable || !nameOk,
              busy,
              onClick: () => void start(),
            }}
            extra={
              <Button variant="secondary" onClick={back} disabled={busy}>
                {t('auto.back')}
              </Button>
            }
            cancel={{ label: t('auto.cancel'), onClick: close }}
          />
        ) : (
          <DialogActions
            primary={{
              label: t('auto.prepare'),
              disabled: picked.size === 0,
              busy,
              onClick: () => void prepare(),
            }}
            cancel={{ label: t('auto.cancel'), onClick: close }}
          />
        )
      }
    >
      <div className="flex max-h-[60vh] flex-col gap-4 overflow-auto text-body">
        {error && (
          <p role="alert" className="rounded-md bg-destructive/10 p-2 text-destructive">
            {error}
          </p>
        )}
        {plan ? (
          <Review plan={plan} typedName={typedName} setTypedName={setTypedName} />
        ) : (
          <>
            {runbook.params.length > 0 && (
              <section aria-label={t('auto.params')} className="flex flex-col gap-2">
                <h3 className="text-label">{t('auto.params')}</h3>
                {runbook.params.map((p) => (
                  <div key={p.name} className="flex items-center gap-2">
                    <span className="w-48 truncate">{p.label || p.name}</span>
                    <ValueInput
                      kind={p.kind === 'list' ? 'text' : p.kind}
                      label={p.label || p.name}
                      value={
                        p.kind === 'number'
                          ? typed[p.name] === undefined || typed[p.name] === ''
                            ? null
                            : Number(typed[p.name])
                          : p.kind === 'bool'
                            ? typed[p.name] === 'true'
                            : (typed[p.name] ?? '')
                      }
                      onChange={(v) => setTyped((x) => ({ ...x, [p.name]: formatValue(v) }))}
                    />
                    {p.kind === 'list' && (
                      <span className="text-caption text-muted-foreground">
                        {t('auto.listHint')}
                      </span>
                    )}
                  </div>
                ))}
              </section>
            )}
            <section aria-label={t('auto.servers')} className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-label">{t('auto.servers')}</h3>
                {servers.length > 1 && (
                  <button
                    type="button"
                    className="text-caption text-primary hover:underline"
                    onClick={() =>
                      setPicked(
                        picked.size === servers.length
                          ? new Set()
                          : new Set(servers.map((s) => s.sessionId)),
                      )
                    }
                  >
                    {picked.size === servers.length ? t('auto.pickNone') : t('auto.pickAll')}
                  </button>
                )}
              </div>
              {servers.length === 0 && (
                <p className="text-caption text-muted-foreground">{t('auto.noServers')}</p>
              )}
              <ul className="flex flex-col gap-1">
                {servers.map((s) => {
                  const on = picked.has(s.sessionId);
                  const pick = sudoFor(s.sessionId);
                  return (
                    <li key={s.sessionId} className="flex flex-wrap items-center gap-2">
                      <label className="flex min-w-0 flex-1 items-center gap-2">
                        <Checkbox
                          checked={on}
                          onCheckedChange={(v) =>
                            setPicked((prev) => {
                              const next = new Set(prev);
                              if (v === true) next.add(s.sessionId);
                              else next.delete(s.sessionId);
                              return next;
                            })
                          }
                          aria-label={s.name}
                        />
                        <span className="truncate font-medium">{s.name}</span>
                        <span className="truncate text-muted-foreground">{s.address}</span>
                        <EnvironmentBadge env={s.environment} />
                      </label>
                      {on && wantsSudo && (
                        <span className="flex items-center gap-2">
                          <KeyRound className="size-(--icon) text-muted-foreground" aria-hidden />
                          <Choice
                            size="sm"
                            label={t('auto.sudoFor', { name: s.name })}
                            value={pick.mode}
                            onChange={(mode) =>
                              setSudo((x) => ({ ...x, [s.sessionId]: { ...pick, mode } }))
                            }
                            options={[
                              { value: 'none', label: t('sudo.none') },
                              { value: 'nonInteractive', label: t('sudo.nonInteractive') },
                              { value: 'password', label: t('sudo.ctl.password') },
                            ]}
                            className="w-44"
                          />
                          {pick.mode === 'password' && (
                            <TextInput
                              type="password"
                              autoComplete="off"
                              aria-label={t('sudo.passwordField')}
                              placeholder={t('sudo.passwordField')}
                              className="w-40"
                              value={pick.password}
                              onChange={(e) =>
                                setSudo((x) => ({
                                  ...x,
                                  [s.sessionId]: { ...pick, password: e.target.value },
                                }))
                              }
                            />
                          )}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {wantsSudo && (
                <p className="text-caption text-muted-foreground">{t('auto.sudoNote')}</p>
              )}
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}

function Review({
  plan,
  typedName,
  setTypedName,
}: {
  plan: AutoPlan;
  typedName: string;
  setTypedName: (v: string) => void;
}) {
  const catalog = useAutomation((s) => s.catalog);
  const production = plan.targets.filter((x) => x.target.environment === 'production');
  return (
    <>
      <section aria-label={t('auto.targets')} className="flex flex-col gap-1">
        <h3 className="text-label">
          {t('auto.targetsN', { n: plan.targets.length })} ·{' '}
          {plan.parallel === 1 ? t('auto.sequential') : t('auto.parallelN', { n: plan.parallel })}
        </h3>
        <ul className="flex flex-wrap gap-2">
          {plan.targets.map((x) => (
            <li
              key={x.target.sessionId}
              className="flex items-center gap-1 rounded-sm border border-border px-2"
            >
              <span className="font-medium">{x.target.profileName || x.target.sessionId}</span>
              <EnvironmentBadge env={x.target.environment} />
            </li>
          ))}
        </ul>
      </section>
      {production.length > 0 && (
        <p className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-destructive">
          <ShieldAlert className="size-(--icon) mt-0.5 shrink-0" aria-hidden />
          {t('auto.productionWarning', {
            names: production.map((x) => x.target.profileName).join(', '),
          })}
        </p>
      )}
      {!plan.runnable && (
        <p role="alert" className="flex items-start gap-2 rounded-md bg-warning/15 p-2">
          <TriangleAlert className="size-(--icon) mt-0.5 shrink-0" aria-hidden />
          {t('auto.notRunnable')}
        </p>
      )}
      {plan.targets.map((x) => (
        <details key={x.target.sessionId} open className="rounded-md border border-border">
          <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
            <span className="font-medium">{x.target.profileName || x.target.sessionId}</span>
            <span className="text-muted-foreground">{x.target.address}</span>
            <EnvironmentBadge env={x.target.environment} />
            {x.sudo !== 'none' && <Badge variant="secondary">sudo</Badge>}
          </summary>
          {x.error && (
            <p className="px-3 pb-2 text-destructive">
              {codeLabel(x.error.code) ?? x.error.message}
            </p>
          )}
          <ol className="flex flex-col gap-2 px-3 pb-3">
            {x.steps.map((s) => (
              <PlanStep key={s.stepId} s={s} label={commandLabel(s.command, catalog)} />
            ))}
          </ol>
        </details>
      ))}
      {plan.mustType && (
        <label className="flex flex-col gap-1">
          <span className="text-caption text-muted-foreground">
            {t('auto.typeName', { name: plan.mustType })}
          </span>
          <TextInput
            data-autofocus
            value={typedName}
            onChange={(e) => setTypedName(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('auto.typeName', { name: plan.mustType })}
          />
        </label>
      )}
    </>
  );
}

function PlanStep({ s, label }: { s: AutoStepPlan; label: string }) {
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-5 text-caption text-muted-foreground">{s.index + 1}</span>
        <span className="font-medium">{label}</span>
        {s.danger !== 'safe' && (
          <Badge variant={s.danger === 'destructive' ? 'destructive' : 'warning'}>
            {dangerLabel(s.danger)}
          </Badge>
        )}
        {s.kind === 'read' && s.resolved && <Badge variant="secondary">{t('auto.read')}</Badge>}
        {s.sudo && <Badge variant="secondary">sudo</Badge>}
        {s.when.type !== 'always' && (
          <span className="text-caption text-muted-foreground">
            {t(`auto.when.${s.when.type}`)}
            {s.when.type === 'fact' &&
              `: ${s.when.check.fact} ${s.when.check.op} ${formatValue(s.when.check.value)}`}
          </span>
        )}
      </div>
      {s.preview && (
        <pre className="ml-7 max-h-24 overflow-auto rounded-lg bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap">
          {s.resolved ? s.preview : `${fieldLabel('seconds')}: ${s.preview}`}
        </pre>
      )}
      {s.warning && (
        <p className="ml-7 text-caption text-warning-foreground dark:text-warning">
          {t(
            s.warning === 'sudoUnavailable'
              ? 'auto.warn.sudoUnavailable'
              : 'auto.warn.sudoNotChosen',
          )}
        </p>
      )}
      {s.error && (
        <p className="ml-7 text-caption text-destructive">
          {codeLabel(s.error.code) ?? s.error.message}
          {codeLabel(s.error.code) && ` (${s.error.message})`}
        </p>
      )}
    </li>
  );
}

/** Passwordless sudo is preselected where it works; otherwise as the user. */
function defaultSudoMode(access: SudoAccess | undefined): SudoMode {
  return access === 'passwordless' ? 'nonInteractive' : 'none';
}
