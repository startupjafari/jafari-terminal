//! Audit Logger: one JSON line per action the GUI ran on a server (not for
//! reads). Metadata only — who, where, which registry command, the preview
//! of the command line with secrets scrubbed, the outcome. Never the output,
//! never a sudo password (it travels on stdin and is not part of the
//! preview). The file rotates at [`MAX_BYTES`] to one `.1` generation.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{CoreError, CoreResult};

pub const MAX_BYTES: u64 = 1024 * 1024;
/// Longest preview kept (a long path list is cut, not stored whole).
const PREVIEW_MAX: usize = 500;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AuditEntry {
    #[ts(type = "number")]
    pub at: i64,
    /// `user@host:port` of the server.
    pub target: String,
    /// The profile's environment (`production` …), empty when unset.
    pub environment: String,
    /// Registry id (`files.delete`, `service.restart` …).
    pub command: String,
    /// The command line as previewed to the user, scrubbed.
    pub preview: String,
    pub sudo: bool,
    /// `ok`, `failed`, `cancelled`, `refused`.
    pub outcome: String,
    pub exit_code: Option<u32>,
    pub duration_ms: u32,
}

#[derive(Clone, Debug)]
pub struct AuditLog {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
    /// Team mode: actions on team servers are also reported to the space.
    team: Option<crate::team::TeamService>,
}

impl AuditLog {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Arc::default(),
            team: None,
        }
    }

    pub(crate) fn with_team(mut self, team: crate::team::TeamService) -> Self {
        self.team = Some(team);
        self
    }

    /// Writes an action to the local audit log. When it ran on a server of
    /// the team catalog (`profile_id` says so, never the address), the same
    /// scrubbed entry is queued for the space's audit log; an action on a
    /// personal server stays on this machine (threat T18).
    pub async fn record(&self, profile_id: &str, entry: AuditEntry) -> CoreResult<()> {
        let entry = Self::sanitize(entry);
        let written = self.append(entry.clone()).await;
        if let Some(team) = &self.team {
            team.report_action(profile_id, &entry).await;
        }
        written
    }

    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// Prepares an entry for writing: preview scrubbed and bounded.
    pub fn sanitize(mut entry: AuditEntry) -> AuditEntry {
        let mut p = crate::logging::redact(&entry.preview).into_owned();
        if p.len() > PREVIEW_MAX {
            let mut cut = PREVIEW_MAX;
            while !p.is_char_boundary(cut) {
                cut -= 1;
            }
            p.truncate(cut);
            p.push('…');
        }
        entry.preview = p;
        entry
    }

    /// Appends (blocking file I/O off the async workers).
    pub async fn append(&self, entry: AuditEntry) -> CoreResult<()> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || this.append_blocking(&Self::sanitize(entry)))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
    }

    fn append_blocking(&self, entry: &AuditEntry) -> CoreResult<()> {
        let _g = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        if std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0) >= MAX_BYTES {
            let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        }
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .map_err(io)?;
        let line = serde_json::to_string(entry).map_err(|e| CoreError::Internal(e.to_string()))?;
        writeln!(f, "{line}").map_err(io)
    }

    /// The newest `limit` entries, newest first (both generations).
    pub async fn recent(&self, limit: usize) -> CoreResult<Vec<AuditEntry>> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let _g = this.lock.lock().unwrap_or_else(|p| p.into_inner());
            let mut all = Vec::new();
            for p in [this.path.with_extension("log.1"), this.path.clone()] {
                let Ok(f) = std::fs::File::open(&p) else {
                    continue;
                };
                // A damaged line (crash mid-write) is skipped, not fatal.
                all.extend(
                    std::io::BufReader::new(f)
                        .lines()
                        .map_while(Result::ok)
                        .filter_map(|l| serde_json::from_str::<AuditEntry>(&l).ok()),
                );
            }
            all.reverse();
            all.truncate(limit);
            Ok(all)
        })
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))?
    }
}

fn io(e: std::io::Error) -> CoreError {
    CoreError::domain("audit.io", e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(n: u32) -> AuditEntry {
        AuditEntry {
            at: i64::from(n),
            target: "deploy@web-01:22".into(),
            environment: "production".into(),
            command: "service.restart".into(),
            preview: format!("systemctl restart app{n}.service"),
            sudo: true,
            outcome: "ok".into(),
            exit_code: Some(0),
            duration_ms: 12,
        }
    }

    #[tokio::test]
    async fn appends_and_reads_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let log = AuditLog::new(dir.path().join("audit.log"));
        for n in 0..5 {
            log.append(entry(n)).await.unwrap();
        }
        let r = log.recent(3).await.unwrap();
        assert_eq!(r.iter().map(|e| e.at).collect::<Vec<_>>(), [4, 3, 2]);
    }

    #[tokio::test]
    async fn secrets_in_a_preview_are_scrubbed_and_long_ones_cut() {
        let dir = tempfile::tempdir().unwrap();
        let log = AuditLog::new(dir.path().join("audit.log"));
        let mut e = entry(1);
        e.preview = "mysql --password=hunter2 && curl -d token=abc.def.ghi https://x".into();
        log.append(e).await.unwrap();
        let mut long = entry(2);
        long.preview = "я".repeat(2000);
        log.append(long).await.unwrap();
        let text = std::fs::read_to_string(log.path()).unwrap();
        assert!(!text.contains("hunter2"), "{text}");
        assert!(!text.contains("abc.def.ghi"), "{text}");
        let r = log.recent(1).await.unwrap();
        assert!(r[0].preview.chars().count() <= PREVIEW_MAX + 1);
    }

    #[tokio::test]
    async fn damaged_lines_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let log = AuditLog::new(dir.path().join("audit.log"));
        log.append(entry(1)).await.unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(log.path())
            .unwrap()
            .write_all(b"{\"at\":2,\"tar")
            .unwrap();
        assert_eq!(log.recent(10).await.unwrap().len(), 1);
    }
}
