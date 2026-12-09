//! Storage engine of Jafari Terminal Core (ADR-0005).
//!
//! * SQLite via `rusqlite` (bundled), WAL, foreign keys, busy timeout so the
//!   Desktop app and the CLI can share one database file.
//! * Versioned migrations (`user_version`); a consistent backup copy is taken
//!   with `VACUUM INTO` before an existing database is migrated.
//! * The API is synchronous on purpose: callers in async code run it through
//!   `spawn_blocking` (see `jafari-core`), never on a Tokio worker directly.
//! * **No secrets are stored here** — profiles only reference secret ids
//!   (ADR-0006).

#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::Connection;

mod error;
pub mod groups;
pub mod history;
// ── st4a: net/http ──
pub mod http_client;
// ── end st4a ──
pub mod known_hosts;
mod migrations;
pub mod profiles;
pub mod settings;
pub mod snippets;
pub mod team;
pub mod tunnels;
mod util;
pub mod workspaces;

pub use error::{StorageError, StorageResult};
pub use groups::{ConnectionGroup, GroupInput};
pub use history::{HistoryEntry, HistoryStatus};
pub use known_hosts::{HostKeyVerdict, KnownHost, PresentedKey};
pub use profiles::{AuthMethod, Environment, SshProfile, SshProfileInput};
pub use settings::{SessionLogSettings, Settings, TerminalRenderer, TerminalSettings, Theme};
// ── s7d ──
pub use settings::{MONITOR_INTERVAL_SECS, MetricThreshold, MonitoringSettings};
// ── end s7d ──
// ── s7b ──
pub use settings::SmartVizSettings;
// ── end s7b ──
pub use snippets::{Snippet, SnippetInput};
pub use team::{TeamOutboxItem, TeamServerRecord, TeamSpace, TeamTrust};
pub use tunnels::{TunnelInput, TunnelProfile, TunnelType};
pub use workspaces::{
    LayoutNode, PaneSpec, ServerView, SplitDirection, TabKind, TabLayout, Workspace,
    WorkspaceLayout,
};

/// Thread-safe handle to the application database.
///
/// Cloning is cheap; all clones share one connection guarded by a mutex.
/// SQLite work here is short (single-user, small tables), so one connection
/// is simpler and safer than a pool.
#[derive(Clone, Debug)]
pub struct Storage {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    conn: Mutex<Connection>,
    path: Option<PathBuf>,
}

/// What happened while opening the database.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenReport {
    pub schema_version_before: u32,
    pub schema_version: u32,
    pub backup: Option<PathBuf>,
}

impl Storage {
    /// Opens (or creates) the database file and migrates it to the latest schema.
    pub fn open(path: &Path) -> StorageResult<(Self, OpenReport)> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(StorageError::Io)?;
        }
        let existed = path.exists();
        let mut conn = Connection::open(path)?;
        configure(&conn, true)?;
        let before = migrations::current_version(&conn)?;
        let backup = if existed && before > 0 && before < migrations::latest_version() {
            Some(backup_before_migration(&conn, path, before)?)
        } else {
            None
        };
        migrations::apply(&mut conn)?;
        let after = migrations::current_version(&conn)?;
        if before != after {
            tracing::info!(from = before, to = after, "database schema migrated");
        }
        let storage = Self {
            inner: Arc::new(Inner {
                conn: Mutex::new(conn),
                path: Some(path.to_path_buf()),
            }),
        };
        Ok((
            storage,
            OpenReport {
                schema_version_before: before,
                schema_version: after,
                backup,
            },
        ))
    }

    /// In-memory database with the full schema — for tests and diagnostics.
    pub fn open_in_memory() -> StorageResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        configure(&conn, false)?;
        migrations::apply(&mut conn)?;
        Ok(Self {
            inner: Arc::new(Inner {
                conn: Mutex::new(conn),
                path: None,
            }),
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.inner.path.as_deref()
    }

    pub fn schema_version(&self) -> StorageResult<u32> {
        migrations::current_version(&self.conn())
    }

    pub fn sqlite_version() -> &'static str {
        rusqlite::version()
    }

    /// Locks the connection. A poisoned mutex only means another thread
    /// panicked mid-call; SQLite itself keeps the data consistent, so recover.
    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.inner
            .conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn configure(conn: &Connection, file: bool) -> StorageResult<()> {
    conn.busy_timeout(Duration::from_secs(5))?;
    if file {
        // WAL lets the CLI read while the Desktop app writes.
        let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            tracing::warn!(mode, "SQLite refused WAL journal mode");
        }
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    Ok(())
}

