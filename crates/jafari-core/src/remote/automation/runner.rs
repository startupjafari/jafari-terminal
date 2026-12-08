//! Planning and running a bound runbook. The logic here is generic over a
//! [`Backend`] (the engine in the app, a fake in tests): conditions, «stop
//! on failure», expectations, cancellation and the bounded parallelism over
//! servers are tested without a server.

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use jafari_security::SecretString;
use jafari_storage::Environment;
use tokio::sync::{Semaphore, watch};

use super::catalog::{self, Exec, PlanCtx, Planned};
use super::{
    BoundStep, Fact, RunInfo, RunStatus, RunTarget, RunbookStep, StepPlan, StepReason, StepRun,
    StepStatus, StepWhen, TargetRun, Value,
};
use crate::remote::capabilities::SudoAccess;
use crate::remote::registry::{CommandDef, CommandKind, Danger};
use crate::remote::shell::Script;
use crate::remote::{CommandOutput, RemoteEngine, Sudo};
use crate::{CoreResult, ErrorPayload};

/// How one server's steps get root for this run (ТЗ §26: the existing sudo
/// modes; the password lives in memory for the run only).
#[derive(Clone, Debug, Default)]
pub enum TargetSudo {
    #[default]
    None,
    NonInteractive,
    Password(SecretString),
}

impl TargetSudo {
    pub fn mode(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::NonInteractive => "nonInteractive",
            Self::Password(_) => "password",
        }
    }

    pub fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }

    fn sudo(&self) -> Sudo {
        match self {
            Self::None => Sudo::No,
            Self::NonInteractive => Sudo::NonInteractive,
            Self::Password(p) => Sudo::Password(p.clone()),
        }
    }
}

impl From<crate::remote::sudo_choice::SudoChoice> for TargetSudo {
    fn from(c: crate::remote::sudo_choice::SudoChoice) -> Self {
        use crate::remote::sudo_choice::SudoChoice;
        match c {
            SudoChoice::None => Self::None,
            SudoChoice::NonInteractive => Self::NonInteractive,
            SudoChoice::Password { password } if password.is_empty() => Self::None,
            SudoChoice::Password { password } => Self::Password(SecretString::new(password)),
        }
    }
}

/// One planned step, kept until it runs: exactly what the confirmation showed.
#[derive(Clone, Debug)]
pub struct ExecStep {
    pub step: RunbookStep,
    pub planned: Planned,
}

#[derive(Clone, Debug)]
pub struct ExecTarget {
    pub target: RunTarget,
    pub sudo: TargetSudo,
    pub steps: Vec<ExecStep>,
}

// ---- planning -------------------------------------------------------------------

fn payload(e: &crate::CoreError) -> ErrorPayload {
    e.payload()
}

/// Builds every step for one server. Returns what the confirmation shows and,
/// when nothing failed, what will run.
pub fn plan_target(
    bound: &[BoundStep],
    ctx: &PlanCtx<'_>,
    sudo: &TargetSudo,
    environment: Environment,
) -> (Vec<StepPlan>, Option<Vec<ExecStep>>) {
    let mut shown = Vec::with_capacity(bound.len());
    let mut exec = Vec::with_capacity(bound.len());
    let mut ok = true;
    for (i, b) in bound.iter().enumerate() {
        let index = u32::try_from(i).unwrap_or(u32::MAX);
        let built = catalog::build(b, ctx);
        let uses_sudo = b.step.sudo && !sudo.is_none();
        let warning = if b.step.sudo && sudo.is_none() && ctx.caps.sudo != SudoAccess::Root {
            Some(
                if ctx.caps.sudo == SudoAccess::Unavailable {
                    "sudoUnavailable"
                } else {
                    "sudoNotChosen"
                }
                .to_owned(),
            )
        } else {
            None
        };
        match built {
            Ok(p) => {
                let (resolved, kind, danger, preview, needs) = match &p.exec {
                    Exec::Remote { def, script } => (
                        Some(def.id.to_owned()),
                        def.kind,
                        def.danger,
                        script.body(),
                        RemoteEngine::needs_confirmation(def, environment),
                    ),
                    Exec::Wait(d) => (
                        None,
                        CommandKind::Read,
                        Danger::Safe,
                        format!("{} s", d.as_secs()),
                        false,
                    ),
                };
                shown.push(StepPlan {
                    index,
                    step_id: b.step.id.clone(),
                    command: b.spec.command.to_owned(),
                    resolved,
                    label: p.def().map_or_else(String::new, |d| d.label.to_owned()),
                    kind,
                    danger,
                    preview,
                    sudo: uses_sudo && p.def().is_some(),
                    needs_confirmation: needs,
                    when: b.step.when.clone(),
                    warning,
                    error: None,
                });
                exec.push(ExecStep {
                    step: b.step.clone(),
                    planned: p,
                });
            }
            Err(e) => {
                ok = false;
                shown.push(StepPlan {
                    index,
                    step_id: b.step.id.clone(),
                    command: b.spec.command.to_owned(),
                    resolved: None,
                    label: String::new(),
                    kind: b.spec.kind,
                    danger: b.spec.danger,
                    preview: String::new(),
                    sudo: uses_sudo,
                    needs_confirmation: false,
                    when: b.step.when.clone(),
                    warning,
                    error: Some(payload(&e)),
                });
            }
        }
    }
    (shown, ok.then_some(exec))
}

