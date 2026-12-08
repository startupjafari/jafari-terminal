//! CI/CD pipelines through the providers' official REST APIs (ТЗ §20):
//! GitHub Actions, GitLab CI/CD, Jenkins. The request runs on the server
//! with its `curl` over the engine — the CI is reached from the network the
//! repository lives in (an internal GitLab or Jenkins is usually not
//! reachable from the desk), and no HTTP stack is added to the app.
//!
//! The token lives in the secret store and reaches curl only on stdin as a
//! header (`-H @-`): never on the command line, in the preview or the audit.
//! Only `http(s)` is allowed (`--proto`, also for redirects), URL globbing
//! is off, and curl drops the token when a redirect leaves the host
//! (GitHub's log download).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::remote::jsonstore;
use crate::remote::registry::CommandDef;
use crate::remote::shell::{Cmd, Script};
use crate::remote::{CommandOutput, RunOptions};
use crate::{Core, CoreError, CoreResult};
use jafari_security::SecretString;

pub static CI_PIPELINES: CommandDef = CommandDef::read("ci.pipelines", "CI/CD: сборки")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
pub static CI_JOBS: CommandDef = CommandDef::read("ci.jobs", "CI/CD: задания и этапы")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
pub static CI_LOG: CommandDef = CommandDef::read("ci.log", "CI/CD: журнал задания")
    .with_timeout(Duration::from_secs(90))
    .with_limit(LOG_LIMIT);

/// Bytes of a job log read (the end matters most: it is kept).
pub const LOG_LIMIT: usize = 8 * 1024 * 1024;
/// Bytes of a log sent to the UI (the tail).
pub const LOG_KEEP: usize = 2 * 1024 * 1024;

// ---- types --------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CiProvider {
    Github,
    Gitlab,
    Jenkins,
}

/// Where a repository's pipelines are (kept per server and repository).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiConfig {
    pub id: String,
    pub provider: CiProvider,
    /// API root: `https://api.github.com`, `https://gitlab.example.com`,
    /// the Jenkins URL.
    pub base_url: String,
    /// `owner/repo`, the GitLab project path, the Jenkins job path
    /// (`folder/job`).
    pub project: String,
    pub has_token: bool,
}

#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiConfigInput {
    pub provider: CiProvider,
    pub base_url: String,
    pub project: String,
    /// `None` keeps the stored token, `""` removes it. Jenkins: `user:api-token`.
    pub token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiSettings {
    pub config: Option<CiConfig>,
    /// Guessed from the remote URL when nothing is configured.
    pub suggestion: Option<CiConfig>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CiStatus {
    Success,
    Failed,
    Running,
    Pending,
    Canceled,
    Skipped,
    Manual,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiPipeline {
    pub id: String,
    /// Run / pipeline / build number shown to people.
    pub number: Option<String>,
    pub name: String,
    pub git_ref: String,
    pub sha: String,
    pub status: CiStatus,
    /// Seconds since the epoch.
    #[ts(type = "number | null")]
    pub started_at: Option<i64>,
    #[ts(type = "number | null")]
    pub duration_secs: Option<i64>,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiStep {
    pub name: String,
    pub status: CiStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiJob {
    pub id: String,
    pub name: String,
    /// GitLab stage; for Jenkins the job *is* a stage.
    pub stage: Option<String>,
    pub status: CiStatus,
    #[ts(type = "number | null")]
    pub started_at: Option<i64>,
    #[ts(type = "number | null")]
    pub duration_secs: Option<i64>,
    pub url: String,
    /// GitHub Actions steps.
    pub steps: Vec<CiStep>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiLog {
    pub text: String,
    /// Only the end of the log is here.
    pub truncated: bool,
}

// ---- validation and URLs --------------------------------------------------------------

pub fn check_base_url(url: &str) -> CoreResult<()> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| CoreError::invalid("baseUrl", "must start with https:// or http://"))?;
    let ok = !rest.is_empty()
        && url.len() <= 300
        && !rest.starts_with(['/', '.', '-'])
        && rest.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '/' | '_' | '~' | '%')
        });
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(
            "baseUrl",
            "not a plain http(s) address (no credentials, query or spaces)",
        ))
    }
}

pub fn check_project(provider: CiProvider, project: &str) -> CoreResult<()> {
    let segs: Vec<&str> = project.split('/').collect();
    let seg_ok = |s: &&str| {
        !s.is_empty()
            && *s != "."
            && *s != ".."
            && s.len() <= 255
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    };
    let ok = match provider {
        CiProvider::Github => segs.len() == 2 && segs.iter().all(seg_ok),
        CiProvider::Gitlab | CiProvider::Jenkins => {
            (1..=20).contains(&segs.len()) && segs.iter().all(seg_ok)
        }
    };
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("project", "not a project path"))
    }
}

fn check_id(id: &str) -> CoreResult<()> {
    if !id.is_empty() && id.len() <= 20 && id.chars().all(|c| c.is_ascii_digit()) {
        Ok(())
    } else {
        Err(CoreError::invalid("id", "not a numeric id"))
    }
}

fn base(c: &CiConfig) -> &str {
    c.base_url.trim_end_matches('/')
}

