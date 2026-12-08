//! Jafari Terminal Transfer in the core: SFTP browsers bound to SSH sessions, the
//! local side, and the shared transfer queue.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use jafari_sftp::ops::{
    self, CancelFlag, ChmodReport, ChmodScope, CompareResult, CopyLimits, CopyProgress,
    CopyReport, Fs, SearchResult, SyncDirection, SyncItem, SyncOp, TextFile,
};
use jafari_sftp::{
    ConflictPolicy, FileEntry, LocalFs, RemoteFs, SftpError, TransferInfo, TransferQueue,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::events::{CoreEvent, EventBus};
use crate::session::SessionManager;
use crate::{CoreError, CoreResult};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SftpBrowser {
    pub id: String,
    pub session_id: String,
    pub home: String,
}

pub(crate) fn sftp_err(e: SftpError) -> CoreError {
    CoreError::domain(e.code(), e.to_string())
}

/// Which side of a file browser an operation is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum FileSide {
    Local,
    Remote,
}

/// What a sync started: the transfers it queued and what it deleted.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncReport {
    pub queued: Vec<TransferInfo>,
    #[ts(type = "number")]
    pub deleted: u64,
    /// Items that could not be started or deleted, with why.
    pub errors: Vec<String>,
}

#[derive(Debug)]
pub struct Files {
    browsers: Mutex<HashMap<String, (String, RemoteFs)>>,
    queue: TransferQueue,
    /// Long operations (search, compare, recursive chmod) by request id: the
    /// UI cancels them with that id.
    running: Mutex<HashMap<String, CancelFlag>>,
    /// Where the editor keeps the previous contents of a saved file (local,
    /// private to the user); `None` keeps no copies (tests).
    backups: Option<std::path::PathBuf>,
}

/// Backups the editor keeps; older ones are removed after a save.
pub const KEEP_BACKUPS: usize = 200;

/// Removes the operation's cancel flag when it ends, however it ends.
struct Running<'a> {
    files: &'a Files,
    id: String,
    flag: CancelFlag,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        let mut running = self.files.running.lock().unwrap_or_else(|p| p.into_inner());
        if running
            .get(&self.id)
            .is_some_and(|f| Arc::ptr_eq(f, &self.flag))
        {
            running.remove(&self.id);
        }
    }
}

/// Most operations one window may have running at once.
const MAX_RUNNING: usize = 16;

impl Files {
    pub(crate) fn new(events: EventBus, backups: Option<std::path::PathBuf>) -> Self {
        let queue = TransferQueue::new(
            jafari_sftp::queue::DEFAULT_CONCURRENCY,
            move |t: &TransferInfo| {
                events.publish(CoreEvent::TransferChanged {
                    transfer: Box::new(t.clone()),
                });
            },
        );
        Self {
            browsers: Mutex::new(HashMap::new()),
            queue,
            running: Mutex::new(HashMap::new()),
            backups,
        }
    }

    fn fs(&self, side: FileSide, browser: Option<&str>) -> CoreResult<Fs> {
        match side {
            FileSide::Local => Ok(Fs::Local),
            FileSide::Remote => {
                let b = browser.ok_or_else(|| {
                    CoreError::invalid("browserId", "required for the remote side")
                })?;
                Ok(Fs::Remote(self.remote(b)?))
            }
        }
    }

