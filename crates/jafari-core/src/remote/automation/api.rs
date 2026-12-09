//! The automation's public API on [`Core`] (the Tauri commands in
//! `commands_automation.rs` are thin wrappers) and the engine-backed
//! [`Backend`](runner::Backend).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tokio::sync::watch;
use ts_rs::TS;

use super::catalog::{self, CommandDto, PlanCtx};
use super::runner::{self, Backend, ExecTarget, Shared, TargetSudo};
use super::store;
use super::{
    RunInfo, RunPlan, RunStatus, RunTarget, Runbook, RunbookInput, TargetPlan, TargetRun, Value,
};
use crate::events::CoreEvent;
use crate::remote::audit::AuditEntry;
use crate::remote::ops::now_ms;
use crate::remote::registry::CommandDef;
use crate::remote::shell::Script;
use crate::remote::sudo_choice::SudoChoice;
use crate::remote::{CommandOutput, RunOptions, Sudo};
use crate::{Core, CoreError, CoreResult};

/// A plan waits this long for its confirmation.
pub const PLAN_TTL_MS: i64 = 10 * 60 * 1000;
/// Servers in one run.
pub const MAX_TARGETS: usize = 50;

struct StoredPlan {
    runbook: Runbook,
    params: BTreeMap<String, Value>,
    targets: Vec<ExecTarget>,
    needs_confirmation: bool,
    must_type: Option<String>,
    expires_at: i64,
}

struct ActiveRun {
    shared: Arc<Shared>,
    cancel: watch::Sender<bool>,
}

/// Plans waiting for confirmation and runs in progress (in memory: a sudo
/// password in a plan never reaches the disk).
#[derive(Default)]
pub struct AutomationState {
    plans: Mutex<HashMap<String, StoredPlan>>,
    runs: Mutex<HashMap<String, ActiveRun>>,
}

impl std::fmt::Debug for AutomationState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AutomationState").finish_non_exhaustive()
    }
}

impl AutomationState {
    fn plans(&self) -> std::sync::MutexGuard<'_, HashMap<String, StoredPlan>> {
        self.plans.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn runs(&self) -> std::sync::MutexGuard<'_, HashMap<String, ActiveRun>> {
        self.runs.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// A server for a run: a connected SSH session and how its steps get root.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoPlanTarget")]
pub struct PlanTarget {
    pub session_id: String,
    #[serde(default)]
    pub sudo: SudoChoice,
}

fn sudo_input(s: &TargetSudo) -> SudoChoice {
    match s {
        TargetSudo::None => SudoChoice::None,
        TargetSudo::NonInteractive => SudoChoice::NonInteractive,
        TargetSudo::Password(p) => SudoChoice::Password {
            password: p.expose().to_owned(),
        },
    }
}

/// Runs steps through the engine of a live [`Core`].
struct CoreBackend {
    core: Arc<Core>,
}

impl Backend for CoreBackend {
    async fn exec(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        sudo: Sudo,
    ) -> CoreResult<CommandOutput> {
        self.core
            .remote()
            .run(
                self.core.sessions(),
                session_id,
                def,
                script,
                RunOptions {
                    sudo,
                    // The user confirmed the whole plan, which showed this
                    // exact command line on this server.
                    confirmed: true,
                    ..RunOptions::default()
                },
            )
            .await
    }

    fn cancel_running(&self, session_id: &str, command: &str, since_ms: i64) {
        let ops = self.core.remote().operations();
        for op in ops.list() {
            if op.session_id == session_id
                && op.command == command
                && op.started_at >= since_ms
                && op.state.is_active()
            {
                let _ = ops.cancel(&op.id);
            }
        }
    }

    async fn target_done(&self, run: &RunInfo, target: &TargetRun, duration_ms: u32) {
        let steps: Vec<&str> = target.steps.iter().map(|s| s.command.as_str()).collect();
        let entry = AuditEntry {
            at: now_ms(),
            target: target.target.address.clone(),
            environment: target.target.environment.as_str().to_owned(),
            command: "automation.run".to_owned(),
            preview: crate::remote::system::clip(
                &format!("runbook «{}»: {}", run.runbook_name, steps.join(", ")),
                480,
            ),
            sudo: target.sudo != "none",
            outcome: match target.status {
                RunStatus::Succeeded => "ok",
                RunStatus::Cancelled => "cancelled",
                _ => "failed",
            }
            .to_owned(),
            exit_code: None,
            duration_ms,
        };
        if let Err(e) = self
            .core
            .remote()
            .audit()
            .record(&target.target.profile_id, entry)
            .await
        {
            tracing::warn!(error = %e, "automation audit entry not written");
        }
    }
}

impl Core {
    /// What a runbook step can be (ТЗ §30 «Автоматизация», ADR-0032).
    pub fn automation_catalog(&self) -> Vec<CommandDto> {
        catalog::describe()
    }

    pub async fn automation_runbooks(&self) -> CoreResult<Vec<Runbook>> {
        store::list(self.paths().data_dir.clone()).await
    }

