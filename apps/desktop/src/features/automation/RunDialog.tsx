import { useMemo, useState } from 'react';
import { ChevronRight, CircleX, KeyRound, ShieldAlert, TriangleAlert } from 'lucide-react';
import type {
  AutoPlan,
  AutoRun,
  AutoRunbook,
  AutoStepPlan,
  SudoAccess,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { TextInput } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { Checkbox } from '../../shared/ui/checkbox';
import { ListRow } from '../../shared/ui/list-row';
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
      <div className="flex flex-col gap-4 text-body">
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
                {/* Names in one column, fields in the next: every row lines up. */}
                <div className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
                  {runbook.params.map((p) => (
                    <div key={p.name} className="contents">
                      <span className="truncate" title={p.label || p.name}>
                        {p.label || p.name}
                      </span>
                      <span className="flex min-h-(--h-control) min-w-0 items-center gap-2">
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
                          <span className="shrink-0 text-caption text-muted-foreground">
                            {t('auto.listHint')}
                          </span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
            <section aria-label={t('auto.servers')} className="flex flex-col gap-1">
              {/* Header row = the columns of the list below: server | sudo | password. */}
              <div className="flex min-h-(--h-control-row) items-center gap-2">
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
                {wantsSudo && servers.length > 0 && (
                  <span
                    className={cn(
                      'ml-auto flex shrink-0 items-center gap-1 text-caption text-muted-foreground',
                      SUDO_COLS,
                    )}
                  >
                    <KeyRound className="size-(--icon-sm)" aria-hidden />
                    {t('auto5.runs.sudoCol')}
                  </span>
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
                    <li key={s.sessionId} className="flex min-h-(--h-control) items-center gap-2">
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
                        <span className="shrink-0 font-medium">{s.name}</span>
                        <span className="min-w-0 truncate font-mono text-mono text-muted-foreground">
                          {s.address}
                        </span>
                        <EnvironmentBadge env={s.environment} />
                      </label>
                      {wantsSudo && (
                        // Fixed columns: the pickers of every row stand one under another.
                        <span className={cn('flex shrink-0 items-center gap-2', SUDO_COLS)}>
                          {on && (
                            <Choice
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
                              className="w-44 shrink-0"
                            />
                          )}
                          {on && pick.mode === 'password' && (
                            <TextInput
                              type="password"
                              autoComplete="off"
                              aria-label={t('sudo.passwordField')}
                              placeholder={t('sudo.passwordField')}
                              className="w-40 shrink-0"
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

/** The sudo picker (w-44) + the password (w-40) + the gap between them. */
const SUDO_COLS = 'w-[calc(var(--spacing)*86)]';

/**
 * The plan before the start. What must be seen stays on top and always visible: the
 * production warning, «cannot run», the runbook name to type. Then per server a compact
 * header and one row per step — badges of danger, read-only, sudo and the condition —
 * with its exact command under it: open for steps that change something, one click away
 * for read-only ones. A step's warning and error are never folded away.
 */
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
      <section aria-label={t('auto.targets')} className="flex flex-wrap items-center gap-2">
        <h3 className="text-label">
          {t('auto.targetsN', { n: plan.targets.length })} ·{' '}
          {plan.parallel === 1 ? t('auto.sequential') : t('auto.parallelN', { n: plan.parallel })}
        </h3>
        <ul className="flex flex-wrap gap-1">
          {plan.targets.map((x) => (
            <li
              key={x.target.sessionId}
              className="flex h-(--h-xs) items-center gap-1 rounded-sm border border-border px-2 text-caption"
            >
              <span className="font-medium">{x.target.profileName || x.target.sessionId}</span>
              <EnvironmentBadge env={x.target.environment} />
            </li>
          ))}
        </ul>
      </section>
      {production.length > 0 && (
        <p className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-destructive">
          <ShieldAlert className="mt-0.5 size-(--icon) shrink-0" aria-hidden />
          {t('auto.productionWarning', {
            names: production.map((x) => x.target.profileName).join(', '),
          })}
        </p>
      )}
      {!plan.runnable && (
        <p role="alert" className="flex items-start gap-2 rounded-md bg-warning/15 p-2">
          <TriangleAlert className="mt-0.5 size-(--icon) shrink-0" aria-hidden />
          {t('auto.notRunnable')}
        </p>
      )}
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
      {plan.targets.map((x) => (
        <section
          key={x.target.sessionId}
          aria-label={x.target.profileName || x.target.sessionId}
          className="shrink-0 overflow-hidden rounded-lg border border-border"
        >
          <div className="flex h-(--table-row-height) min-w-0 items-center gap-2 border-b border-border bg-muted/40 px-(--pad-x)">
            <span className="shrink-0 font-medium">
              {x.target.profileName || x.target.sessionId}
            </span>
            <span className="min-w-0 truncate font-mono text-mono text-muted-foreground">
              {x.target.address}
            </span>
            <EnvironmentBadge env={x.target.environment} />
            {x.sudo !== 'none' && <Badge variant="secondary">sudo</Badge>}
            <span className="ml-auto shrink-0 text-caption text-muted-foreground tabular-nums">
              {t('auto5.runs.stepsN', { n: x.steps.length })}
            </span>
          </div>
          {x.error && (
            <p className="flex items-start gap-2 px-(--pad-x) py-1.5 text-destructive">
              <CircleX className="mt-0.5 size-(--icon) shrink-0" aria-hidden />
              {codeLabel(x.error.code) ?? x.error.message}
            </p>
          )}
          <ol className="flex flex-col">
            {x.steps.map((s) => (
              <PlanStep key={s.stepId} s={s} label={commandLabel(s.command, catalog)} />
            ))}
          </ol>
        </section>
      ))}
    </>
  );
}

/** Steps that change something show their command line from the start. */
function commandOpenByDefault(s: AutoStepPlan): boolean {
  return s.kind !== 'read' || s.danger !== 'safe' || s.error !== null;
}

function PlanStep({ s, label }: { s: AutoStepPlan; label: string }) {
  const [open, setOpen] = useState(() => commandOpenByDefault(s));
  const condition =
    s.when.type === 'always'
      ? null
      : t(`auto.when.${s.when.type}`) +
        (s.when.type === 'fact'
          ? `: ${s.when.check.fact} ${s.when.check.op} ${formatValue(s.when.check.value)}`
          : '');
  const hint = 'flex items-start gap-1.5 text-caption';
  return (
    <li className="flex flex-col">
      <ListRow
        className="hover:bg-transparent"
        trailing={
          s.preview ? (
            <IconButton
              label={open ? t('auto5.runs.hideCommand') : t('auto5.runs.showCommand')}
              aria-expanded={open}
              icon={
                <ChevronRight
                  className={cn(
                    'size-(--icon-sm) transition-transform duration-(--motion-micro)',
                    open && 'rotate-90',
                  )}
                />
              }
              onClick={() => setOpen((v) => !v)}
            />
          ) : undefined
        }
      >
        <span className="w-5 shrink-0 text-right text-caption text-muted-foreground tabular-nums">
          {s.index + 1}
        </span>
        <span className="min-w-0 shrink truncate font-medium" title={label}>
          {label}
        </span>
        {s.danger !== 'safe' && (
          <Badge variant={s.danger === 'destructive' ? 'destructive' : 'warning'}>
            {dangerLabel(s.danger)}
          </Badge>
        )}
        {s.kind === 'read' && s.resolved && <Badge variant="secondary">{t('auto.read')}</Badge>}
        {s.sudo && <Badge variant="secondary">sudo</Badge>}
        {condition && (
          <span className="min-w-0 truncate text-caption text-muted-foreground" title={condition}>
            {condition}
          </span>
        )}
      </ListRow>
      {(open || s.warning || s.error) && (
        <div className="flex flex-col gap-1 pr-(--pad-x) pb-2 pl-[calc(var(--pad-x)+var(--s-5)+var(--s-2))]">
          {open && s.preview && (
            <pre
              data-selectable
              className="max-h-32 overflow-auto rounded-lg bg-muted px-2 py-1.5 font-mono text-mono break-all whitespace-pre-wrap"
            >
              {s.resolved ? s.preview : `${fieldLabel('seconds')}: ${s.preview}`}
            </pre>
          )}
          {s.warning && (
            <p className={cn(hint, 'text-warning-foreground dark:text-warning')}>
              <TriangleAlert className="mt-px size-(--icon-sm) shrink-0 text-warning" aria-hidden />
              {t(
                s.warning === 'sudoUnavailable'
                  ? 'auto.warn.sudoUnavailable'
                  : 'auto.warn.sudoNotChosen',
              )}
            </p>
          )}
          {s.error && (
            <p className={cn(hint, 'text-destructive')}>
              <CircleX className="mt-px size-(--icon-sm) shrink-0" aria-hidden />
              <span>
                {codeLabel(s.error.code) ?? s.error.message}
                {codeLabel(s.error.code) && ` (${s.error.message})`}
              </span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** Passwordless sudo is preselected where it works; otherwise as the user. */
function defaultSudoMode(access: SudoAccess | undefined): SudoMode {
  return access === 'passwordless' ? 'nonInteractive' : 'none';
}
