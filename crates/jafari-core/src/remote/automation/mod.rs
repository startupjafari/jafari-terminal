//! Automation of repetitive operations (ТЗ §30 «Этап 7», ADR-0032):
//! runbooks — named sequences of Command Registry commands with typed
//! fields — run on one or several connected servers.
//!
//! - A step names a registry id from the [`catalog`] (`services.restart`,
//!   `docker.compose_pull`, `pkg.plan` …) and binds each typed field to a
//!   fixed value or to a parameter asked at run time. There is no free shell
//!   text anywhere: the scripts are the modules' own builders.
//! - [`runner::plan`] builds every step for every target *before* anything
//!   runs: the confirmation shows the exact command lines per server, and
//!   exactly those scripts run afterwards (the plan keeps them).
//! - The run goes through [`RemoteEngine::run`](super::RemoteEngine::run):
//!   the per-connection operation slots, timeouts, cancellation, sudo modes
//!   and the audit log are the engine's.
//! - Runbooks and the run history are JSON files next to the other tool
//!   settings ([`store`]); no SQLite migration, no secrets (a sudo password
//!   lives in memory for one run only).

pub mod catalog;
pub mod runner;
pub mod store;

mod api;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use jafari_storage::Environment;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::{CommandKind, Danger};
use crate::{CoreError, CoreResult};
use catalog::{FieldKind, StepSpec};

pub use api::{AutomationState, PlanTarget};

// ---- values ---------------------------------------------------------------------

/// A typed value of a step field, a run-time parameter or a fact.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(export, rename = "AutoValue")]
pub enum Value {
    Bool(bool),
    Number(#[ts(type = "number")] i64),
    Text(String),
    List(Vec<String>),
}

impl Value {
    fn kind_name(&self) -> &'static str {
        match self {
            Self::Bool(_) => "bool",
            Self::Number(_) => "number",
            Self::Text(_) => "text",
            Self::List(_) => "list",
        }
    }

    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_number(&self) -> Option<i64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&[String]> {
        match self {
            Self::List(l) => Some(l),
            _ => None,
        }
    }
}

/// Where a step field gets its value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, rename = "AutoBinding")]
pub enum Binding {
    /// Fixed in the runbook.
    Value { value: Value },
    /// The run-time parameter of that name.
    Param { name: String },
}

/// The type of a run-time parameter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoParamKind")]
pub enum ParamKind {
    Text,
    Number,
    Bool,
    List,
}

impl ParamKind {
    fn accepts(self, v: &Value) -> bool {
        matches!(
            (self, v),
            (Self::Text, Value::Text(_))
                | (Self::Number, Value::Number(_))
                | (Self::Bool, Value::Bool(_))
                | (Self::List, Value::List(_))
        )
    }
}

/// A value asked for when the runbook runs (a unit name, a package list …).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoParam")]
pub struct RunbookParam {
    pub name: String,
    pub label: String,
    pub kind: ParamKind,
    #[serde(default)]
    pub default: Option<Value>,
}

// ---- conditions -----------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoCompareOp")]
pub enum CompareOp {
    Eq,
    Ne,
    Gt,
    Ge,
    Lt,
    Le,
    /// Text contains / list has the value.
    Contains,
}

/// A test on one typed fact of a step's result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoFactCheck")]
pub struct FactCheck {
    pub fact: String,
    pub op: CompareOp,
    pub value: Value,
}

impl FactCheck {
    /// Whether `facts` satisfy the check; a missing fact or another type
    /// never does.
    pub fn holds(&self, facts: &[Fact]) -> bool {
        let Some(actual) = facts.iter().find(|f| f.name == self.fact).map(|f| &f.value) else {
            return false;
        };
        use std::cmp::Ordering;
        let ord: Option<Ordering> = match (actual, &self.value) {
            (Value::Number(a), Value::Number(b)) => Some(a.cmp(b)),
            (Value::Text(a), Value::Text(b)) => Some(a.as_str().cmp(b.as_str())),
            (Value::Bool(a), Value::Bool(b)) => Some(a.cmp(b)),
            (Value::List(a), Value::List(b)) => (a == b).then_some(Ordering::Equal),
            _ => None,
        };
        match self.op {
            CompareOp::Contains => match (actual, &self.value) {
                (Value::Text(a), Value::Text(b)) => a.contains(b.as_str()),
                (Value::List(a), Value::Text(b)) => a.iter().any(|x| x == b),
                _ => false,
            },
            // Numbers order; text and booleans only compare for equality.
            CompareOp::Gt | CompareOp::Ge | CompareOp::Lt | CompareOp::Le
                if !matches!(actual, Value::Number(_)) =>
            {
                false
            }
            CompareOp::Eq => ord == Some(Ordering::Equal),
            CompareOp::Ne => ord.is_some_and(|o| o != Ordering::Equal),
            CompareOp::Gt => ord == Some(Ordering::Greater),
            CompareOp::Ge => ord.is_some_and(|o| o != Ordering::Less),
            CompareOp::Lt => ord == Some(Ordering::Less),
            CompareOp::Le => ord.is_some_and(|o| o != Ordering::Greater),
        }
    }
}