fn jenkins_job(project: &str) -> String {
    project
        .split('/')
        .map(|s| format!("/job/{s}"))
        .collect::<String>()
}

pub fn pipelines_url(c: &CiConfig) -> String {
    match c.provider {
        CiProvider::Github => format!("{}/repos/{}/actions/runs?per_page=30", base(c), c.project),
        CiProvider::Gitlab => format!(
            "{}/api/v4/projects/{}/pipelines?per_page=30",
            base(c),
            c.project.replace('/', "%2F")
        ),
        CiProvider::Jenkins => format!(
            "{}{}/api/json?tree=builds%5Bnumber,url,result,building,timestamp,duration,displayName%5D%7B0,30%7D",
            base(c),
            jenkins_job(&c.project)
        ),
    }
}

pub fn jobs_url(c: &CiConfig, pipeline: &str) -> String {
    match c.provider {
        CiProvider::Github => format!(
            "{}/repos/{}/actions/runs/{pipeline}/jobs?per_page=100",
            base(c),
            c.project
        ),
        CiProvider::Gitlab => format!(
            "{}/api/v4/projects/{}/pipelines/{pipeline}/jobs?per_page=100",
            base(c),
            c.project.replace('/', "%2F")
        ),
        CiProvider::Jenkins => format!(
            "{}{}/{pipeline}/wfapi/describe",
            base(c),
            jenkins_job(&c.project)
        ),
    }
}

pub fn log_url(c: &CiConfig, pipeline: &str, job: &str) -> String {
    match c.provider {
        CiProvider::Github => format!("{}/repos/{}/actions/jobs/{job}/logs", base(c), c.project),
        CiProvider::Gitlab => format!(
            "{}/api/v4/projects/{}/jobs/{job}/trace",
            base(c),
            c.project.replace('/', "%2F")
        ),
        // Stage logs need the Pipeline plugins' node API: the build's console.
        CiProvider::Jenkins => format!(
            "{}{}/{pipeline}/consoleText",
            base(c),
            jenkins_job(&c.project)
        ),
    }
}

/// The headers sent on stdin (`curl -H @-`).
pub fn headers(provider: CiProvider, token: Option<&str>) -> String {
    let mut h = String::new();
    match provider {
        CiProvider::Github => {
            h.push_str("Accept: application/vnd.github+json\nX-GitHub-Api-Version: 2022-11-28\n");
            if let Some(t) = token {
                h.push_str(&format!("Authorization: Bearer {t}\n"));
            }
        }
        CiProvider::Gitlab => {
            if let Some(t) = token {
                h.push_str(&format!("PRIVATE-TOKEN: {t}\n"));
            }
        }
        CiProvider::Jenkins => {
            if let Some(t) = token {
                h.push_str(&format!("Authorization: Basic {}\n", base64(t.as_bytes())));
            }
        }
    }
    h.push_str("User-Agent: jafari-terminal\n");
    h
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

const CURL: &str =
    "command -v curl >/dev/null 2>&1 || { echo 'jt:no-client curl' >&2; exit 127; };";

/// `curl` with the headers from stdin, the status code after the body.
pub fn curl_script(url: &str, log: bool) -> CoreResult<Script> {
    let mut cmd = Cmd::new("curl")
        .flag("-sS")
        .flag("-L")
        .flag("--globoff")
        .flag("--proto")
        .flag("=https,http")
        .flag("--proto-redir")
        .flag("=https,http")
        .flag("--max-redirs")
        .flag("5")
        .flag("--connect-timeout")
        .flag("15")
        .flag("--max-time")
        .flag(if log { "80" } else { "50" })
        .flag("-H")
        .flag("@-")
        .flag("-w")
        .flag("'\\n@@jt:http %{http_code}\\n'");
    cmd = cmd.flag("--url").arg(url)?;
    let s = Script::new().raw(CURL).cmd(cmd);
    Ok(if log {
        // The end of a long log is what matters: keep the last bytes.
        s.raw("| tail -c 8000000")
    } else {
        s
    })
}

/// Splits the body from the `@@jt:http <code>` trailer.
pub fn http_body(out: &CommandOutput) -> CoreResult<(u16, &str)> {
    if out.exit_code == Some(127) || out.stderr.contains("jt:no-client curl") {
        return Err(CoreError::domain(
            "ci.no_curl",
            "curl is not installed on the server",
        ));
    }
    let s = out.stdout.as_str();
    let Some(p) = s.rfind("\n@@jt:http ") else {
        let msg = out.stderr.trim();
        return Err(CoreError::domain(
            "ci.unreachable",
            if msg.is_empty() {
                "no answer from the CI server".to_owned()
            } else {
                msg.lines().take(4).collect::<Vec<_>>().join("\n")
            },
        ));
    };
    let code: u16 = s[p + 11..].trim().parse().unwrap_or(0);
    let body = &s[..p];
    match code {
        200..=299 => Ok((code, body)),
        0 => Err(CoreError::domain(
            "ci.unreachable",
            out.stderr.lines().take(4).collect::<Vec<_>>().join("\n"),
        )),
        401 | 403 => Err(CoreError::domain(
            "ci.unauthorized",
            api_message(body, code),
        )),
        404 => Err(CoreError::domain("ci.not_found", api_message(body, code))),
        _ => Err(CoreError::domain("ci.http_error", api_message(body, code))),
    }
}

fn api_message(body: &str, code: u16) -> String {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("message")
                .or_else(|| v.get("error"))
                .map(|m| m.as_str().map_or_else(|| m.to_string(), str::to_owned))
        })
        .unwrap_or_else(|| body.chars().take(300).collect());
    format!("HTTP {code}: {}", msg.trim())
}