    fn start(&self, request_id: &str) -> CoreResult<Running<'_>> {
        if request_id.is_empty() || request_id.len() > 64 {
            return Err(CoreError::invalid("requestId", "1..=64 characters"));
        }
        let mut running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        if running.len() >= MAX_RUNNING {
            return Err(CoreError::invalid(
                "requestId",
                "too many operations running",
            ));
        }
        let flag: CancelFlag = Arc::new(AtomicBool::new(false));
        // The same id again: the older run is cancelled, the newer one counts.
        if let Some(old) = running.insert(request_id.to_owned(), flag.clone()) {
            old.store(true, Ordering::Relaxed);
        }
        Ok(Running {
            files: self,
            id: request_id.to_owned(),
            flag,
        })
    }

    /// Stops a search, comparison or recursive change; false if none runs.
    pub fn cancel_operation(&self, request_id: &str) -> bool {
        let running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        running.get(request_id).is_some_and(|f| {
            f.store(true, Ordering::Relaxed);
            true
        })
    }

    pub async fn search(
        &self,
        request_id: &str,
        side: FileSide,
        browser: Option<&str>,
        root: &str,
        pattern: &str,
        include_hidden: bool,
    ) -> CoreResult<SearchResult> {
        let fs = self.fs(side, browser)?;
        let run = self.start(request_id)?;
        ops::search(&fs, root, pattern, include_hidden, &run.flag)
            .await
            .map_err(sftp_err)
    }

    pub async fn compare(
        &self,
        request_id: &str,
        browser: &str,
        local_root: &str,
        remote_root: &str,
        include_hidden: bool,
    ) -> CoreResult<CompareResult> {
        let remote = self.fs(FileSide::Remote, Some(browser))?;
        let run = self.start(request_id)?;
        ops::compare(
            &Fs::Local,
            local_root,
            &remote,
            remote_root,
            include_hidden,
            &run.flag,
        )
        .await
        .map_err(sftp_err)
    }

    /// Carries out the items of a sync plan the user confirmed: copies and
    /// overwrites go to the transfer queue, deletions run here — and only
    /// with `allow_delete` (the user confirmed them separately).
    #[allow(clippy::too_many_arguments)]
    pub async fn sync_apply(
        &self,
        browser: &str,
        local_root: &str,
        remote_root: &str,
        direction: SyncDirection,
        items: &[SyncItem],
        policy: ConflictPolicy,
        allow_delete: bool,
    ) -> CoreResult<SyncReport> {
        if items.is_empty() || items.len() > ops::COMPARE_MAX_ENTRIES {
            return Err(CoreError::invalid(
                "items",
                format!("1..={} items", ops::COMPARE_MAX_ENTRIES),
            ));
        }
        if !allow_delete && items.iter().any(|i| i.op == SyncOp::Delete) {
            return Err(CoreError::invalid("items", "deletions were not confirmed"));
        }
        let remote = self.remote(browser)?;
        let remote_fs = Fs::Remote(remote.clone());
        let mut report = SyncReport {
            queued: Vec::new(),
            deleted: 0,
            errors: Vec::new(),
        };
        for item in items {
            // Paths are rebuilt from the roots and checked components: the
            // UI cannot point a sync outside the two folders.
            let local = Fs::Local
                .join_rel(local_root, &item.rel)
                .map_err(sftp_err)?;
            let remote_path = remote_fs
                .join_rel(remote_root, &item.rel)
                .map_err(sftp_err)?;
            if item.rel.is_empty() {
                return Err(CoreError::invalid("items", "an item is the root itself"));
            }
            let r = match (item.op, direction) {
                (SyncOp::Delete, SyncDirection::Upload) => {
                    remote.remove(&remote_path).await.map(|()| {
                        report.deleted += 1;
                    })
                }
                (SyncOp::Delete, SyncDirection::Download) => {
                    LocalFs.remove(&local).await.map(|()| {
                        report.deleted += 1;
                    })
                }
                (op, SyncDirection::Upload) => {
                    let p = if op == SyncOp::Overwrite {
                        ConflictPolicy::Overwrite
                    } else {
                        policy
                    };
                    self.queue
                        .upload(browser, &remote, &local, &remote_fs.parent(&remote_path), p)
                        .await
                        .map(|t| report.queued.extend(t))
                }
                (op, SyncDirection::Download) => {
                    let p = if op == SyncOp::Overwrite {
                        ConflictPolicy::Overwrite
                    } else {
                        policy
                    };
                    self.queue
                        .download(browser, &remote, &remote_path, &Fs::Local.parent(&local), p)
                        .await
                        .map(|t| report.queued.extend(t))
                }
            };
            if let Err(e) = r {
                if matches!(e, SftpError::Disconnected) {
                    return Err(sftp_err(e));
                }
                report.errors.push(format!("{}: {e}", item.rel));
            }
        }
        Ok(report)
    }

    pub async fn chmod_recursive(
        &self,
        request_id: &str,
        side: FileSide,
        browser: Option<&str>,
        path: &str,
        mode: u32,
        scope: ChmodScope,
    ) -> CoreResult<ChmodReport> {
        let fs = self.fs(side, browser)?;
        let run = self.start(request_id)?;
        ops::chmod_recursive(&fs, path, mode, scope, &run.flag)
            .await
            .map_err(sftp_err)
    }

    /// Creates an empty file in `dir`, only if the name is free (never over
    /// an existing file, folder or link). Returns its path.
    pub async fn create_file(
        &self,
        side: FileSide,
        browser: Option<&str>,
        dir: &str,
        name: &str,
    ) -> CoreResult<String> {
        ops::create_file(&self.fs(side, browser)?, dir, name)
            .await
            .map_err(sftp_err)
    }

    /// Copies `sources` into `dest_dir` on the same side (as `new_name` when
    /// one item). Never replaces anything: `policy` says what a taken name
    /// does (`ask` — nothing is copied and `sftp.exists` names it, `skip`,
    /// `rename` — keep both); `overwrite` is refused. Cancelled by
    /// [`Files::cancel_operation`] with `request_id`.
    #[allow(clippy::too_many_arguments)]
    pub async fn copy_entries(
        &self,
        request_id: &str,
        side: FileSide,
        browser: Option<&str>,
        sources: &[String],
        dest_dir: &str,
        new_name: Option<&str>,
        policy: ConflictPolicy,
        on_progress: &(dyn Fn(&CopyProgress) + Send + Sync),
    ) -> CoreResult<CopyReport> {
        check_batch(sources)?;
        let fs = self.fs(side, browser)?;
        let run = self.start(request_id)?;
        ops::copy_entries(
            &fs,
            sources,
            dest_dir,
            new_name,
            policy,
            &run.flag,
            CopyLimits::default(),
            on_progress,
        )
        .await
        .map_err(sftp_err)
    }

    /// Moves `sources` into `dest_dir` on the same side (a rename; as
    /// `new_name` when one item), with the same conflict rules as a copy.
    #[allow(clippy::too_many_arguments)]
    pub async fn move_entries(
        &self,
        request_id: &str,
        side: FileSide,
        browser: Option<&str>,
        sources: &[String],
        dest_dir: &str,
        new_name: Option<&str>,
        policy: ConflictPolicy,
        on_progress: &(dyn Fn(&CopyProgress) + Send + Sync),
    ) -> CoreResult<CopyReport> {
        check_batch(sources)?;
        let fs = self.fs(side, browser)?;
        let run = self.start(request_id)?;
        ops::move_entries(
            &fs,
            sources,
            dest_dir,
            new_name,
            policy,
            &run.flag,
            CopyLimits::default(),
            on_progress,
        )
        .await
        .map_err(sftp_err)
    }

    pub async fn read_text(
        &self,
        side: FileSide,
        browser: Option<&str>,
        path: &str,
    ) -> CoreResult<TextFile> {
        ops::read_text(&self.fs(side, browser)?, path)
            .await
            .map_err(sftp_err)
    }

    pub async fn write_text(
        &self,
        side: FileSide,
        browser: Option<&str>,
        path: &str,
        content: &str,
        expected_version: Option<&str>,
    ) -> CoreResult<TextFile> {
        let fs = self.fs(side, browser)?;
        let backup = self
            .backups
            .as_deref()
            .map(|dir| backup_path(dir, side, path));
        let mut saved = ops::write_text(&fs, path, content, expected_version, backup.as_deref())
            .await
            .map_err(sftp_err)?;
        if let (Some(dir), Some(file)) = (self.backups.as_deref(), backup) {
            // Only a file that existed had something to keep.
            if file.exists() {
                saved.backup = Some(file.display().to_string());
            }
            prune_backups(dir, KEEP_BACKUPS);
        }
        Ok(saved)
    }

    /// The folder the editor keeps backups in.
    pub fn backups_dir(&self) -> Option<String> {
        self.backups.as_deref().map(|d| d.display().to_string())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, RemoteFs)>> {
        self.browsers.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn remote(&self, browser: &str) -> CoreResult<RemoteFs> {
        self.lock()
            .get(browser)
            .map(|(_, r)| r.clone())
            .ok_or_else(|| CoreError::NotFound(format!("SFTP browser not found: {browser}")))
    }

    pub async fn open(
        &self,
        sessions: &SessionManager,
        session_id: &str,
    ) -> CoreResult<SftpBrowser> {
        let remote = sessions.open_sftp(session_id).await?;
        let id = uuid::Uuid::new_v4().to_string();
        let home = remote.home().to_owned();
        self.lock()
            .insert(id.clone(), (session_id.to_owned(), remote));
        Ok(SftpBrowser {
            id,
            session_id: session_id.to_owned(),
            home,
        })
    }

    /// New SFTP channel for an existing browser (after the SSH session reconnected).
    pub async fn reopen(
        &self,
        sessions: &SessionManager,
        browser: &str,
    ) -> CoreResult<SftpBrowser> {
        let session_id = self
            .lock()
            .get(browser)
            .map(|(s, _)| s.clone())
            .ok_or_else(|| CoreError::NotFound(format!("SFTP browser not found: {browser}")))?;
        let remote = sessions.open_sftp(&session_id).await?;
        let home = remote.home().to_owned();
        self.lock()
            .insert(browser.to_owned(), (session_id.clone(), remote));
        Ok(SftpBrowser {
            id: browser.to_owned(),
            session_id,
            home,
        })
    }

    pub fn close(&self, browser: &str) {
        self.queue.cancel_all(Some(browser));
        self.lock().remove(browser);
    }

    pub async fn list(&self, browser: &str, path: &str) -> CoreResult<Vec<FileEntry>> {
        self.remote(browser)?.list(path).await.map_err(sftp_err)
    }
    pub async fn mkdir(&self, browser: &str, dir: &str, name: &str) -> CoreResult<String> {
        self.remote(browser)?
            .mkdir(dir, name)
            .await
            .map_err(sftp_err)
    }
    pub async fn rename(&self, browser: &str, path: &str, name: &str) -> CoreResult<String> {
        self.remote(browser)?
            .rename(path, name)
            .await
            .map_err(sftp_err)
    }
    pub async fn remove(&self, browser: &str, path: &str) -> CoreResult<()> {
        self.remote(browser)?.remove(path).await.map_err(sftp_err)
    }
    pub async fn chmod(&self, browser: &str, path: &str, mode: u32) -> CoreResult<()> {
        self.remote(browser)?
            .chmod(path, mode)
            .await
            .map_err(sftp_err)
    }

    pub fn local_home(&self) -> String {
        LocalFs::home()
    }
    pub async fn local_list(&self, path: &str) -> CoreResult<Vec<FileEntry>> {
        LocalFs.list(path).await.map_err(sftp_err)
    }
    pub async fn local_mkdir(&self, dir: &str, name: &str) -> CoreResult<String> {
        LocalFs.mkdir(dir, name).await.map_err(sftp_err)
    }
    pub async fn local_rename(&self, path: &str, name: &str) -> CoreResult<String> {
        LocalFs.rename(path, name).await.map_err(sftp_err)
    }
    pub async fn local_remove(&self, path: &str) -> CoreResult<()> {
        LocalFs.remove(path).await.map_err(sftp_err)
    }
    pub async fn local_chmod(&self, path: &str, mode: u32) -> CoreResult<()> {
        LocalFs.chmod(path, mode).await.map_err(sftp_err)
    }

    pub async fn upload(
        &self,
        browser: &str,
        local: &[String],
        remote_dir: &str,
        policy: ConflictPolicy,
    ) -> CoreResult<Vec<TransferInfo>> {
        check_batch(local)?;
        let remote = self.remote(browser)?;
        let mut all = Vec::new();
        for p in local {
            all.extend(
                self.queue
                    .upload(browser, &remote, p, remote_dir, policy)
                    .await
                    .map_err(sftp_err)?,
            );
        }
        Ok(all)
    }

    pub async fn download(
        &self,
        browser: &str,
        remote_paths: &[String],
        local_dir: &str,
        policy: ConflictPolicy,
    ) -> CoreResult<Vec<TransferInfo>> {
        check_batch(remote_paths)?;
        let remote = self.remote(browser)?;
        let mut all = Vec::new();
        for p in remote_paths {
            all.extend(
                self.queue
                    .download(browser, &remote, p, local_dir, policy)
                    .await
                    .map_err(sftp_err)?,
            );
        }
        Ok(all)
    }

    pub fn transfers(&self) -> Vec<TransferInfo> {
        self.queue.list()
    }
    pub fn cancel(&self, id: &str) -> bool {
        self.queue.cancel(id)
    }
    pub fn resolve(&self, id: &str, policy: ConflictPolicy) -> bool {
        self.queue.resolve(id, policy)
    }
    /// Retries on the browser's current SFTP session (it may have been reopened).
    pub fn retry(&self, id: &str) -> CoreResult<TransferInfo> {
        let t = self
            .queue
            .get(id)
            .ok_or_else(|| CoreError::NotFound(format!("transfer not found: {id}")))?;
        let remote = self.remote(&t.browser_id).ok();
        self.queue.retry(id, remote).map_err(sftp_err)
    }
    pub fn clear_finished(&self) {
        self.queue.clear_finished();
    }
    pub fn shutdown(&self) {
        self.queue.cancel_all(None);
    }
}