/// Whether the whole plan must be confirmed, and the text to type: every
/// production server is confirmed (ТЗ §26 «дополнительные предупреждения
/// для Production»), and a destructive step there needs the runbook's name.
pub fn confirmation(targets: &[(Environment, &[StepPlan])], name: &str) -> (bool, Option<String>) {
    let production = targets
        .iter()
        .any(|(env, _)| *env == Environment::Production);
    let any_step = targets
        .iter()
        .any(|(_, steps)| steps.iter().any(|s| s.needs_confirmation));
    let must_type = targets.iter().any(|(env, steps)| {
        *env == Environment::Production && steps.iter().any(|s| s.danger == Danger::Destructive)
    });
    (production || any_step, must_type.then(|| name.to_owned()))
}

// ---- running --------------------------------------------------------------------

/// Resolves once the run is cancelled (never holds the watch guard).
async fn cancelled(rx: &mut watch::Receiver<bool>) {
    if rx.wait_for(|c| *c).await.is_err() {
        // The run was dropped: nothing can cancel any more.
        std::future::pending::<()>().await;
    }
}

/// What runs a step on a server: the engine in the app, a fake in tests.
pub trait Backend: Send + Sync + 'static {
    /// Runs a planned command (the user has confirmed the plan).
    fn exec(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        sudo: Sudo,
    ) -> impl Future<Output = CoreResult<CommandOutput>> + Send;

    /// Stops the command started at or after `since_ms` on `session_id`.
    fn cancel_running(&self, session_id: &str, command: &str, since_ms: i64);

    /// A server finished (for the audit log).
    fn target_done(
        &self,
        run: &RunInfo,
        target: &TargetRun,
        duration_ms: u32,
    ) -> impl Future<Output = ()> + Send;

    fn now_ms(&self) -> i64 {
        crate::remote::ops::now_ms()
    }
}

/// The live run: its state and who hears about changes.
pub struct Shared {
    pub info: Mutex<RunInfo>,
    pub notify: Box<dyn Fn(&RunInfo) + Send + Sync>,
}

impl std::fmt::Debug for Shared {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Shared").finish_non_exhaustive()
    }
}

impl Shared {
    fn update(&self, f: impl FnOnce(&mut RunInfo)) {
        let snapshot = {
            let mut g = self.info.lock().unwrap_or_else(|p| p.into_inner());
            f(&mut g);
            g.clone()
        };
        (self.notify)(&snapshot);
    }