/// When a step runs, judged on the step right before it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, rename = "AutoWhen")]
pub enum StepWhen {
    /// Unless the run already stopped on a failure.
    #[default]
    Always,
    /// The previous step ran and succeeded.
    PrevOk,
    /// The previous step ran and failed (a fallback; the failure does not
    /// stop the run when such a step follows it).
    PrevFailed,
    /// The previous step ran and its result satisfies the check.
    Fact { check: FactCheck },
}

// ---- runbooks -------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoStep")]
pub struct RunbookStep {
    /// Stable key inside the runbook (the UI's list key).
    pub id: String,
    /// The catalog id (a Command Registry id or `automation.wait`).
    pub command: String,
    #[serde(default)]
    pub fields: BTreeMap<String, Binding>,
    /// Run with the target's sudo choice (otherwise as the login user).
    #[serde(default)]
    pub sudo: bool,
    #[serde(default)]
    pub when: StepWhen,
    /// The step counts as failed unless its result satisfies this.
    #[serde(default)]
    pub expect: Option<FactCheck>,
    /// A failure does not stop the run on that server.
    #[serde(default)]
    pub continue_on_failure: bool,
    /// The user's own caption.
    #[serde(default)]
    pub note: String,
}

/// What the editor sends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoRunbookInput")]
pub struct RunbookInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub params: Vec<RunbookParam>,
    pub steps: Vec<RunbookStep>,
    /// Servers run at once (1 = one after another).
    #[serde(default = "one")]
    pub parallel: u32,
}

fn one() -> u32 {
    1
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoRunbook")]
pub struct Runbook {
    pub id: String,
    pub name: String,
    pub description: String,
    pub params: Vec<RunbookParam>,
    pub steps: Vec<RunbookStep>,
    pub parallel: u32,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

pub const MAX_STEPS: usize = 50;
pub const MAX_PARAMS: usize = 20;
pub const MAX_PARALLEL: u32 = 4;
pub const MAX_NAME: usize = 100;
pub const MAX_DESCRIPTION: usize = 2000;
pub const MAX_TEXT_VALUE: usize = 1024;
pub const MAX_LIST_ITEMS: usize = 200;

fn clean_line(field: &str, v: &str, max: usize, required: bool) -> CoreResult<String> {
    let v = v.trim();
    if required && v.is_empty() {
        return Err(CoreError::invalid(field, "required"));
    }
    if v.chars().count() > max {
        return Err(CoreError::invalid(
            field,
            format!("at most {max} characters"),
        ));
    }
    if v.chars().any(char::is_control) {
        return Err(CoreError::invalid(field, "control characters"));
    }
    Ok(v.to_owned())
}

fn check_param_name(name: &str) -> CoreResult<()> {
    let mut chars = name.chars();
    let ok = name.len() <= 32
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(
            "params",
            format!("«{name}»: a name of latin letters, digits and _"),
        ))
    }
}

/// A value as a field of `kind` takes it (lists and text bounded, no
/// control characters: they never reach a script unquoted, but a line break
/// in a unit name is a mistake, not a name).
fn check_value(field: &str, kind: &FieldKind, v: &Value) -> CoreResult<()> {
    let bad = |why: String| CoreError::invalid(field.to_owned(), why);
    let text_ok = |s: &str| s.len() <= MAX_TEXT_VALUE && !s.chars().any(char::is_control);
    match (kind, v) {
        (FieldKind::Text | FieldKind::Choice { .. }, Value::Text(s)) => {
            if !text_ok(s) {
                return Err(bad("text too long or with control characters".into()));
            }
            if let FieldKind::Choice { options } = kind
                && !options.iter().any(|o| o == s)
            {
                return Err(bad(format!("one of {}", options.join(", "))));
            }
            Ok(())
        }
        (FieldKind::Number { min, max }, Value::Number(n)) => {
            if n < min || n > max {
                Err(bad(format!("{min}–{max}")))
            } else {
                Ok(())
            }
        }
        (FieldKind::Bool, Value::Bool(_)) => Ok(()),
        (FieldKind::List, Value::List(l)) => {
            if l.len() > MAX_LIST_ITEMS || !l.iter().all(|s| text_ok(s)) {
                Err(bad("list too long or with control characters".into()))
            } else {
                Ok(())
            }
        }
        (k, v) => Err(bad(format!("expected {}, got {}", k.name(), v.kind_name()))),
    }
}