// ---- parsing ----------------------------------------------------------------------------

/// `2024-05-01T10:20:30Z`, `2024-05-01T10:20:30.123+03:00` → seconds.
pub fn rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let n = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (
        n(0, 4)?,
        n(5, 7)?,
        n(8, 10)?,
        n(11, 13)?,
        n(14, 16)?,
        n(17, 19)?,
    );
    let mut rest = &s[19..];
    if let Some(r) = rest.strip_prefix('.') {
        rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let offset = match rest {
        "Z" | "z" | "" => 0,
        o if o.len() == 6 && (o.starts_with('+') || o.starts_with('-')) => {
            let sign = if o.starts_with('-') { -1 } else { 1 };
            sign * (o.get(1..3)?.parse::<i64>().ok()? * 3600
                + o.get(4..6)?.parse::<i64>().ok()? * 60)
        }
        _ => return None,
    };
    // Days from civil (Howard Hinnant).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3600 + mi * 60 + se - offset)
}

fn s(v: &Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Number(x)) => x.to_string(),
        _ => String::new(),
    }
}

fn time(v: &Value, k: &str) -> Option<i64> {
    v.get(k).and_then(Value::as_str).and_then(rfc3339)
}

fn github_status(status: &str, conclusion: &str) -> CiStatus {
    match (status, conclusion) {
        ("completed", "success") => CiStatus::Success,
        ("completed", "failure" | "timed_out" | "startup_failure") => CiStatus::Failed,
        ("completed", "cancelled") => CiStatus::Canceled,
        ("completed", "skipped" | "neutral" | "stale") => CiStatus::Skipped,
        ("completed", "action_required") => CiStatus::Manual,
        ("in_progress", _) => CiStatus::Running,
        ("queued" | "waiting" | "requested" | "pending", _) => CiStatus::Pending,
        _ => CiStatus::Unknown,
    }
}

fn gitlab_status(s: &str) -> CiStatus {
    match s {
        "success" => CiStatus::Success,
        "failed" => CiStatus::Failed,
        "running" => CiStatus::Running,
        "created" | "pending" | "preparing" | "waiting_for_resource" | "scheduled" => {
            CiStatus::Pending
        }
        "canceled" | "canceling" => CiStatus::Canceled,
        "skipped" => CiStatus::Skipped,
        "manual" => CiStatus::Manual,
        _ => CiStatus::Unknown,
    }
}

fn jenkins_status(s: &str) -> CiStatus {
    match s {
        "SUCCESS" => CiStatus::Success,
        "FAILURE" | "FAILED" | "UNSTABLE" => CiStatus::Failed,
        "IN_PROGRESS" => CiStatus::Running,
        "ABORTED" => CiStatus::Canceled,
        "NOT_BUILT" | "NOT_EXECUTED" => CiStatus::Skipped,
        "PAUSED_PENDING_INPUT" => CiStatus::Manual,
        "QUEUED" => CiStatus::Pending,
        _ => CiStatus::Unknown,
    }
}

pub fn parse_pipelines(provider: CiProvider, body: &str) -> CoreResult<Vec<CiPipeline>> {
    let v: Value = serde_json::from_str(body)
        .map_err(|e| CoreError::domain("ci.bad_answer", format!("not JSON: {e}")))?;
    let list = match provider {
        CiProvider::Github => v.get("workflow_runs").cloned().unwrap_or(Value::Null),
        CiProvider::Gitlab => v.clone(),
        CiProvider::Jenkins => v.get("builds").cloned().unwrap_or(Value::Null),
    };
    let Some(items) = list.as_array() else {
        return Err(CoreError::domain("ci.bad_answer", "unexpected answer"));
    };
    Ok(items
        .iter()
        .take(100)
        .map(|p| match provider {
            CiProvider::Github => {
                let status = github_status(&s(p, "status"), &s(p, "conclusion"));
                let started = time(p, "run_started_at").or_else(|| time(p, "created_at"));
                let updated = time(p, "updated_at");
                CiPipeline {
                    id: s(p, "id"),
                    number: Some(s(p, "run_number")).filter(|x| !x.is_empty()),
                    name: {
                        let t = s(p, "display_title");
                        let n = s(p, "name");
                        if t.is_empty() {
                            n
                        } else if n.is_empty() {
                            t
                        } else {
                            format!("{n}: {t}")
                        }
                    },
                    git_ref: s(p, "head_branch"),
                    sha: s(p, "head_sha"),
                    duration_secs: match (status, started, updated) {
                        (CiStatus::Running | CiStatus::Pending, ..) => None,
                        (_, Some(a), Some(b)) if b >= a => Some(b - a),
                        _ => None,
                    },
                    status,
                    started_at: started,
                    url: s(p, "html_url"),
                }
            }
            CiProvider::Gitlab => {
                let started = time(p, "created_at");
                let updated = time(p, "updated_at");
                let status = gitlab_status(&s(p, "status"));
                CiPipeline {
                    id: s(p, "id"),
                    number: Some(s(p, "iid")).filter(|x| !x.is_empty()),
                    name: s(p, "name"),
                    git_ref: s(p, "ref"),
                    sha: s(p, "sha"),
                    duration_secs: match (status, started, updated) {
                        (CiStatus::Running | CiStatus::Pending, ..) => None,
                        (_, Some(a), Some(b)) if b >= a => Some(b - a),
                        _ => None,
                    },
                    status,
                    started_at: started,
                    url: s(p, "web_url"),
                }
            }
            CiProvider::Jenkins => {
                let building = p.get("building").and_then(Value::as_bool).unwrap_or(false);
                CiPipeline {
                    id: s(p, "number"),
                    number: Some(s(p, "number")),
                    name: s(p, "displayName"),
                    git_ref: String::new(),
                    sha: String::new(),
                    status: if building {
                        CiStatus::Running
                    } else {
                        jenkins_status(&s(p, "result"))
                    },
                    started_at: p
                        .get("timestamp")
                        .and_then(Value::as_i64)
                        .map(|ms| ms / 1000),
                    duration_secs: p
                        .get("duration")
                        .and_then(Value::as_i64)
                        .filter(|d| *d > 0 && !building)
                        .map(|ms| ms / 1000),
                    url: s(p, "url"),
                }
            }
        })
        .collect())
}