fn backup_before_migration(conn: &Connection, path: &Path, version: u32) -> StorageResult<PathBuf> {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "jafari-terminal.sqlite".into());
    let backup = path.with_file_name(format!("{file_name}.v{version}.bak"));
    if backup.exists() {
        std::fs::remove_file(&backup).map_err(StorageError::Io)?;
    }
    // VACUUM INTO produces a consistent copy even in WAL mode.
    conn.execute("VACUUM INTO ?1", [backup.to_string_lossy().as_ref()])?;
    tracing::info!(path = %backup.display(), "database backed up before migration");
    Ok(backup)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_file_with_wal_and_foreign_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub/jafari-terminal.sqlite");
        let (storage, report) = Storage::open(&path).unwrap();
        assert_eq!(report.schema_version_before, 0);
        assert_eq!(report.schema_version, migrations::latest_version());
        assert!(report.backup.is_none(), "a fresh database needs no backup");
        let conn = storage.conn();
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk, 1);
    }

    #[test]
    fn reopening_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jafari-terminal.sqlite");
        drop(Storage::open(&path).unwrap());
        let (_, report) = Storage::open(&path).unwrap();
        assert_eq!(report.schema_version_before, report.schema_version);
        assert!(report.backup.is_none());
    }

    #[test]
    fn backs_up_an_older_schema_before_migrating() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jafari-terminal.sqlite");
        {
            // Simulate a database left by an older build: schema v1 only.
            let mut conn = Connection::open(&path).unwrap();
            configure(&conn, true).unwrap();
            migrations::apply_up_to(&mut conn, 1).unwrap();
            conn.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES ('marker', '\"old\"', 0)",
                [],
            )
            .unwrap();
        }
        if migrations::latest_version() == 1 {
            // Nothing newer to migrate to yet; the backup path is exercised once v2 exists.
            return;
        }
        let (_, report) = Storage::open(&path).unwrap();
        assert_eq!(report.schema_version_before, 1);
        let backup = report.backup.expect("backup expected");
        let old = Connection::open(&backup).unwrap();
        let marker: String = old
            .query_row("SELECT value FROM settings WHERE key = 'marker'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(marker, "\"old\"");
        let v: u32 = old
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, 1, "the backup keeps the pre-migration schema");
    }

    /// v5 → v6 on a file with real links: ADD COLUMN must not touch group,
    /// jump or tunnel references (the FK trap of rebuilding a table).
    #[test]
    fn v6_keeps_profile_links_and_defaults_the_environment() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jafari-terminal.sqlite");
        {
            let mut conn = Connection::open(&path).unwrap();
            configure(&conn, true).unwrap();
            migrations::apply_up_to(&mut conn, 5).unwrap();
            conn.execute_batch(
                "INSERT INTO connection_groups (id, name, color, icon, description, sort_order, created_at, updated_at)
                   VALUES ('g1', 'Prod', '#ff0000', 'server', '', 99, 0, 0);
                 INSERT INTO ssh_profiles (id, name, group_id, host, port, username, auth_method, key_path,
                   jump_profile_id, keepalive_secs, keepalive_max, connect_timeout_secs, auto_reconnect,
                   term_type, notes, created_at, updated_at)
                   VALUES ('bastion', 'Bastion', 'g1', 'b.example.com', 22, 'u', 'agent', '', NULL, 30, 3, 15, 1, 'xterm-256color', '', 0, 0),
                          ('web', 'Web', 'g1', 'w.example.com', 22, 'u', 'agent', '', 'bastion', 30, 3, 15, 1, 'xterm-256color', '', 0, 0);
                 INSERT INTO tunnels (id, profile_id, name, kind, bind_host, bind_port, target_host, target_port, auto_start, created_at, updated_at)
                   VALUES ('t1', 'web', 'db', 'local', '127.0.0.1', 5432, 'db', 5432, 0, 0, 0);",
            )
            .unwrap();
        }
        let (s, report) = Storage::open(&path).unwrap();
        assert_eq!(report.schema_version_before, 5);
        assert!(report.backup.is_some());
        let web = s.get_profile("web").unwrap();
        assert_eq!(web.group_id.as_deref(), Some("g1"));
        assert_eq!(web.jump_profile_id.as_deref(), Some("bastion"));
        assert_eq!(web.environment, Environment::None);
        assert_eq!(s.list_tunnels().unwrap().len(), 1);
        // The column takes only known values.
        let mut input = SshProfileInput::new("Web", "w.example.com", "u");
        input.environment = Environment::Production;
        assert_eq!(
            s.update_profile("web", input).unwrap().environment,
            Environment::Production
        );
        assert!(
            s.conn()
                .execute(
                    "UPDATE ssh_profiles SET environment = 'prod' WHERE id = 'web'",
                    []
                )
                .is_err()
        );
    }

    #[test]
    fn concurrent_handles_share_one_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jafari-terminal.sqlite");
        let (a, _) = Storage::open(&path).unwrap();
        // A second process (the CLI) opens the same file.
        let (b, _) = Storage::open(&path).unwrap();
        let created = a
            .create_group(GroupInput {
                name: "Shared".into(),
                color: "#22d3ee".into(),
                icon: "server".into(),
                description: String::new(),
            })
            .unwrap();
        let seen = b.list_groups().unwrap();
        assert!(seen.iter().any(|g| g.id == created.id));
    }
}
