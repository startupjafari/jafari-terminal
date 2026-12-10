import { create } from 'zustand';
import type {
  SessionInfo,
  SudoChoice,
  TeamPrepareIssue,
  TeamPrepareOutcome,
  TeamPreparePlan,
  TeamPrepareStep,
  TeamStatus,
} from '@jafari-terminal/shared-types';

import { describeError, toIpcError, type IpcError } from '../../ipc/errors';
import { onCoreEvent } from '../../ipc/events';
import { teamApi } from '../../ipc/team';
import { t, type MessageKey } from '../../shared/i18n';
import { useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { describeTeamError } from './errors';

/**
 * «Подготовить сервер» (docs/teams/CLIENT_IPC.md, Ф3): a server without the
 * agent, which the person already reaches with their own SSH login, starts
 * accepting the team's certificates. Plan → confirmation → apply with a
 * rollback, all done by the core; this is the wizard's state and its words.
 *
 * The run lives here, not in the dialog: the core cannot be told to stop, so a
 * closed dialog must still learn how it ended (a toast then says it).
 */

/** Owner and administrator only — the Team Server refuses anyone else. */
export function canPrepareServers(status: TeamStatus | null = useTeam.getState().status): boolean {
  if (status?.mode !== 'team' || status.state !== 'signedIn') return false;
  const role = status.member?.role;
  return role === 'owner' || role === 'admin';
}

/** Sessions a preparation can run over: connected SSH sessions of personal profiles. */
export function personalSessions(sessions: Readonly<Record<string, SessionInfo>>): SessionInfo[] {
  return Object.values(sessions).filter(
    (s) => s.kind.type === 'ssh' && !s.kind.teamServerId && s.state === 'connected',
  );
}

export type PrepareStage = 'pick' | 'plan' | 'confirm' | 'run';

interface PrepareStore {
  open: boolean;
  stage: PrepareStage;
  /** The team server to prepare. */
  serverId: string | null;
  /** The personal session the commands run over. */
  sessionId: string | null;
  plan: TeamPreparePlan | null;
  planning: boolean;
  planError: IpcError | null;
  /** `team_prepare_apply` is in flight: it cannot be cancelled. */
  running: boolean;
  /** The steps the core reported, in order (`teamPrepareProgress`). */
  seen: TeamPrepareStep[];
  outcome: TeamPrepareOutcome | null;
  error: IpcError | null;

  pick: (patch: { serverId?: string | null; sessionId?: string | null }) => void;
  loadPlan: () => Promise<void>;
  setStage: (stage: PrepareStage) => void;
  /** Applies the plan. The password inside `sudo` is passed on, never kept here. */
  apply: (sudo: SudoChoice) => Promise<void>;
}

const FRESH = {
  stage: 'pick' as PrepareStage,
  serverId: null,
  sessionId: null,
  plan: null,
  planning: false,
  planError: null,
  running: false,
  seen: [] as TeamPrepareStep[],
  outcome: null,
  error: null,
};

/** A newer plan request wins over an older one still on its way. */
let planSeq = 0;

export const usePrepare = create<PrepareStore>((set, get) => ({
  open: false,
  ...FRESH,

  pick: (patch) => set({ ...patch, plan: null, planError: null }),

  loadPlan: async () => {
    const { sessionId, serverId } = get();
    if (!sessionId || !serverId) return;
    const n = (planSeq += 1);
    set({ planning: true, planError: null });
    try {
      const plan = await teamApi.preparePlan(sessionId, serverId);
      if (n !== planSeq) return;
      set({ plan, planning: false, stage: 'plan' });
    } catch (e) {
      if (n !== planSeq) return;
      set({ plan: null, planning: false, planError: toIpcError(e) });
    }
  },

  setStage: (stage) => set({ stage }),

  apply: async (sudo) => {
    const { sessionId, serverId, running, plan } = get();
    if (!sessionId || !serverId || running) return;
    set({ stage: 'run', running: true, seen: [], outcome: null, error: null });
    const stop = onCoreEvent((event) => {
      if (event.type !== 'teamPrepareProgress') return;
      const p = event.progress;
      if (p.sessionId !== sessionId || p.serverId !== serverId) return;
      set((s) => (s.seen.includes(p.step) ? s : { seen: [...s.seen, p.step] }));
    });
    const name = plan?.serverName ?? '';
    try {
      // The person ticked the confirmation on the step before: `confirmed` says so.
      const outcome = await teamApi.prepareApply(sessionId, serverId, sudo, true);
      set({ running: false, outcome });
      // The dialog was closed meanwhile: the result must still reach the person.
      if (!get().open) toast.success(t('team.prepare.toast.done', { server: outcome.serverName }));
    } catch (e) {
      const error = toIpcError(e);
      set({ running: false, error });
      if (!get().open)
        toast.error(
          `${t('team.prepare.toast.failed', { server: name })} ${prepareFailure(error, plan?.rollbackSecs).state}`,
        );
    } finally {
      stop.then((f) => f()).catch(() => {});
    }
  },
}));

/**
 * Opens the wizard, with the server or the session already picked. While a run
 * is in flight (or its result has not been read) the wizard comes back as it is.
 */
export function openPrepare(preset: { serverId?: string; sessionId?: string } = {}) {
  const s = usePrepare.getState();
  if (s.running || ((s.outcome || s.error) && s.stage === 'run')) {
    usePrepare.setState({ open: true });
    return;
  }
  planSeq += 1;
  usePrepare.setState({
    open: true,
    ...FRESH,
    serverId: preset.serverId ?? null,
    sessionId: preset.sessionId ?? null,
  });
}

/** Hides the wizard. A run in flight goes on in the core; its result comes as a toast. */
export function closePrepare() {
  const s = usePrepare.getState();
  if (s.running) usePrepare.setState({ open: false });
  else {
    planSeq += 1;
    usePrepare.setState({ open: false, ...FRESH });
  }
}

// ---- progress -------------------------------------------------------------------

/** The steps of a run that goes well, in order. */
export const PREPARE_STEPS = ['check', 'certificate', 'apply', 'verify', 'confirm'] as const;
export type PrepareMainStep = (typeof PREPARE_STEPS)[number];
export type StepState = 'pending' | 'running' | 'done' | 'failed';

export interface StepLine {
  step: PrepareMainStep | 'rollback';
  state: StepState;
}

const isMain = (s: unknown): s is PrepareMainStep =>
  (PREPARE_STEPS as readonly unknown[]).includes(s);

/**
 * The step list of a run: what is done, what is going on, where it failed.
 * «Rollback» is a line only when the core went there. `error` is the failure of
 * the whole call (its `details.step` names the step when the events did not).
 */
export function stepLines(
  seen: readonly TeamPrepareStep[],
  running: boolean,
  error: Pick<IpcError, 'details'> | null,
): StepLine[] {
  const finished = seen.includes('done') && !error;
  const rolledBack = seen.includes('rollback');
  const failed = error !== null || seen.includes('failed') || rolledBack;
  let current = -1;
  for (const s of seen) if (isMain(s)) current = Math.max(current, PREPARE_STEPS.indexOf(s));
  const named = error?.details?.step;
  if (isMain(named)) current = Math.max(current, PREPARE_STEPS.indexOf(named));

  const lines: StepLine[] = PREPARE_STEPS.map((step, i) => {
    let state: StepState = 'pending';
    if (finished || i < current) state = 'done';
    else if (i === current) state = failed ? 'failed' : running ? 'running' : 'done';
    return { step, state };
  });
  if (rolledBack || error?.details?.rollback !== undefined) {
    // `pending`: the link is gone — the server's own watchdog is still to do it.
    const waiting = running || error?.details?.rollback === 'pending';
    lines.push({ step: 'rollback', state: waiting ? 'running' : 'done' });
  }
  return lines;
}

// ---- what a failure means -------------------------------------------------------

/** Refusals that come before anything is written to the server. */
const NOTHING_CHANGED = new Set([
  'team.prepare_not_confirmed',
  'team.prepare_needs_personal_session',
  'team.prepare_agent_present',
  'team.prepare_unsupported',
  'team.prepare_probe_failed',
  'team.prepare_blocked',
  'team.prepare_bad_material',
  'team.prepare_needs_root',
  'team.prepare_busy',
  'team.prepare_no_snapshot',
  'team.prepare_failed',
  'remote.sudo_denied',
]);

export interface PrepareFailure {
  /** What went wrong, in words. */
  text: string;
  /** What state the server is in now. */
  state: string;
  /** The server's own words (`sshd`'s output, the login's refusal), when it gave any. */
  output: string | null;
  /** Going back to the sudo step can fix it. */
  needsSudo: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** A failed `team_prepare_apply`, said in plain words. */
export function prepareFailure(error: IpcError, rollbackSecs = 180): PrepareFailure {
  const d = error.details ?? {};
  const needsSudo = error.code === 'team.prepare_needs_root' || error.code === 'remote.sudo_denied';
  if (error.code === 'team.prepare_rolled_back') {
    const step = d.step === 'verify' || d.step === 'confirm' ? d.step : 'apply';
    const reasonCode = str(d.reasonCode);
    const reason =
      (reasonCode && describeTeamError({ code: reasonCode }, true)) || str(d.reason) || null;
    return {
      text: t(`team.prepare.fail.${step}` as MessageKey),
      state:
        d.rollback === 'pending'
          ? t('team.prepare.state.rollbackPending', { secs: rollbackSecs })
          : t('team.prepare.state.rolledBack'),
      output: str(d.output) ?? reason,
      needsSudo,
    };
  }
  const blockers = Array.isArray(d.blockers) ? (d.blockers as TeamPrepareIssue[]) : [];
  return {
    text: describeError(error),
    state: NOTHING_CHANGED.has(error.code)
      ? t('team.prepare.state.unchanged')
      : t('team.prepare.state.unknown', { secs: rollbackSecs }),
    output:
      str(d.output) ??
      (blockers.length ? blockers.map((b) => issueText(b)).join('\n') : null),
    needsSudo,
  };
}

/** A blocker or a warning of the plan: our words for the known codes, else the core's. */
export function issueText(issue: TeamPrepareIssue): string {
  const key = `team.prepare.issue.${issue.code}`;
  const known = (t as (k: string) => string | undefined)(key);
  return typeof known === 'string' ? known : issue.message;
}