/// Max number of paths in one upload/download request.
pub const MAX_BATCH: usize = 1000;

pub(crate) fn check_batch(paths: &[String]) -> CoreResult<()> {
    if paths.is_empty() || paths.len() > MAX_BATCH {
        return Err(CoreError::invalid(
            "paths",
            format!("1..={MAX_BATCH} paths"),
        ));
    }
    Ok(())
}

pub(crate) type SharedFiles = Arc<Files>;

/// `<dir>/<ms>-<side>-<path with separators as _>`: sorts by time, says
/// where the file was, and is one plain name on every OS.
fn backup_path(dir: &std::path::Path, side: FileSide, path: &str) -> std::path::PathBuf {
    let side = match side {
        FileSide::Local => "local",
        FileSide::Remote => "remote",
    };
    let mut name: String = path
        .trim_start_matches(['/', '\\'])
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if name.len() > 120 {
        // Keep the end: the file name matters more than the folders.
        let cut = name.len() - 120;
        let cut = (cut..name.len())
            .find(|&i| name.is_char_boundary(i))
            .unwrap_or(cut);
        name = name[cut..].to_owned();
    }
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.join(format!("{ms:013}-{side}-{name}"))
}

/// Keeps the newest `keep` backups (names start with the time).
fn prune_backups(dir: &std::path::Path, keep: usize) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    let mut names: Vec<_> = read
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.path())
        .collect();
    if names.len() <= keep {
        return;
    }
    names.sort();
    for old in &names[..names.len() - keep] {
        let _ = std::fs::remove_file(old);
    }
}

