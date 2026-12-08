//! Runbooks and the run history on disk: `<data>/server-tools/runbooks.json`
//! and `automation-runs.json` (MODERNIZATION_PLAN §3: no SQLite migration —
//! a v7 schema would lock older builds out of the whole database).
//!
//! Entries are kept as raw JSON and parsed one by one: a runbook written by
//! a newer build (a step kind this one does not know) is not listed, but it
//! survives this build's writes instead of being dropped with the file.
//! Nothing secret is ever written: no step field holds one, sudo passwords
//! live in memory for one run, and server messages are redacted.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

use super::{RunInfo, Runbook, RunbookInput};
use crate::remote::jsonstore;
use crate::{CoreError, CoreResult};

pub const MAX_RUNBOOKS: usize = 500;
/// Runs kept in the history (newest first).
pub const MAX_RUNS: usize = 200;
/// Characters of a step's server message kept in the history.
pub const HISTORY_MESSAGE: usize = 500;

#[derive(Default, Serialize, Deserialize)]
struct Book {
    #[serde(default)]
    runbooks: Vec<Json>,
}

#[derive(Default, Serialize, Deserialize)]
struct History {
    #[serde(default)]
    runs: Vec<Json>,
}

fn book_path(data_dir: &Path) -> PathBuf {
    jsonstore::file(data_dir, "runbooks.json")
}

fn history_path(data_dir: &Path) -> PathBuf {
    jsonstore::file(data_dir, "automation-runs.json")
}

fn id_of(v: &Json) -> Option<&str> {
    v.get("id").and_then(Json::as_str)
}

fn parse<T: serde::de::DeserializeOwned>(v: &Json) -> Option<T> {
    match serde_json::from_value(v.clone()) {
        Ok(x) => Some(x),
        Err(e) => {
            tracing::warn!(id = ?id_of(v), error = %e, "automation entry from another version, kept as is");
            None
        }
    }
}

fn to_json<T: Serialize>(v: &T) -> CoreResult<Json> {
    serde_json::to_value(v).map_err(|e| CoreError::Internal(e.to_string()))
}

/// Every runbook this build understands, by name.
pub async fn list(data_dir: PathBuf) -> CoreResult<Vec<Runbook>> {
    let book: Book = jsonstore::load(book_path(&data_dir)).await?;
    let mut out: Vec<Runbook> = book.runbooks.iter().filter_map(parse).collect();
    out.sort_by_key(|r| r.name.to_lowercase());
    Ok(out)
}

pub async fn get(data_dir: PathBuf, id: String) -> CoreResult<Runbook> {
    list(data_dir)
        .await?
        .into_iter()
        .find(|r| r.id == id)
        .ok_or_else(|| CoreError::NotFound(format!("runbook {id}")))
}

/// Creates (`id` none) or replaces a runbook; `input` is already validated.
pub async fn save(
    data_dir: PathBuf,
    id: Option<String>,
    input: RunbookInput,
    now: i64,
) -> CoreResult<Runbook> {
    jsonstore::update(book_path(&data_dir), move |book: &mut Book| {
        let taken = book.runbooks.iter().any(|v| {
            id_of(v) != id.as_deref()
                && v.get("name")
                    .and_then(Json::as_str)
                    .is_some_and(|n| n.to_lowercase() == input.name.to_lowercase())
        });
        if taken {
            return Err(CoreError::domain(
                "automation.name_taken",
                "a runbook with this name already exists",
            ));
        }
        let existing = id
            .as_deref()
            .and_then(|id| book.runbooks.iter().position(|v| id_of(v) == Some(id)));
        if id.is_some() && existing.is_none() {
            return Err(CoreError::NotFound("runbook".into()));
        }
        let created_at = existing
            .and_then(|i| book.runbooks[i].get("createdAt").and_then(Json::as_i64))
            .unwrap_or(now);
        let rb = Runbook {
            id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name: input.name,
            description: input.description,
            params: input.params,
            steps: input.steps,
            parallel: input.parallel,
            created_at,
            updated_at: now,
        };
        let v = to_json(&rb)?;
        match existing {
            Some(i) => book.runbooks[i] = v,
            None => {
                if book.runbooks.len() >= MAX_RUNBOOKS {
                    return Err(CoreError::domain(
                        "automation.too_many",
                        "too many runbooks",
                    ));
                }
                book.runbooks.push(v);
            }
        }
        Ok(rb)
    })
    .await
}

pub async fn delete(data_dir: PathBuf, id: String) -> CoreResult<bool> {
    jsonstore::update(book_path(&data_dir), move |book: &mut Book| {
        let before = book.runbooks.len();
        book.runbooks.retain(|v| id_of(v) != Some(id.as_str()));
        Ok(book.runbooks.len() != before)
    })
    .await
}

/// What the history keeps of a finished run: server messages redacted
/// (a token a command printed must not stay on disk) and shortened.
pub fn for_history(mut run: RunInfo) -> RunInfo {
    for t in &mut run.targets {
        for s in &mut t.steps {
            let clean = crate::logging::redact(&s.message).into_owned();
            s.message = crate::remote::system::clip(&clean, HISTORY_MESSAGE);
        }
    }
    run
}

pub async fn runs(data_dir: PathBuf) -> CoreResult<Vec<RunInfo>> {
    let h: History = jsonstore::load(history_path(&data_dir)).await?;
    Ok(h.runs.iter().filter_map(parse).collect())
}

pub async fn push_run(data_dir: PathBuf, run: RunInfo) -> CoreResult<()> {
    let v = to_json(&for_history(run))?;
    jsonstore::update(history_path(&data_dir), move |h: &mut History| {
        h.runs.insert(0, v);
        h.runs.truncate(MAX_RUNS);
        Ok(())
    })
    .await
}

pub async fn clear_runs(data_dir: PathBuf) -> CoreResult<()> {
    jsonstore::update(history_path(&data_dir), |h: &mut History| {
        h.runs.clear();
        Ok(())
    })
    .await
}