    pub async fn automation_runbook_save(
        &self,
        id: Option<String>,
        input: RunbookInput,
    ) -> CoreResult<Runbook> {
        let input = super::validate(input)?;
        store::save(self.paths().data_dir.clone(), id, input, now_ms()).await
    }

    pub async fn automation_runbook_delete(&self, id: String) -> CoreResult<bool> {
        store::delete(self.paths().data_dir.clone(), id).await
    }

    /// Prepares a run: binds the parameters, then builds every step on every
    /// server (reads only: capabilities, `docker compose ls`). Nothing runs
    /// until [`Core::automation_start`] with this plan's id.
    pub async fn automation_plan(
        &self,
        runbook_id: String,
        params: BTreeMap<String, Value>,
        targets: Vec<PlanTarget>,
    ) -> CoreResult<RunPlan> {
        if targets.is_empty() {
            return Err(CoreError::invalid("targets", "choose at least one server"));
        }
        if targets.len() > MAX_TARGETS {
            return Err(CoreError::invalid(
                "targets",
                format!("at most {MAX_TARGETS} servers"),
            ));
        }
        let mut seen = HashSet::new();
        if !targets.iter().all(|t| seen.insert(t.session_id.clone())) {
            return Err(CoreError::invalid("targets", "a server is listed twice"));
        }
        let runbook = store::get(self.paths().data_dir.clone(), runbook_id).await?;
        let bound = super::bind(&runbook, &params)?;
        let compose = catalog::needs_compose(&bound);
        let compose_sudo = bound
            .iter()
            .any(|b| b.spec.command.starts_with("docker.compose_") && b.step.sudo);

        let mut shown = Vec::with_capacity(targets.len());
        let mut exec = Vec::with_capacity(targets.len());
        let mut runnable = true;
        for t in targets {
            let sudo = TargetSudo::from(t.sudo);
            let (target, plan) = self
                .plan_one(&t.session_id, &bound, &sudo, compose, compose_sudo)
                .await;
            match plan {
                Ok((steps, Some(steps_exec))) => {
                    exec.push(ExecTarget {
                        target: target.clone(),
                        sudo: sudo.clone(),
                        steps: steps_exec,
                    });
                    shown.push(TargetPlan {
                        target,
                        sudo: sudo.mode().to_owned(),
                        steps,
                        error: None,
                    });
                }
                Ok((steps, None)) => {
                    runnable = false;
                    shown.push(TargetPlan {
                        target,
                        sudo: sudo.mode().to_owned(),
                        steps,
                        error: None,
                    });
                }
                Err(e) => {
                    runnable = false;
                    shown.push(TargetPlan {
                        target,
                        sudo: sudo.mode().to_owned(),
                        steps: Vec::new(),
                        error: Some(e.payload()),
                    });
                }
            }
        }
        let summary: Vec<_> = shown
            .iter()
            .map(|t| (t.target.environment, t.steps.as_slice()))
            .collect();
        let (needs_confirmation, must_type) = runner::confirmation(&summary, &runbook.name);
        let id = uuid::Uuid::new_v4().to_string();
        let expires_at = now_ms() + PLAN_TTL_MS;
        let plan = RunPlan {
            id: id.clone(),
            runbook_id: runbook.id.clone(),
            runbook_name: runbook.name.clone(),
            params: params.clone(),
            parallel: runbook.parallel,
            targets: shown,
            needs_confirmation,
            must_type: must_type.clone(),
            runnable,
            expires_at,
        };
        let mut plans = self.automation().plans();
        let now = now_ms();
        plans.retain(|_, p| p.expires_at > now);
        if runnable {
            plans.insert(
                id,
                StoredPlan {
                    runbook,
                    params,
                    targets: exec,
                    needs_confirmation,
                    must_type,
                    expires_at,
                },
            );
        }
        Ok(plan)
    }

    async fn plan_one(
        &self,
        session_id: &str,
        bound: &[super::BoundStep],
        sudo: &TargetSudo,
        compose: bool,
        compose_sudo: bool,
    ) -> (
        RunTarget,
        CoreResult<(Vec<super::StepPlan>, Option<Vec<runner::ExecStep>>)>,
    ) {
        let unknown = || RunTarget {
            session_id: session_id.to_owned(),
            profile_id: String::new(),
            profile_name: String::new(),
            address: String::new(),
            environment: jafari_storage::Environment::None,
        };
        let target = match self.remote().target(self.sessions(), session_id).await {
            Ok(t) => RunTarget::from(t),
            Err(e) => return (unknown(), Err(e)),
        };
        let caps = match self
            .remote()
            .capabilities(self.sessions(), session_id, false)
            .await
        {
            Ok(c) => c,
            Err(e) => return (target, Err(e)),
        };
        let projects = if compose && caps.docker.installed {
            let s = if compose_sudo {
                Some(sudo_input(sudo))
            } else {
                None
            };
            match self.docker_compose_projects(session_id, s).await {
                Ok(p) => Some(p),
                Err(e) => return (target, Err(e)),
            }
        } else {
            None
        };
        let ctx = PlanCtx {
            caps: &caps,
            compose: projects.as_deref(),
        };
        let r = runner::plan_target(bound, &ctx, sudo, target.environment);
        (target, Ok(r))
    }