fn param_fits(field: &FieldKind, param: ParamKind) -> bool {
    matches!(
        (field, param),
        (FieldKind::Text | FieldKind::Choice { .. }, ParamKind::Text)
            | (FieldKind::Number { .. }, ParamKind::Number)
            | (FieldKind::Bool, ParamKind::Bool)
            | (FieldKind::List, ParamKind::List)
    )
}

fn fact_known(spec: &StepSpec, fact: &str) -> bool {
    catalog::COMMON_FACTS.iter().any(|f| f.name == fact)
        || spec.facts.iter().any(|f| f.name == fact)
}

/// Checks an editor's input and returns it normalized (trimmed names).
pub fn validate(input: RunbookInput) -> CoreResult<RunbookInput> {
    let name = clean_line("name", &input.name, MAX_NAME, true)?;
    let description = input.description.trim().to_owned();
    if description.chars().count() > MAX_DESCRIPTION {
        return Err(CoreError::invalid("description", "too long"));
    }
    if !(1..=MAX_PARALLEL).contains(&input.parallel) {
        return Err(CoreError::invalid("parallel", format!("1–{MAX_PARALLEL}")));
    }
    if input.params.len() > MAX_PARAMS {
        return Err(CoreError::invalid("params", "too many"));
    }
    let mut params = Vec::with_capacity(input.params.len());
    for p in input.params {
        check_param_name(&p.name)?;
        if params.iter().any(|q: &RunbookParam| q.name == p.name) {
            return Err(CoreError::invalid("params", format!("«{}» twice", p.name)));
        }
        let label = clean_line("params", &p.label, MAX_NAME, false)?;
        if let Some(d) = &p.default
            && !p.kind.accepts(d)
        {
            return Err(CoreError::invalid(
                "params",
                format!("«{}»: the default is not a {:?}", p.name, p.kind),
            ));
        }
        params.push(RunbookParam { label, ..p });
    }
    if input.steps.is_empty() {
        return Err(CoreError::invalid("steps", "a runbook needs a step"));
    }
    if input.steps.len() > MAX_STEPS {
        return Err(CoreError::invalid("steps", format!("at most {MAX_STEPS}")));
    }
    let mut steps = Vec::with_capacity(input.steps.len());
    let mut prev: Option<&'static StepSpec> = None;
    for (i, s) in input.steps.into_iter().enumerate() {
        let at = |why: String| CoreError::invalid(format!("steps[{i}]"), why);
        let spec = catalog::spec(&s.command)
            .ok_or_else(|| at(format!("unknown command «{}»", s.command)))?;
        if s.id.is_empty() || s.id.len() > 64 || steps.iter().any(|x: &RunbookStep| x.id == s.id) {
            return Err(at("a unique step id is required".into()));
        }
        for (name, b) in &s.fields {
            let f = spec
                .fields
                .iter()
                .find(|f| f.name == *name)
                .ok_or_else(|| at(format!("«{}» has no field «{name}»", spec.command)))?;
            match b {
                Binding::Value { value } => {
                    check_value(name, &f.kind, value).map_err(|e| at(e.to_string()))?
                }
                Binding::Param { name: p } => {
                    let param = params
                        .iter()
                        .find(|q| q.name == *p)
                        .ok_or_else(|| at(format!("no parameter «{p}»")))?;
                    if !param_fits(&f.kind, param.kind) {
                        return Err(at(format!(
                            "parameter «{p}» is a {:?}, field «{name}» needs {}",
                            param.kind,
                            f.kind.name()
                        )));
                    }
                }
            }
        }
        for f in &spec.fields {
            if f.required && f.default.is_none() && !s.fields.contains_key(f.name) {
                return Err(at(format!("field «{}» is required", f.name)));
            }
        }
        if spec.local && s.sudo {
            return Err(at("a local step has no sudo".into()));
        }
        match (&s.when, prev) {
            (StepWhen::Always, _) => {}
            (_, None) => return Err(at("the first step has no previous step".into())),
            (StepWhen::Fact { check }, Some(p)) if !fact_known(p, &check.fact) => {
                return Err(at(format!(
                    "the previous step has no fact «{}»",
                    check.fact
                )));
            }
            _ => {}
        }
        if let Some(e) = &s.expect
            && !fact_known(spec, &e.fact)
        {
            return Err(at(format!("«{}» has no fact «{}»", spec.command, e.fact)));
        }
        let note = clean_line("note", &s.note, MAX_NAME, false).map_err(|e| at(e.to_string()))?;
        prev = Some(spec);
        steps.push(RunbookStep { note, ..s });
    }
    // Every parameter must be used: an unused one would be asked for nothing.
    for p in &params {
        let used = steps.iter().any(|s| {
            s.fields
                .values()
                .any(|b| matches!(b, Binding::Param { name } if *name == p.name))
        });
        if !used {
            return Err(CoreError::invalid(
                "params",
                format!("«{}» is not used by any step", p.name),
            ));
        }
    }
    Ok(RunbookInput {
        name,
        description,
        params,
        steps,
        parallel: input.parallel,
    })
}