    pub fn snapshot(&self) -> RunInfo {
        self.info.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

/// The initial run record: every step pending.
pub fn initial_info(
    id: String,
    runbook_id: String,
    runbook_name: String,
    params: std::collections::BTreeMap<String, Value>,
    parallel: u32,
    started_at: i64,
    targets: &[ExecTarget],
) -> RunInfo {
    RunInfo {
        id,
        runbook_id,
        runbook_name,
        params,
        parallel,
        started_at,
        finished_at: None,
        status: RunStatus::Running,
        targets: targets
            .iter()
            .map(|t| TargetRun {
                target: t.target.clone(),
                status: RunStatus::Running,
                sudo: t.sudo.mode().to_owned(),
                steps: t
                    .steps
                    .iter()
                    .enumerate()
                    .map(|(i, s)| StepRun {
                        index: u32::try_from(i).unwrap_or(u32::MAX),
                        step_id: s.step.id.clone(),
                        command: s.step.command.clone(),
                        resolved: s.planned.def().map(|d| d.id.to_owned()),
                        status: StepStatus::Pending,
                        reason: None,
                        exit_code: None,
                        message: String::new(),
                        needs_root: false,
                        facts: Vec::new(),
                        duration_ms: 0,
                    })
                    .collect(),
            })
            .collect(),
    }
}

/// Runs every target, at most `parallel` at once; returns when all ended.
pub async fn run<B: Backend>(
    backend: Arc<B>,
    targets: Vec<ExecTarget>,
    parallel: usize,
    cancel: watch::Receiver<bool>,
    shared: Arc<Shared>,
) {
    let slots = Arc::new(Semaphore::new(parallel.max(1)));
    let mut set = tokio::task::JoinSet::new();
    for (ti, t) in targets.into_iter().enumerate() {
        let backend = backend.clone();
        let slots = slots.clone();
        let mut cancel = cancel.clone();
        let shared = shared.clone();
        set.spawn(async move {
            let permit = tokio::select! {
                p = slots.acquire_owned() => p.ok(),
                () = cancelled(&mut cancel) => None,
            };
            if permit.is_none() {
                // Cancelled while waiting for its turn: nothing ran here.
                shared.update(|i| {
                    let tr = &mut i.targets[ti];
                    tr.status = RunStatus::Cancelled;
                    for s in &mut tr.steps {
                        s.status = StepStatus::Cancelled;
                    }
                });
            } else {
                run_target(&*backend, ti, t, cancel, &shared).await;
            }
            let (info, target) = {
                let i = shared.snapshot();
                let t = i.targets[ti].clone();
                (i, t)
            };
            let took =
                u32::try_from((backend.now_ms() - info.started_at).max(0)).unwrap_or(u32::MAX);
            backend.target_done(&info, &target, took).await;
        });
    }
    while set.join_next().await.is_some() {}
    let now = backend.now_ms();
    shared.update(|i| {
        i.finished_at = Some(now);
        i.status = overall(&i.targets);
    });
}

fn overall(targets: &[TargetRun]) -> RunStatus {
    if targets.iter().any(|t| t.status == RunStatus::Cancelled) {
        RunStatus::Cancelled
    } else if targets.iter().any(|t| t.status == RunStatus::Failed) {
        RunStatus::Failed
    } else {
        RunStatus::Succeeded
    }
}

/// The previous step as the next one's `when` sees it.
struct Prev {
    status: StepStatus,
    facts: Vec<Fact>,
}

fn condition_holds(when: &StepWhen, prev: Option<&Prev>) -> bool {
    let ran = |p: &Prev| matches!(p.status, StepStatus::Ok | StepStatus::Failed);
    match when {
        StepWhen::Always => true,
        StepWhen::PrevOk => prev.is_some_and(|p| p.status == StepStatus::Ok),
        StepWhen::PrevFailed => prev.is_some_and(|p| p.status == StepStatus::Failed),
        StepWhen::Fact { check } => prev.is_some_and(|p| ran(p) && check.holds(&p.facts)),
    }
}

async fn run_target<B: Backend>(
    backend: &B,
    ti: usize,
    t: ExecTarget,
    cancel: watch::Receiver<bool>,
    shared: &Shared,
) {
    let session = t.target.session_id.clone();
    let mut prev: Option<Prev> = None;
    let mut stopped = false;
    let mut stop_after_this = false;
    let mut failed = false;
    let mut cancelled = false;
    for (si, es) in t.steps.iter().enumerate() {
        if cancelled || *cancel.borrow() {
            cancelled = true;
            shared.update(|i| i.targets[ti].steps[si].status = StepStatus::Cancelled);
            continue;
        }
        if stopped {
            shared.update(|i| {
                let s = &mut i.targets[ti].steps[si];
                s.status = StepStatus::Skipped;
                s.reason = Some(StepReason::Stopped);
            });
            prev = Some(Prev {
                status: StepStatus::Skipped,
                facts: Vec::new(),
            });
            continue;
        }
        let fallback_only = std::mem::take(&mut stop_after_this);
        if !condition_holds(&es.step.when, prev.as_ref()) {
            shared.update(|i| {
                let s = &mut i.targets[ti].steps[si];
                s.status = StepStatus::Skipped;
                s.reason = Some(StepReason::Condition);
            });
            prev = Some(Prev {
                status: StepStatus::Skipped,
                facts: Vec::new(),
            });
            if fallback_only {
                stopped = true;
            }
            continue;
        }
        shared.update(|i| i.targets[ti].steps[si].status = StepStatus::Running);
        let started = Instant::now();
        let result = execute(backend, &session, es, &t.sudo, cancel.clone()).await;
        let duration_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        let run = finish_step(es, result, duration_ms);
        let status = run.status;
        let facts = run.facts.clone();
        shared.update(|i| {
            let s = &mut i.targets[ti].steps[si];
            *s = StepRun {
                index: s.index,
                step_id: s.step_id.clone(),
                command: s.command.clone(),
                resolved: s.resolved.clone(),
                ..run
            };
        });
        match status {
            StepStatus::Cancelled => {
                cancelled = true;
                continue;
            }
            StepStatus::Failed if !es.step.continue_on_failure => {
                failed = true;
                let next_is_fallback = t
                    .steps
                    .get(si + 1)
                    .is_some_and(|nx| nx.step.when == StepWhen::PrevFailed);
                if next_is_fallback {
                    stop_after_this = true;
                } else {
                    stopped = true;
                }
            }
            _ => {}
        }
        if fallback_only {
            stopped = true;
        }
        prev = Some(Prev { status, facts });
    }
    shared.update(|i| {
        i.targets[ti].status = if cancelled {
            RunStatus::Cancelled
        } else if failed {
            RunStatus::Failed
        } else {
            RunStatus::Succeeded
        };
    });
}

enum Outcome {
    Output(CommandOutput),
    Waited,
    Cancelled,
    Error(crate::CoreError),
}

async fn execute<B: Backend>(
    backend: &B,
    session: &str,
    es: &ExecStep,
    sudo: &TargetSudo,
    mut cancel: watch::Receiver<bool>,
) -> Outcome {
    match &es.planned.exec {
        Exec::Wait(d) => tokio::select! {
            () = tokio::time::sleep(*d) => Outcome::Waited,
            () = cancelled(&mut cancel) => Outcome::Cancelled,
        },
        Exec::Remote { def, script } => {
            let since = backend.now_ms();
            let sudo = if es.step.sudo { sudo.sudo() } else { Sudo::No };
            let fut = backend.exec(session, def, script.clone(), sudo);
            tokio::pin!(fut);
            let r = tokio::select! {
                r = &mut fut => r,
                () = cancelled(&mut cancel) => {
                    // SIGTERM through the operation queue, then the engine's
                    // own answer (it reports `remote.cancelled`).
                    backend.cancel_running(session, def.id, since);
                    fut.await
                }
            };
            match r {
                Ok(out) => Outcome::Output(out),
                Err(e) if e.code() == "remote.cancelled" => Outcome::Cancelled,
                Err(e) => Outcome::Error(e),
            }
        }
    }
}

fn finish_step(es: &ExecStep, outcome: Outcome, duration_ms: u32) -> StepRun {
    let mut run = StepRun {
        index: 0,
        step_id: es.step.id.clone(),
        command: es.step.command.clone(),
        resolved: es.planned.def().map(|d| d.id.to_owned()),
        status: StepStatus::Ok,
        reason: None,
        exit_code: None,
        message: String::new(),
        needs_root: false,
        facts: Vec::new(),
        duration_ms,
    };
    match outcome {
        Outcome::Cancelled => {
            run.status = StepStatus::Cancelled;
            return run;
        }
        Outcome::Error(e) => {
            run.status = StepStatus::Failed;
            run.reason = Some(StepReason::Error);
            run.needs_root = e.code() == "remote.sudo_denied";
            run.message = format!("{}: {}", e.code(), e);
            run.facts = vec![Fact::new("ok", Value::Bool(false))];
            return run;
        }
        Outcome::Waited => {
            run.facts = vec![Fact::new("ok", Value::Bool(true))];
        }
        Outcome::Output(out) => {
            let i = catalog::interpret(&es.planned.interp, &out);
            run.status = i.status;
            run.message = i.message;
            run.needs_root = i.needs_root;
            run.exit_code = out.exit_code;
            run.facts = i.facts;
            run.facts
                .push(Fact::new("ok", Value::Bool(i.status == StepStatus::Ok)));
            if let Some(code) = out.exit_code {
                run.facts
                    .push(Fact::new("exitCode", Value::Number(i64::from(code))));
            }
        }
    }
    if run.status == StepStatus::Ok
        && let Some(check) = &es.step.expect
        && !check.holds(&run.facts)
    {
        let actual = run
            .facts
            .iter()
            .find(|f| f.name == check.fact)
            .map(|f| format!("{:?}", f.value))
            .unwrap_or_else(|| "—".into());
        run.status = StepStatus::Failed;
        run.reason = Some(StepReason::ExpectUnmet);
        run.message = format!("{} = {actual}", check.fact);
        for f in &mut run.facts {
            if f.name == "ok" {
                f.value = Value::Bool(false);
            }
        }
    }
    run
}
