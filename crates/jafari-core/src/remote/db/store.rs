//! Saved database connections per SSH profile and the query history per
//! connection, as small JSON files (`<data>/server-tools/db-*.json`, see
//! [`crate::remote::jsonstore`]). Passwords are never here: they live in
//! the secret store under [`secret_key`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::DbConnection;
use crate::remote::jsonstore;
use crate::{CoreError, CoreResult};

type Connections = BTreeMap<String, Vec<DbConnection>>;
type History = BTreeMap<String, Vec<DbHistoryEntry>>;

/// Most connections kept per server, history entries per connection.
const MAX_CONNECTIONS: usize = 100;
pub const MAX_HISTORY: usize = 200;
/// Longest query text kept in the history.
const MAX_HISTORY_TEXT: usize = 16 * 1024;

/// One query the user ran (secrets masked before it gets here).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbHistoryEntry {
    #[ts(type = "number")]
    pub at: i64,
    pub text: String,
    pub ok: bool,
    pub write: bool,
    pub duration_ms: u32,
    /// Rows returned by the last statement with rows.
    pub rows: Option<u32>,
}

/// Key of a connection's password in the secret store.
pub fn secret_key(connection_id: &str) -> String {
    format!("db-connection:{connection_id}")
}

fn connections_path(data_dir: &Path) -> PathBuf {
    jsonstore::file(data_dir, "db-connections.json")
}

fn history_path(data_dir: &Path) -> PathBuf {
    jsonstore::file(data_dir, "db-history.json")
}

pub async fn list(data_dir: PathBuf, profile_id: String) -> CoreResult<Vec<DbConnection>> {
    let all: Connections = jsonstore::load(connections_path(&data_dir)).await?;
    Ok(all.get(&profile_id).cloned().unwrap_or_default())
}

pub async fn get(data_dir: PathBuf, profile_id: String, id: &str) -> CoreResult<DbConnection> {
    list(data_dir, profile_id)
        .await?
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| CoreError::NotFound(format!("database connection {id}")))
}

/// Inserts or replaces (by id).
pub async fn save(data_dir: PathBuf, profile_id: String, conn: DbConnection) -> CoreResult<()> {
    jsonstore::update(connections_path(&data_dir), move |all: &mut Connections| {
        let list = all.entry(profile_id).or_default();
        if let Some(c) = list.iter_mut().find(|c| c.id == conn.id) {
            *c = conn;
        } else {
            if list.len() >= MAX_CONNECTIONS {
                return Err(CoreError::invalid(
                    "connection",
                    "too many saved connections",
                ));
            }
            list.push(conn);
        }
        Ok(())
    })
    .await
}

pub async fn remove(data_dir: PathBuf, profile_id: String, id: String) -> CoreResult<()> {
    let hid = id.clone();
    jsonstore::update(connections_path(&data_dir), move |all: &mut Connections| {
        let list = all.entry(profile_id.clone()).or_default();
        list.retain(|c| c.id != id);
        if list.is_empty() {
            all.remove(&profile_id);
        }
        Ok(())
    })
    .await?;
    clear_history(data_dir, hid).await
}

pub async fn history(data_dir: PathBuf, connection_id: String) -> CoreResult<Vec<DbHistoryEntry>> {
    let all: History = jsonstore::load(history_path(&data_dir)).await?;
    Ok(all.get(&connection_id).cloned().unwrap_or_default())
}

/// Newest first; the same text run again moves to the top.
pub async fn push_history(
    data_dir: PathBuf,
    connection_id: String,
    mut entry: DbHistoryEntry,
) -> CoreResult<()> {
    if entry.text.len() > MAX_HISTORY_TEXT {
        let mut cut = MAX_HISTORY_TEXT;
        while !entry.text.is_char_boundary(cut) {
            cut -= 1;
        }
        entry.text.truncate(cut);
    }
    jsonstore::update(history_path(&data_dir), move |all: &mut History| {
        let list = all.entry(connection_id).or_default();
        list.retain(|e| e.text != entry.text);
        list.insert(0, entry);
        list.truncate(MAX_HISTORY);
        Ok(())
    })
    .await
}

pub async fn clear_history(data_dir: PathBuf, connection_id: String) -> CoreResult<()> {
    jsonstore::update(history_path(&data_dir), move |all: &mut History| {
        all.remove(&connection_id);
        Ok(())
    })
    .await
}