// ---- binding --------------------------------------------------------------------

/// A step with every field resolved to a value.
#[derive(Clone, Debug)]
pub struct BoundStep {
    pub spec: &'static StepSpec,
    pub step: RunbookStep,
    pub values: BTreeMap<String, Value>,
}

impl BoundStep {
    pub fn text(&self, name: &str) -> Option<&str> {
        self.values.get(name).and_then(Value::as_text)
    }

    pub fn number(&self, name: &str) -> Option<i64> {
        self.values.get(name).and_then(Value::as_number)
    }

    pub fn flag(&self, name: &str) -> bool {
        self.values
            .get(name)
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    pub fn list(&self, name: &str) -> &[String] {
        self.values
            .get(name)
            .and_then(Value::as_list)
            .unwrap_or(&[])
    }

    /// A required text field (empty is missing).
    pub fn need_text(&self, name: &str) -> CoreResult<&str> {
        self.text(name)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::invalid(name.to_owned(), "required"))
    }
}

/// Fills the run-time parameters into the runbook's steps: missing ones take
/// their default, unknown ones are refused, every value is type-checked
/// against the parameter and then against the field it lands in.
pub fn bind(rb: &Runbook, args: &BTreeMap<String, Value>) -> CoreResult<Vec<BoundStep>> {
    for name in args.keys() {
        if !rb.params.iter().any(|p| p.name == *name) {
            return Err(CoreError::invalid(
                "params",
                format!("unknown parameter «{name}»"),
            ));
        }
    }
    let mut resolved: BTreeMap<&str, &Value> = BTreeMap::new();
    for p in &rb.params {
        if let Some(v) = args.get(&p.name).or(p.default.as_ref()) {
            if !p.kind.accepts(v) {
                return Err(CoreError::invalid(
                    "params",
                    format!("«{}» must be {:?}", p.name, p.kind),
                ));
            }
            resolved.insert(&p.name, v);
        }
    }
    let mut out = Vec::with_capacity(rb.steps.len());
    for (i, s) in rb.steps.iter().enumerate() {
        let spec = catalog::spec(&s.command).ok_or_else(|| {
            CoreError::invalid(
                format!("steps[{i}]"),
                format!("unknown command «{}»", s.command),
            )
        })?;
        let mut values = BTreeMap::new();
        for f in &spec.fields {
            let v = match s.fields.get(f.name) {
                Some(Binding::Value { value }) => Some(value.clone()),
                Some(Binding::Param { name }) => match resolved.get(name.as_str()) {
                    Some(v) => Some((*v).clone()),
                    None => {
                        return Err(CoreError::invalid(
                            "params",
                            format!("«{name}» needs a value"),
                        ));
                    }
                },
                None => f.default.clone(),
            };
            match v {
                Some(v) => {
                    check_value(f.name, &f.kind, &v)
                        .map_err(|e| CoreError::invalid(format!("steps[{i}]"), e.to_string()))?;
                    values.insert(f.name.to_owned(), v);
                }
                None if f.required => {
                    return Err(CoreError::invalid(
                        format!("steps[{i}]"),
                        format!("field «{}» is required", f.name),
                    ));
                }
                None => {}
            }
        }
        out.push(BoundStep {
            spec,
            step: s.clone(),
            values,
        });
    }
    Ok(out)
}

// ---- results --------------------------------------------------------------------

/// One typed fact of a step's result (`activeState = "active"`, `open = 2`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoFact")]
pub struct Fact {
    pub name: String,
    pub value: Value,
}