    /// Forgets a plan the user closed without running (and its sudo password).
    pub fn automation_plan_discard(&self, plan_id: &str) {
        self.automation().plans().remove(plan_id);
    }

    /// Starts a confirmed plan. The rules live here, not in the UI: a plan
    /// that needs confirmation runs only with `confirmed`, a destructive
    /// step on production only with the runbook's name typed out.
    pub fn automation_start(
        self: &Arc<Self>,
        plan_id: &str,
        confirmed: bool,
        typed: Option<String>,
    ) -> CoreResult<RunInfo> {
        let plan = {
            let mut plans = self.automation().plans();
            let p = plans.remove(plan_id).ok_or_else(|| {
                CoreError::domain(
                    "automation.plan_expired",
                    "the plan is gone: prepare it again",
                )
            })?;
            if p.expires_at <= now_ms() {
                return Err(CoreError::domain(
                    "automation.plan_expired",
                    "the plan is gone: prepare it again",
                ));
            }
            if p.needs_confirmation && !confirmed {
                // Put it back: the UI asks and calls again.
                let id = plan_id.to_owned();
                plans.insert(id, p);
                return Err(CoreError::domain(
                    "automation.confirmation_required",
                    "this run must be confirmed",
                ));
            }
            if let Some(name) = &p.must_type
                && typed.as_deref().map(str::trim) != Some(name.as_str())
            {
                let id = plan_id.to_owned();
                plans.insert(id, p);
                return Err(CoreError::domain(
                    "automation.name_mismatch",
                    "type the runbook's name to run it on production",
                ));
            }
            p
        };
        let run_id = uuid::Uuid::new_v4().to_string();
        let info = runner::initial_info(
            run_id.clone(),
            plan.runbook.id.clone(),
            plan.runbook.name.clone(),
            plan.params,
            plan.runbook.parallel,
            now_ms(),
            &plan.targets,
        );
        let events = self.events().clone();
        let shared = Arc::new(Shared {
            info: Mutex::new(info.clone()),
            notify: Box::new(move |run: &RunInfo| {
                events.publish(CoreEvent::AutomationRunChanged {
                    run: Box::new(run.clone()),
                });
            }),
        });
        let (tx, rx) = watch::channel(false);
        self.automation().runs().insert(
            run_id.clone(),
            ActiveRun {
                shared: shared.clone(),
                cancel: tx,
            },
        );
        self.events().publish(CoreEvent::AutomationRunChanged {
            run: Box::new(info.clone()),
        });
        let core = self.clone();
        let parallel = usize::try_from(plan.runbook.parallel).unwrap_or(1);
        tokio::spawn(async move {
            let backend = Arc::new(CoreBackend { core: core.clone() });
            runner::run(backend, plan.targets, parallel, rx, shared.clone()).await;
            let done = shared.snapshot();
            if let Err(e) = store::push_run(core.paths().data_dir.clone(), done).await {
                tracing::warn!(error = %e, "automation run not saved to the history");
            }
            core.automation().runs().remove(&run_id);
        });
        Ok(info)
    }

    /// Stops a run: queued servers do not start, the running command gets
    /// SIGTERM through the operation queue, the remaining steps are cancelled.
    pub fn automation_cancel(&self, run_id: &str) -> CoreResult<()> {
        let runs = self.automation().runs();
        let r = runs
            .get(run_id)
            .ok_or_else(|| CoreError::NotFound(format!("run {run_id}")))?;
        let _ = r.cancel.send(true);
        Ok(())
    }

    /// Runs in progress, then the history (newest first).
    pub async fn automation_runs(&self) -> CoreResult<Vec<RunInfo>> {
        let mut live: Vec<RunInfo> = self
            .automation()
            .runs()
            .values()
            .map(|r| r.shared.snapshot())
            .collect();
        live.sort_by_key(|r| std::cmp::Reverse(r.started_at));
        let ids: HashSet<String> = live.iter().map(|r| r.id.clone()).collect();
        let past = store::runs(self.paths().data_dir.clone()).await?;
        live.extend(past.into_iter().filter(|r| !ids.contains(&r.id)));
        Ok(live)
    }

    pub async fn automation_runs_clear(&self) -> CoreResult<()> {
        store::clear_runs(self.paths().data_dir.clone()).await
    }
}

#[cfg(test)]
impl Core {
    /// A stored plan as `automation_plan` leaves it, for the start rules.
    pub(super) fn automation_test_plan(
        &self,
        runbook: Runbook,
        targets: Vec<ExecTarget>,
        needs_confirmation: bool,
        must_type: Option<String>,
    ) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        self.automation().plans().insert(
            id.clone(),
            StoredPlan {
                runbook,
                params: BTreeMap::new(),
                targets,
                needs_confirmation,
                must_type,
                expires_at: now_ms() + PLAN_TTL_MS,
            },
        );
        id
    }
}