pub fn parse_jobs(provider: CiProvider, body: &str) -> CoreResult<Vec<CiJob>> {
    let v: Value = serde_json::from_str(body)
        .map_err(|e| CoreError::domain("ci.bad_answer", format!("not JSON: {e}")))?;
    let list = match provider {
        CiProvider::Github => v.get("jobs").cloned().unwrap_or(Value::Null),
        CiProvider::Gitlab => v.clone(),
        CiProvider::Jenkins => v.get("stages").cloned().unwrap_or(Value::Null),
    };
    let Some(items) = list.as_array() else {
        return Err(CoreError::domain("ci.bad_answer", "unexpected answer"));
    };
    Ok(items
        .iter()
        .take(500)
        .map(|j| match provider {
            CiProvider::Github => {
                let started = time(j, "started_at");
                let done = time(j, "completed_at");
                CiJob {
                    id: s(j, "id"),
                    name: s(j, "name"),
                    stage: None,
                    status: github_status(&s(j, "status"), &s(j, "conclusion")),
                    started_at: started,
                    duration_secs: match (started, done) {
                        (Some(a), Some(b)) if b >= a => Some(b - a),
                        _ => None,
                    },
                    url: s(j, "html_url"),
                    steps: j
                        .get("steps")
                        .and_then(Value::as_array)
                        .map(|st| {
                            st.iter()
                                .map(|x| CiStep {
                                    name: s(x, "name"),
                                    status: github_status(&s(x, "status"), &s(x, "conclusion")),
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                }
            }
            CiProvider::Gitlab => CiJob {
                id: s(j, "id"),
                name: s(j, "name"),
                stage: Some(s(j, "stage")).filter(|x| !x.is_empty()),
                status: gitlab_status(&s(j, "status")),
                started_at: time(j, "started_at"),
                duration_secs: j.get("duration").and_then(Value::as_f64).map(|d| d as i64),
                url: s(j, "web_url"),
                steps: Vec::new(),
            },
            CiProvider::Jenkins => {
                let name = s(j, "name");
                CiJob {
                    id: s(j, "id"),
                    stage: Some(name.clone()),
                    name,
                    status: jenkins_status(&s(j, "status")),
                    started_at: j
                        .get("startTimeMillis")
                        .and_then(Value::as_i64)
                        .map(|ms| ms / 1000),
                    duration_secs: j
                        .get("durationMillis")
                        .and_then(Value::as_i64)
                        .map(|ms| ms / 1000),
                    url: String::new(),
                    steps: Vec::new(),
                }
            }
        })
        .collect())
}

/// What the remote URL says about the CI (github.com, a GitLab host).
pub fn suggest(remote_url: &str) -> Option<CiConfig> {
    let u = remote_url.trim();
    let (host, path) = if let Some(rest) = u.split_once("://").map(|(_, r)| r) {
        let rest = rest.rsplit_once('@').map_or(rest, |(_, r)| r);
        let (host, path) = rest.split_once('/')?;
        (host.split(':').next()?.to_owned(), path.to_owned())
    } else if let Some((left, path)) = u.split_once(':') {
        // scp-like: git@host:owner/repo.git
        (
            left.rsplit_once('@').map_or(left, |(_, h)| h).to_owned(),
            path.to_owned(),
        )
    } else {
        return None;
    };
    let path = path
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .to_owned();
    let host = host.to_ascii_lowercase();
    let (provider, base_url) = if host == "github.com" {
        (CiProvider::Github, "https://api.github.com".to_owned())
    } else if host.contains("gitlab") {
        (CiProvider::Gitlab, format!("https://{host}"))
    } else {
        return None;
    };
    check_project(provider, &path).ok()?;
    check_base_url(&base_url).ok()?;
    Some(CiConfig {
        id: String::new(),
        provider,
        base_url,
        project: path,
        has_token: false,
    })
}

// ---- store ------------------------------------------------------------------------------

type Configs = BTreeMap<String, BTreeMap<String, CiConfig>>;

fn store_path(data_dir: &Path) -> PathBuf {
    jsonstore::file(data_dir, "ci-config.json")
}

fn secret_key(id: &str) -> String {
    format!("ci-token:{id}")
}

// ---- engine -----------------------------------------------------------------------------

impl Core {
    async fn ci_profile(&self, session_id: &str) -> CoreResult<String> {
        Ok(self
            .remote()
            .target(self.sessions(), session_id)
            .await?
            .profile_id)
    }

    async fn ci_config(&self, session_id: &str, repo: &str) -> CoreResult<Option<CiConfig>> {
        let profile = self.ci_profile(session_id).await?;
        let all: Configs = jsonstore::load(store_path(&self.paths().data_dir)).await?;
        Ok(all.get(&profile).and_then(|m| m.get(repo)).cloned())
    }

    pub async fn ci_settings(
        &self,
        session_id: &str,
        repo: &str,
        remote_url: Option<String>,
    ) -> CoreResult<CiSettings> {
        super::check_repo(repo)?;
        let config = self.ci_config(session_id, repo).await?;
        let suggestion = if config.is_none() {
            remote_url.as_deref().and_then(suggest)
        } else {
            None
        };
        Ok(CiSettings { config, suggestion })
    }

    pub async fn ci_config_save(
        &self,
        session_id: &str,
        repo: String,
        input: CiConfigInput,
    ) -> CoreResult<CiConfig> {
        super::check_repo(&repo)?;
        let base_url = input.base_url.trim().trim_end_matches('/').to_owned();
        let project = input.project.trim().trim_matches('/').to_owned();
        check_base_url(&base_url)?;
        check_project(input.provider, &project)?;
        if let Some(t) = &input.token
            && (t.len() > 4096 || t.chars().any(char::is_control))
        {
            return Err(CoreError::invalid(
                "token",
                "too long or contains control characters",
            ));
        }
        let profile = self.ci_profile(session_id).await?;
        let existing = self.ci_config(session_id, &repo).await?;
        let id = existing
            .as_ref()
            .map_or_else(|| uuid::Uuid::new_v4().to_string(), |c| c.id.clone());
        let mut has_token = existing.as_ref().is_some_and(|c| c.has_token);
        if let Some(token) = input.token {
            let secrets = self.secret_store();
            let key = secret_key(&id);
            let token = token.trim().to_owned();
            if token.is_empty() {
                tokio::task::spawn_blocking(move || secrets.delete(&key))
                    .await
                    .map_err(|e| CoreError::Internal(e.to_string()))?
                    .map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
                has_token = false;
            } else {
                let secret = SecretString::new(token);
                tokio::task::spawn_blocking(move || secrets.set(&key, &secret))
                    .await
                    .map_err(|e| CoreError::Internal(e.to_string()))?
                    .map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
                has_token = true;
            }
        }
        let config = CiConfig {
            id,
            provider: input.provider,
            base_url,
            project,
            has_token,
        };
        let saved = config.clone();
        jsonstore::update(
            store_path(&self.paths().data_dir),
            move |all: &mut Configs| {
                all.entry(profile).or_default().insert(repo, saved);
                Ok(())
            },
        )
        .await?;
        Ok(config)
    }

    pub async fn ci_config_delete(&self, session_id: &str, repo: String) -> CoreResult<()> {
        let profile = self.ci_profile(session_id).await?;
        let removed = jsonstore::update(
            store_path(&self.paths().data_dir),
            move |all: &mut Configs| {
                let r = all.get_mut(&profile).and_then(|m| m.remove(&repo));
                if all.get(&profile).is_some_and(BTreeMap::is_empty) {
                    all.remove(&profile);
                }
                Ok(r)
            },
        )
        .await?;
        if let Some(c) = removed {
            let secrets = self.secret_store();
            let key = secret_key(&c.id);
            let _ = tokio::task::spawn_blocking(move || secrets.delete(&key)).await;
        }
        Ok(())
    }

    async fn ci_get(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        config: &CiConfig,
        url: &str,
        log: bool,
    ) -> CoreResult<CommandOutput> {
        let token = if config.has_token {
            let secrets = self.secret_store();
            let key = secret_key(&config.id);
            tokio::task::spawn_blocking(move || secrets.get(&key))
                .await
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .map_err(|e| CoreError::domain(e.code(), e.to_string()))?
        } else {
            None
        };
        let headers = headers(config.provider, token.as_ref().map(SecretString::expose));
        self.remote()
            .run(
                self.sessions(),
                session_id,
                def,
                curl_script(url, log)?,
                RunOptions {
                    stdin: Some(crate::remote::StdinInput::text(headers)),
                    ..RunOptions::default()
                },
            )
            .await
    }

    async fn ci_required(&self, session_id: &str, repo: &str) -> CoreResult<CiConfig> {
        super::check_repo(repo)?;
        self.ci_config(session_id, repo).await?.ok_or_else(|| {
            CoreError::domain(
                "ci.not_configured",
                "CI/CD is not set up for this repository",
            )
        })
    }

    pub async fn ci_pipelines(&self, session_id: &str, repo: &str) -> CoreResult<Vec<CiPipeline>> {
        let c = self.ci_required(session_id, repo).await?;
        let out = self
            .ci_get(session_id, &CI_PIPELINES, &c, &pipelines_url(&c), false)
            .await?;
        let (_, body) = http_body(&out)?;
        parse_pipelines(c.provider, body)
    }

    pub async fn ci_jobs(
        &self,
        session_id: &str,
        repo: &str,
        pipeline: &str,
    ) -> CoreResult<Vec<CiJob>> {
        check_id(pipeline)?;
        let c = self.ci_required(session_id, repo).await?;
        let out = self
            .ci_get(session_id, &CI_JOBS, &c, &jobs_url(&c, pipeline), false)
            .await?;
        match http_body(&out) {
            Ok((_, body)) => parse_jobs(c.provider, body),
            // Jenkins without the Pipeline Stage View plugin: no stages.
            Err(e) if c.provider == CiProvider::Jenkins && e.code() == "ci.not_found" => {
                Ok(Vec::new())
            }
            Err(e) => Err(e),
        }
    }

    pub async fn ci_log(
        &self,
        session_id: &str,
        repo: &str,
        pipeline: &str,
        job: &str,
    ) -> CoreResult<CiLog> {
        check_id(pipeline)?;
        let c = self.ci_required(session_id, repo).await?;
        if c.provider != CiProvider::Jenkins {
            check_id(job)?;
        }
        let out = self
            .ci_get(session_id, &CI_LOG, &c, &log_url(&c, pipeline, job), true)
            .await?;
        let (_, body) = http_body(&out)?;
        let mut cut = body.len().saturating_sub(LOG_KEEP);
        while !body.is_char_boundary(cut) {
            cut += 1;
        }
        Ok(CiLog {
            text: body[cut..].to_owned(),
            truncated: cut > 0 || out.truncated || body.len() >= 7_900_000,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn out(stdout: &str) -> CommandOutput {
        CommandOutput {
            stdout: stdout.into(),
            stderr: String::new(),
            exit_code: Some(0),
            truncated: false,
            duration_ms: 0,
        }
    }

    #[test]
    fn urls_and_validation() {
        assert!(check_base_url("https://gitlab.example.com").is_ok());
        assert!(check_base_url("http://jenkins.lan:8080/ci").is_ok());
        for bad in [
            "ftp://x",
            "https://user:pw@host",
            "https://host/?a=b",
            "https://host/a b",
            "https://",
            "file:///etc/passwd",
            "https://-x",
            "https://h/$(id)",
        ] {
            assert!(check_base_url(bad).is_err(), "{bad}");
        }
        assert!(check_project(CiProvider::Github, "owner/repo.js").is_ok());
        assert!(check_project(CiProvider::Github, "a/b/c").is_err());
        assert!(check_project(CiProvider::Gitlab, "group/sub/repo").is_ok());
        assert!(check_project(CiProvider::Gitlab, "a/../b").is_err());
        assert!(check_project(CiProvider::Jenkins, "folder/job name").is_err());
        assert!(check_id("123").is_ok() && check_id("1;2").is_err() && check_id("").is_err());
        let gl = CiConfig {
            id: "x".into(),
            provider: CiProvider::Gitlab,
            base_url: "https://gitlab.example.com/".into(),
            project: "group/sub/repo".into(),
            has_token: true,
        };
        assert_eq!(
            pipelines_url(&gl),
            "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Frepo/pipelines?per_page=30"
        );
        assert_eq!(
            log_url(&gl, "1", "42"),
            "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Frepo/jobs/42/trace"
        );
        let jk = CiConfig {
            provider: CiProvider::Jenkins,
            base_url: "https://ci.lan".into(),
            project: "team/app".into(),
            ..gl
        };
        assert_eq!(
            jobs_url(&jk, "7"),
            "https://ci.lan/job/team/job/app/7/wfapi/describe"
        );
        assert_eq!(
            log_url(&jk, "7", ""),
            "https://ci.lan/job/team/job/app/7/consoleText"
        );
    }

    #[test]
    fn tokens_stay_in_headers_on_stdin() {
        let s = curl_script(
            "https://api.github.com/repos/a/b/actions/runs?per_page=30",
            false,
        )
        .unwrap();
        let line = s
            .command_line(crate::remote::shell::SudoWrap::None)
            .unwrap();
        assert!(
            line.contains("-H @-")
                && line.contains("--proto =https,http")
                && line.contains("--globoff")
        );
        assert!(
            s.body()
                .contains("--url 'https://api.github.com/repos/a/b/actions/runs?per_page=30'")
        );
        let h = headers(CiProvider::Github, Some("ghp_x"));
        assert!(h.contains("Authorization: Bearer ghp_x\n"));
        assert_eq!(
            headers(CiProvider::Gitlab, Some("t")).lines().next(),
            Some("PRIVATE-TOKEN: t")
        );
        assert!(headers(CiProvider::Jenkins, Some("user:tok")).contains("Basic dXNlcjp0b2s="));
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(base64(b"abc"), "YWJj");
    }

    #[test]
    fn times_parse() {
        assert_eq!(rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(rfc3339("2024-05-01T10:20:30Z"), Some(1_714_558_830));
        assert_eq!(
            rfc3339("2024-05-01T13:20:30.123+03:00"),
            Some(1_714_558_830)
        );
        assert_eq!(rfc3339("nope"), None);
    }

    #[test]
    fn http_status_maps_to_codes() {
        let ok = out("{\"a\":1}\n@@jt:http 200\n");
        let (code, body) = http_body(&ok).unwrap();
        assert_eq!((code, body), (200, "{\"a\":1}"));
        let e = http_body(&out("{\"message\":\"Bad credentials\"}\n@@jt:http 401\n")).unwrap_err();
        assert_eq!(e.code(), "ci.unauthorized");
        assert!(e.to_string().contains("Bad credentials"));
        assert_eq!(
            http_body(&out("x\n@@jt:http 404\n")).unwrap_err().code(),
            "ci.not_found"
        );
        assert_eq!(
            http_body(&out("x\n@@jt:http 502\n")).unwrap_err().code(),
            "ci.http_error"
        );
        let mut o = out("\n@@jt:http 000\n");
        o.stderr = "curl: (6) Could not resolve host: x".into();
        assert_eq!(http_body(&o).unwrap_err().code(), "ci.unreachable");
        let mut o = out("");
        o.exit_code = Some(127);
        assert_eq!(http_body(&o).unwrap_err().code(), "ci.no_curl");
    }

    // Shapes as documented by the providers (GitHub REST 2022-11-28,
    // GitLab API v4, Jenkins remote access API + Pipeline Stage View).
    #[test]
    fn github_runs_and_jobs_parse() {
        let runs = r#"{"total_count":2,"workflow_runs":[
          {"id":30433642,"name":"Build","display_title":"Fix tests","run_number":562,"head_branch":"main","head_sha":"acb5820ced9479c074f688cc328bf03f341a511d","status":"completed","conclusion":"failure","created_at":"2024-05-01T10:00:00Z","run_started_at":"2024-05-01T10:00:05Z","updated_at":"2024-05-01T10:03:05Z","html_url":"https://github.com/o/r/actions/runs/30433642"},
          {"id":30433643,"name":"Build","display_title":"","run_number":563,"head_branch":"dev","head_sha":"b","status":"in_progress","conclusion":null,"created_at":"2024-05-01T11:00:00Z","updated_at":"2024-05-01T11:01:00Z","html_url":""}]}"#;
        let p = parse_pipelines(CiProvider::Github, runs).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].status, CiStatus::Failed);
        assert_eq!(p[0].number.as_deref(), Some("562"));
        assert_eq!(p[0].duration_secs, Some(180));
        assert_eq!(p[0].name, "Build: Fix tests");
        assert_eq!(p[1].status, CiStatus::Running);
        assert_eq!(p[1].duration_secs, None);
        let jobs = r#"{"total_count":1,"jobs":[{"id":399444496,"name":"test","status":"completed","conclusion":"success","started_at":"2024-05-01T10:00:10Z","completed_at":"2024-05-01T10:01:10Z","html_url":"u",
          "steps":[{"name":"Set up job","status":"completed","conclusion":"success","number":1},{"name":"Run tests","status":"completed","conclusion":"skipped","number":2}]}]}"#;
        let j = parse_jobs(CiProvider::Github, jobs).unwrap();
        assert_eq!(j[0].duration_secs, Some(60));
        assert_eq!(j[0].steps.len(), 2);
        assert_eq!(j[0].steps[1].status, CiStatus::Skipped);
    }

    #[test]
    fn gitlab_pipelines_and_jobs_parse() {
        let p = parse_pipelines(
            CiProvider::Gitlab,
            r#"[{"id":47,"iid":12,"project_id":1,"status":"pending","source":"push","ref":"new-pipeline","sha":"a91957a858320c0e17f3a0eca7cfacbff50ea29a","web_url":"https://example.com/foo/bar/pipelines/47","created_at":"2016-08-11T11:28:34.085Z","updated_at":"2016-08-11T11:32:35.169Z"},
                {"id":48,"iid":13,"status":"success","ref":"main","sha":"e","web_url":"","created_at":"2016-08-12T10:06:15.000Z","updated_at":"2016-08-12T10:09:43.000Z"}]"#,
        )
        .unwrap();
        assert_eq!(p[0].status, CiStatus::Pending);
        assert_eq!(p[0].number.as_deref(), Some("12"));
        assert_eq!(p[1].duration_secs, Some(208));
        let j = parse_jobs(
            CiProvider::Gitlab,
            r#"[{"id":6,"name":"rspec:other","stage":"test","status":"failed","started_at":"2015-12-24T17:54:24.729Z","duration":0.465,"web_url":"https://example.com/foo/bar/-/jobs/6"},
                {"id":7,"name":"deploy","stage":"deploy","status":"manual","started_at":null,"duration":null,"web_url":""}]"#,
        )
        .unwrap();
        assert_eq!(j[0].stage.as_deref(), Some("test"));
        assert_eq!(j[0].status, CiStatus::Failed);
        assert_eq!(j[1].status, CiStatus::Manual);
        assert_eq!(j[1].started_at, None);
    }

    #[test]
    fn jenkins_builds_and_stages_parse() {
        let p = parse_pipelines(
            CiProvider::Jenkins,
            r##"{"_class":"org.jenkinsci.plugins.workflow.job.WorkflowJob","builds":[
              {"_class":"org.jenkinsci.plugins.workflow.job.WorkflowRun","building":true,"displayName":"#15","duration":0,"number":15,"result":null,"timestamp":1714558830000,"url":"https://ci/job/app/15/"},
              {"building":false,"displayName":"#14","duration":65000,"number":14,"result":"UNSTABLE","timestamp":1714550000000,"url":"https://ci/job/app/14/"}]}"##,
        )
        .unwrap();
        assert_eq!(p[0].status, CiStatus::Running);
        assert_eq!(p[0].duration_secs, None);
        assert_eq!(p[1].status, CiStatus::Failed);
        assert_eq!(p[1].duration_secs, Some(65));
        assert_eq!(p[1].started_at, Some(1_714_550_000));
        let j = parse_jobs(
            CiProvider::Jenkins,
            r##"{"id":"14","name":"#14","status":"UNSTABLE","stages":[{"id":"6","name":"Build","status":"SUCCESS","startTimeMillis":1714550001000,"durationMillis":30000},{"id":"12","name":"Test","status":"UNSTABLE","startTimeMillis":1714550031000,"durationMillis":34000}]}"##,
        )
        .unwrap();
        assert_eq!(j.len(), 2);
        assert_eq!(j[1].stage.as_deref(), Some("Test"));
        assert_eq!(j[1].duration_secs, Some(34));
    }

    #[test]
    fn bad_answers_are_errors_not_panics() {
        for p in [CiProvider::Github, CiProvider::Gitlab, CiProvider::Jenkins] {
            assert!(parse_pipelines(p, "<html>").is_err());
            assert!(parse_pipelines(p, "{\"x\":1}").is_err() || p == CiProvider::Gitlab);
            assert!(parse_jobs(p, "").is_err());
        }
    }

    /// `JT_CI_LIVE=1`: the real script through the local `sh`/`curl`
    /// against GitHub's public API (no token).
    #[test]
    #[ignore = "network (JT_CI_LIVE=1)"]
    fn live_github_public_repository() {
        if std::env::var("JT_CI_LIVE").ok().as_deref() != Some("1") {
            return;
        }
        use std::io::Write;
        let c = CiConfig {
            id: String::new(),
            provider: CiProvider::Github,
            base_url: "https://api.github.com".into(),
            project: "rust-lang/rustlings".into(),
            has_token: false,
        };
        let run = |url: &str, log: bool| {
            let line = curl_script(url, log)
                .unwrap()
                .command_line(crate::remote::shell::SudoWrap::None)
                .unwrap();
            let mut child = std::process::Command::new("sh")
                .arg("-c")
                .arg(&line)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(headers(c.provider, None).as_bytes())
                .unwrap();
            let o = child.wait_with_output().unwrap();
            CommandOutput {
                stdout: String::from_utf8_lossy(&o.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&o.stderr).into_owned(),
                exit_code: o.status.code().and_then(|c| u32::try_from(c).ok()),
                truncated: false,
                duration_ms: 0,
            }
        };
        let o = run(&pipelines_url(&c), false);
        let (_, body) = http_body(&o).unwrap();
        let p = parse_pipelines(c.provider, body).unwrap();
        assert!(!p.is_empty());
        let o = run(&jobs_url(&c, &p[0].id), false);
        let (_, body) = http_body(&o).unwrap();
        let j = parse_jobs(c.provider, body).unwrap();
        assert!(!j.is_empty());
        // Logs need a token even for public repositories.
        let o = run(&log_url(&c, &p[0].id, &j[0].id), true);
        let e = http_body(&o).unwrap_err();
        assert!(
            matches!(e.code(), "ci.unauthorized" | "ci.not_found"),
            "{e}"
        );
    }

    #[test]
    fn remotes_suggest_a_provider() {
        let g = suggest("git@github.com:owner/repo.git").unwrap();
        assert_eq!(
            (g.provider, g.project.as_str()),
            (CiProvider::Github, "owner/repo")
        );
        assert_eq!(g.base_url, "https://api.github.com");
        let g = suggest("https://***@github.com/owner/repo").unwrap();
        assert_eq!(g.project, "owner/repo");
        let l = suggest("ssh://git@gitlab.example.com:2222/group/sub/app.git").unwrap();
        assert_eq!(l.provider, CiProvider::Gitlab);
        assert_eq!(l.base_url, "https://gitlab.example.com");
        assert_eq!(l.project, "group/sub/app");
        assert!(suggest("/srv/git/app.git").is_none());
        assert!(suggest("https://bitbucket.org/a/b").is_none());
    }
}