impl Fact {
    pub fn new(name: &str, value: Value) -> Self {
        Self {
            name: name.to_owned(),
            value,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoStepStatus")]
pub enum StepStatus {
    Pending,
    Running,
    Ok,
    Failed,
    /// Its condition did not hold, or an earlier failure stopped the run.
    Skipped,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoRunStatus")]
pub enum RunStatus {
    Running,
    Succeeded,
    /// At least one server failed.
    Failed,
    Cancelled,
}

/// Why a step ended the way it did, when the status alone does not say.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoStepReason")]
pub enum StepReason {
    /// Its `when` did not hold.
    Condition,
    /// An earlier step failed.
    Stopped,
    /// It ran, but its `expect` did not hold.
    ExpectUnmet,
    /// The engine refused or could not run it (disconnected, timeout …).
    Error,
}

/// A step's outcome on one server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoStepRun")]
pub struct StepRun {
    pub index: u32,
    pub step_id: String,
    /// The catalog id.
    pub command: String,
    /// The registry command that ran (`services.stop_access` for sshd …).
    pub resolved: Option<String>,
    pub status: StepStatus,
    #[serde(default)]
    pub reason: Option<StepReason>,
    pub exit_code: Option<u32>,
    /// The server's words (clipped; redacted in the stored history), or
    /// why the step was skipped or failed.
    pub message: String,
    /// Refused for lack of rights: sudo may help.
    pub needs_root: bool,
    pub facts: Vec<Fact>,
    pub duration_ms: u32,
}

/// Where a run went (the connection at the time; the history keeps it).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoTarget")]
pub struct RunTarget {
    pub session_id: String,
    pub profile_id: String,
    pub profile_name: String,
    /// `user@host:port`.
    pub address: String,
    pub environment: Environment,
}

impl From<super::TargetInfo> for RunTarget {
    fn from(t: super::TargetInfo) -> Self {
        Self {
            session_id: t.session_id,
            profile_id: t.profile_id,
            profile_name: t.profile_name,
            address: t.address,
            environment: t.environment,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoTargetRun")]
pub struct TargetRun {
    pub target: RunTarget,
    pub status: RunStatus,
    /// The sudo mode used (`none`, `nonInteractive`, `password`).
    pub sudo: String,
    pub steps: Vec<StepRun>,
}

/// A run of a runbook: live while it runs, then in the history.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoRun")]
pub struct RunInfo {
    pub id: String,
    pub runbook_id: String,
    pub runbook_name: String,
    /// The parameter values it ran with (never secrets: no field is one).
    pub params: BTreeMap<String, Value>,
    pub parallel: u32,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub finished_at: Option<i64>,
    pub status: RunStatus,
    pub targets: Vec<TargetRun>,
}

// ---- plans ----------------------------------------------------------------------

/// One step on one server as the confirmation shows it.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoStepPlan")]
pub struct StepPlan {
    pub index: u32,
    pub step_id: String,
    pub command: String,
    pub resolved: Option<String>,
    pub label: String,
    pub kind: CommandKind,
    pub danger: Danger,
    /// The exact command line (secrets never appear in it); empty for a
    /// local step.
    pub preview: String,
    pub sudo: bool,
    /// The engine would ask for confirmation of this step alone.
    pub needs_confirmation: bool,
    pub when: StepWhen,
    /// Something to look at before running (sudo wanted but not chosen …).
    pub warning: Option<String>,
    /// The step cannot run on this server (no Docker, invalid name …).
    pub error: Option<crate::ErrorPayload>,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoTargetPlan")]
pub struct TargetPlan {
    pub target: RunTarget,
    pub sudo: String,
    pub steps: Vec<StepPlan>,
    /// The server could not be prepared at all (disconnected …).
    pub error: Option<crate::ErrorPayload>,
}

/// Everything a run will do, per server, before it starts (ТЗ §26:
/// предварительный просмотр, список целевых серверов и окружений).
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoPlan")]
pub struct RunPlan {
    pub id: String,
    pub runbook_id: String,
    pub runbook_name: String,
    pub params: BTreeMap<String, Value>,
    pub parallel: u32,
    pub targets: Vec<TargetPlan>,
    /// The user must confirm: an action that needs it, or a production server.
    pub needs_confirmation: bool,
    /// A destructive step on production: the runbook's name must be typed.
    pub must_type: Option<String>,
    /// No step or server has an error.
    pub runnable: bool,
    #[ts(type = "number")]
    pub expires_at: i64,
}