#[cfg(test)]
mod backup_tests {
    use super::*;

    fn files() -> Files {
        Files::new(EventBus::new(), None)
    }

    #[tokio::test]
    async fn files_create_copy_and_move_on_the_local_side() {
        let f = files();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().display().to_string();
        let made = f
            .create_file(FileSide::Local, None, &root, "a.txt")
            .await
            .unwrap();
        let again = f.create_file(FileSide::Local, None, &root, "a.txt").await;
        assert_eq!(again.unwrap_err().code(), "sftp.exists");
        // The remote side needs a browser.
        assert!(
            f.create_file(FileSide::Remote, None, &root, "b.txt")
                .await
                .is_err()
        );
        let dst = tmp.path().join("dst");
        std::fs::create_dir(&dst).unwrap();
        let dst_s = dst.display().to_string();
        let quiet = |_: &CopyProgress| {};
        let r = f
            .copy_entries(
                "c1",
                FileSide::Local,
                None,
                std::slice::from_ref(&made),
                &dst_s,
                None,
                ConflictPolicy::Ask,
                &quiet,
            )
            .await
            .unwrap();
        assert_eq!(r.files, 1);
        // The same again: the taken name is the user's to decide.
        let e = f
            .copy_entries(
                "c2",
                FileSide::Local,
                None,
                std::slice::from_ref(&made),
                &dst_s,
                None,
                ConflictPolicy::Ask,
                &quiet,
            )
            .await
            .unwrap_err();
        assert_eq!(e.code(), "sftp.exists");
        let r = f
            .move_entries(
                "m1",
                FileSide::Local,
                None,
                std::slice::from_ref(&made),
                &dst_s,
                None,
                ConflictPolicy::Rename,
                &quiet,
            )
            .await
            .unwrap();
        assert!(r.placed[0].ends_with("a (1).txt"), "{:?}", r.placed);
        assert!(!tmp.path().join("a.txt").exists());
        // An empty batch is refused; the request id is released afterwards.
        assert!(
            f.copy_entries(
                "c3",
                FileSide::Local,
                None,
                &[],
                &dst_s,
                None,
                ConflictPolicy::Ask,
                &quiet
            )
            .await
            .is_err()
        );
        assert!(!f.cancel_operation("c1"));
    }

    #[test]
    fn backup_names_are_flat_and_sorted_by_time() {
        let dir = std::path::Path::new("/data/backups");
        let p = backup_path(
            dir,
            FileSide::Remote,
            "/etc/nginx/sites-enabled/my site.conf",
        );
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.ends_with("-remote-etc_nginx_sites-enabled_my_site.conf"),
            "{name}"
        );
        assert_eq!(p.parent().unwrap(), dir);
        let long = format!("/{}/file.txt", "a".repeat(300));
        let n = backup_path(dir, FileSide::Local, &long);
        assert!(n.file_name().unwrap().len() < 160);
        assert!(n.to_string_lossy().ends_with("file.txt"));
    }

    #[test]
    fn pruning_keeps_the_newest() {
        let tmp = tempfile::tempdir().unwrap();
        for i in 0..5 {
            std::fs::write(tmp.path().join(format!("000000000000{i}-local-x")), "x").unwrap();
        }
        prune_backups(tmp.path(), 2);
        let mut left: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["0000000000003-local-x", "0000000000004-local-x"]);
    }
}
