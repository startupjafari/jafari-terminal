//! Transfer queue: bounded concurrency, streaming copy, progress, cancel,
//! retry and name-conflict policies.

use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Semaphore, watch};
use ts_rs::TS;

use crate::local::check_absolute;
use crate::paths::{
    join_remote, name_remote, normalize_remote, parent_remote, part_name, safe_local_name,
    safe_name, unique_name,
};
use crate::{CHUNK, EntryKind, RemoteFs, SftpError, SftpResult};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Direction {
    Upload,
    Download,
}

/// What to do when the destination name already exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ConflictPolicy {
    /// Pause in state `conflict` until the user decides.
    Ask,
    Overwrite,
    Skip,
    /// Keep both: `name (1).ext`.
    Rename,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TransferState {
    Queued,
    Running,
    Conflict,
    Done,
    Skipped,
    Failed,
    Cancelled,
}

impl TransferState {
    pub fn is_finished(self) -> bool {
        matches!(
            self,
            Self::Done | Self::Skipped | Self::Failed | Self::Cancelled
        )
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TransferInfo {
    pub id: String,
    /// Which SFTP browser (remote side) this transfer belongs to.
    pub browser_id: String,
    pub direction: Direction,
    pub local_path: String,
    pub remote_path: String,
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number")]
    pub transferred: u64,
    pub state: TransferState,
    pub policy: ConflictPolicy,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub bytes_per_sec: f64,
    pub attempts: u32,
    /// Bytes kept from an interrupted attempt: the current (or next) attempt
    /// continues from here instead of starting over. 0 — from the start.
    #[ts(type = "number")]
    pub resumed_from: u64,
}

/// What an interrupted attempt left behind: the temporary file and the
/// source as it was then. A retry continues it only if both still match.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Partial {
    tmp: String,
    source: (u64, Option<i64>),
}

type Notify = Arc<dyn Fn(&TransferInfo) + Send + Sync>;

struct Slot {
    info: TransferInfo,
    remote: RemoteFs,
    cancel: watch::Sender<bool>,
    decision: watch::Sender<Option<ConflictPolicy>>,
    partial: Option<Partial>,
}

/// The transfer queue. Cheap to clone.
#[derive(Clone)]
pub struct TransferQueue {
    slots: Arc<Mutex<HashMap<String, Slot>>>,
    order: Arc<Mutex<Vec<String>>>,
    permits: Arc<Semaphore>,
    notify: Notify,
}

impl std::fmt::Debug for TransferQueue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransferQueue")
            .field("transfers", &self.list().len())
            .finish()
    }
}

/// How often progress is reported per transfer (throttling).
const PROGRESS_EVERY: Duration = Duration::from_millis(150);
pub const DEFAULT_CONCURRENCY: usize = 3;

impl TransferQueue {
    pub fn new(concurrency: usize, notify: impl Fn(&TransferInfo) + Send + Sync + 'static) -> Self {
        Self {
            slots: Arc::default(),
            order: Arc::default(),
            permits: Arc::new(Semaphore::new(concurrency.max(1))),
            notify: Arc::new(notify),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Slot>> {
        self.slots.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn list(&self) -> Vec<TransferInfo> {
        let slots = self.lock();
        let order = self.order.lock().unwrap_or_else(|p| p.into_inner());
        order
            .iter()
            .filter_map(|id| slots.get(id).map(|s| s.info.clone()))
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<TransferInfo> {
        self.lock().get(id).map(|s| s.info.clone())
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut TransferInfo)) -> Option<TransferInfo> {
        let info = {
            let mut slots = self.lock();
            let slot = slots.get_mut(id)?;
            f(&mut slot.info);
            slot.info.clone()
        };
        (self.notify)(&info);
        Some(info)
    }

    /// Queues an upload of a file or a directory tree (links are skipped).
    pub async fn upload(
        &self,
        browser_id: &str,
        remote: &RemoteFs,
        local_src: &str,
        remote_dir: &str,
        policy: ConflictPolicy,
    ) -> SftpResult<Vec<TransferInfo>> {
        let src = check_absolute(local_src)?;
        let remote_dir = normalize_remote(remote_dir)?;
        let meta = tokio::fs::symlink_metadata(&src)
            .await
            .map_err(|e| SftpError::from_io(local_src, e))?;
        let name = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| SftpError::InvalidPath(local_src.into()))?;
        let mut jobs = Vec::new();
        if meta.is_dir() {
            let mut stack = vec![(src.clone(), join_remote(&remote_dir, &name)?)];
            while let Some((dir, rdir)) = stack.pop() {
                let mut rd = tokio::fs::read_dir(&dir)
                    .await
                    .map_err(|e| SftpError::from_io(&dir.display().to_string(), e))?;
                let mut any = false;
                while let Some(e) = rd
                    .next_entry()
                    .await
                    .map_err(|e| SftpError::from_io(&dir.display().to_string(), e))?
                {
                    let Ok(m) = tokio::fs::symlink_metadata(e.path()).await else {
                        continue;
                    };
                    let n = e.file_name().to_string_lossy().into_owned();
                    let Ok(target) = join_remote(&rdir, &n) else {
                        continue;
                    };
                    any = true;
                    if m.is_dir() {
                        stack.push((e.path(), target));
                    } else if m.is_file() {
                        jobs.push((e.path(), target, m.len()));
                    }
                }
                if !any {
                    remote.mkdir_all(&rdir).await?;
                }
            }
        } else if meta.is_file() {
            jobs.push((src.clone(), join_remote(&remote_dir, &name)?, meta.len()));
        } else {
            return Err(SftpError::InvalidPath(format!(
                "{local_src}: not a regular file or directory"
            )));
        }
        Ok(jobs
            .into_iter()
            .map(|(l, r, size)| {
                self.add(
                    browser_id,
                    remote,
                    Direction::Upload,
                    l.display().to_string(),
                    r,
                    size,
                    policy,
                )
            })
            .collect())
    }

    /// Queues a download of a remote file or directory tree into `local_dir`.
    pub async fn download(
        &self,
        browser_id: &str,
        remote: &RemoteFs,
        remote_src: &str,
        local_dir: &str,
        policy: ConflictPolicy,
    ) -> SftpResult<Vec<TransferInfo>> {
        let src = normalize_remote(remote_src)?;
        let local_dir = check_absolute(local_dir)?;
        let top = remote.stat(&src).await?;
        let name = safe_local_name(name_remote(&src))?.to_owned();
        let mut jobs: Vec<(PathBuf, String, u64)> = Vec::new();
        match top.kind {
            EntryKind::Dir => {
                let mut stack = vec![(src.clone(), local_dir.join(&name))];
                while let Some((rdir, ldir)) = stack.pop() {
                    let children = remote.list(&rdir).await?;
                    if children.is_empty() {
                        tokio::fs::create_dir_all(&ldir)
                            .await
                            .map_err(|e| SftpError::from_io(&ldir.display().to_string(), e))?;
                    }
                    for c in children {
                        // Names were already checked by `list`; local rules too.
                        let Ok(n) = safe_local_name(&c.name) else {
                            continue;
                        };
                        match c.kind {
                            EntryKind::Dir => stack.push((c.path.clone(), ldir.join(n))),
                            EntryKind::File => jobs.push((ldir.join(n), c.path.clone(), c.size)),
                            _ => {} // links and devices are not followed
                        }
                    }
                }
            }
            EntryKind::File => jobs.push((local_dir.join(&name), src.clone(), top.size)),
            EntryKind::Symlink => {
                // A single selected link: download what it points to (as a file).
                let target = remote
                    .session()
                    .metadata(src.clone())
                    .await
                    .map_err(|e| SftpError::from_sftp(&src, e))?;
                if !target.is_regular() {
                    return Err(SftpError::InvalidPath(format!(
                        "{src}: link does not point to a file"
                    )));
                }
                jobs.push((local_dir.join(&name), src.clone(), target.size.unwrap_or(0)));
            }
            EntryKind::Other => {
                return Err(SftpError::InvalidPath(format!("{src}: not a regular file")));
            }
        }
        Ok(jobs
            .into_iter()
            .map(|(l, r, size)| {
                self.add(
                    browser_id,
                    remote,
                    Direction::Download,
                    l.display().to_string(),
                    r,
                    size,
                    policy,
                )
            })
            .collect())
    }

    #[allow(clippy::too_many_arguments)]
    fn add(
        &self,
        browser_id: &str,
        remote: &RemoteFs,
        direction: Direction,
        local_path: String,
        remote_path: String,
        size: u64,
        policy: ConflictPolicy,
    ) -> TransferInfo {
        let id = uuid::Uuid::new_v4().to_string();
        let info = TransferInfo {
            id: id.clone(),
            browser_id: browser_id.into(),
            direction,
            local_path,
            remote_path,
            size,
            transferred: 0,
            state: TransferState::Queued,
            policy,
            error: None,
            error_code: None,
            bytes_per_sec: 0.0,
            attempts: 0,
            resumed_from: 0,
        };
        let (cancel, _) = watch::channel(false);
        let (decision, _) = watch::channel(None);
        self.lock().insert(
            id.clone(),
            Slot {
                info: info.clone(),
                remote: remote.clone(),
                cancel,
                decision,
                partial: None,
            },
        );
        self.order
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(id.clone());
        (self.notify)(&info);
        self.spawn(id);
        info
    }

    fn spawn(&self, id: String) {
        let q = self.clone();
        tokio::spawn(async move {
            let Ok(_permit) = q.permits.clone().acquire_owned().await else {
                return;
            };
            // Claimed under one lock: a retry spawns a second task for the
            // same id while the first may still wait for a permit, and only
            // one of them may run the transfer.
            let claimed = {
                let mut slots = q.lock();
                slots.get_mut(&id).and_then(|s| {
                    let cancel = s.cancel.subscribe();
                    if *cancel.borrow() || s.info.state != TransferState::Queued {
                        return None;
                    }
                    s.info.state = TransferState::Running;
                    s.info.attempts += 1;
                    s.info.error = None;
                    s.info.error_code = None;
                    Some((
                        s.remote.clone(),
                        cancel,
                        s.decision.subscribe(),
                        s.info.clone(),
                        s.partial.take(),
                    ))
                })
            };
            let Some((remote, mut cancel, mut decision, info, partial)) = claimed else {
                return;
            };
            (q.notify)(&info);
            let result = q
                .run(&id, &remote, &info, partial, &mut cancel, &mut decision)
                .await;
            q.update(&id, |i| match result {
                Ok(Outcome::Done) => {
                    i.state = TransferState::Done;
                    i.transferred = i.size.max(i.transferred);
                }
                Ok(Outcome::Skipped) => i.state = TransferState::Skipped,
                Err(SftpError::Cancelled) => i.state = TransferState::Cancelled,
                Err(e) => {
                    i.state = TransferState::Failed;
                    i.error_code = Some(e.code().into());
                    i.error = Some(e.to_string());
                }
            });
        });
    }

    /// Resolves the destination name according to the policy; may wait for the user.
    async fn destination(
        &self,
        id: &str,
        info: &TransferInfo,
        remote: &RemoteFs,
        decision: &mut watch::Receiver<Option<ConflictPolicy>>,
        cancel: &mut watch::Receiver<bool>,
    ) -> SftpResult<Option<String>> {
        let target = match info.direction {
            Direction::Upload => info.remote_path.clone(),
            Direction::Download => info.local_path.clone(),
        };
        let exists = |p: String| async move {
            match info.direction {
                Direction::Upload => remote.exists(&p).await,
                Direction::Download => Ok(tokio::fs::symlink_metadata(&p).await.is_ok()),
            }
        };
        if !exists(target.clone()).await? {
            return Ok(Some(target));
        }
        let mut policy = decision.borrow().unwrap_or(info.policy);
        if policy == ConflictPolicy::Ask {
            self.update(id, |i| i.state = TransferState::Conflict);
            loop {
                tokio::select! {
                    r = decision.changed() => {
                        if r.is_err() { return Err(SftpError::Cancelled); }
                        if let Some(p) = *decision.borrow() { policy = p; break; }
                    }
                    _ = cancel.wait_for(|c| *c) => return Err(SftpError::Cancelled),
                }
            }
            self.update(id, |i| {
                i.state = TransferState::Running;
                i.policy = policy;
            });
        }
        match policy {
            ConflictPolicy::Skip => Ok(None),
            ConflictPolicy::Overwrite | ConflictPolicy::Ask => Ok(Some(target)),
            ConflictPolicy::Rename => {
                let renamed = match info.direction {
                    Direction::Upload => {
                        let dir = parent_remote(&target);
                        let taken: Vec<String> = remote
                            .list(&dir)
                            .await?
                            .into_iter()
                            .map(|e| e.name)
                            .collect();
                        join_remote(
                            &dir,
                            &unique_name(name_remote(&target), |n| taken.iter().any(|t| t == n)),
                        )?
                    }
                    Direction::Download => {
                        let p = Path::new(&target);
                        let dir = p.parent().unwrap_or(Path::new("/")).to_path_buf();
                        let name = p
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        dir.join(unique_name(&name, |n| dir.join(n).exists()))
                            .display()
                            .to_string()
                    }
                };
                self.update(id, |i| match i.direction {
                    Direction::Upload => i.remote_path = renamed.clone(),
                    Direction::Download => i.local_path = renamed.clone(),
                });
                Ok(Some(renamed))
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    async fn run(
        &self,
        id: &str,
        remote: &RemoteFs,
        info: &TransferInfo,
        partial: Option<Partial>,
        cancel: &mut watch::Receiver<bool>,
        decision: &mut watch::Receiver<Option<ConflictPolicy>>,
    ) -> SftpResult<Outcome> {
        let Some(dest) = self.destination(id, info, remote, decision, cancel).await? else {
            return Ok(Outcome::Skipped);
        };
        let started = Instant::now();
        // The first chunk is reported at once (the UI sees the transfer move,
        // a cancel from a progress callback is deterministic), then at most
        // every PROGRESS_EVERY.
        let mut last: Option<Instant> = None;
        let mut buf = vec![0u8; CHUNK];
        let mut offset = 0u64;
        let progress = |done: u64, offset: u64, last: &mut Option<Instant>, force: bool| {
            if force || last.is_none_or(|t| t.elapsed() >= PROGRESS_EVERY) {
                *last = Some(Instant::now());
                let rate =
                    done.saturating_sub(offset) as f64 / started.elapsed().as_secs_f64().max(1e-3);
                self.update(id, |i| {
                    i.transferred = done;
                    i.bytes_per_sec = rate;
                });
            }
        };
        match info.direction {
            Direction::Upload => {
                remote.mkdir_all(&parent_remote(&dest)).await?;
                let tmp = join_remote(&parent_remote(&dest), &part_name(name_remote(&dest)))?;
                let mut src = tokio::fs::File::open(&info.local_path)
                    .await
                    .map_err(|e| SftpError::from_io(&info.local_path, e))?;
                let src_meta = src
                    .metadata()
                    .await
                    .map_err(|e| SftpError::from_io(&info.local_path, e))?;
                let source = (src_meta.len(), mtime_of(&src_meta));
                // Continue the part an earlier attempt left, if it is this
                // transfer's and the source did not change since.
                // A part under another name (the conflict policy renamed the
                // destination since) is of no use any more.
                if let Some(p) = partial.as_ref().filter(|p| p.tmp != tmp) {
                    remote.discard(&p.tmp).await;
                }
                if let Some(p) = partial.filter(|p| p.tmp == tmp && p.source == source)
                    && let Ok(part) = remote.stat(&p.tmp).await
                    && part.kind == EntryKind::File
                    && part.size <= source.0
                {
                    offset = part.size;
                }
                let mut out = if offset > 0 {
                    let mut f = remote
                        .session()
                        .open_with_flags(tmp.clone(), OpenFlags::WRITE)
                        .await
                        .map_err(|e| SftpError::from_sftp(&tmp, e))?;
                    f.seek(SeekFrom::Start(offset))
                        .await
                        .map_err(|e| SftpError::from_io(&tmp, e))?;
                    src.seek(SeekFrom::Start(offset))
                        .await
                        .map_err(|e| SftpError::from_io(&info.local_path, e))?;
                    f
                } else {
                    remote
                        .session()
                        .create(tmp.clone())
                        .await
                        .map_err(|e| SftpError::from_sftp(&tmp, e))?
                };
                self.started_at(id, offset);
                let mut done = offset;
                let copy: SftpResult<()> = async {
                    loop {
                        if *cancel.borrow() {
                            return Err(SftpError::Cancelled);
                        }
                        let n = until_cancelled(cancel, src.read(&mut buf))
                            .await?
                            .map_err(|e| SftpError::from_io(&info.local_path, e))?;
                        if n == 0 {
                            break;
                        }
                        until_cancelled(cancel, out.write_all(&buf[..n]))
                            .await?
                            .map_err(|e| SftpError::from_io(&tmp, e))?;
                        done += n as u64;
                        progress(done, offset, &mut last, false);
                    }
                    until_cancelled(cancel, out.shutdown())
                        .await?
                        .map_err(|e| SftpError::from_io(&tmp, e))?;
                    Ok(())
                }
                .await;
                if let Err(e) = copy {
                    drop(out);
                    let partial = Partial {
                        tmp: tmp.clone(),
                        source,
                    };
                    self.after_failure(id, &e, done, partial, || remote.discard(&tmp))
                        .await;
                    return Err(e);
                }
                drop(out);
                if let Err(e) = remote.replace(&tmp, &dest).await {
                    remote.discard(&tmp).await;
                    return Err(e);
                }
                // Keep the source's permission bits and modification time
                // (best effort), so a later comparison sees the same file.
                let mut attrs = russh_sftp::client::fs::Metadata::empty();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    attrs.permissions = Some(src_meta.permissions().mode() & 0o777);
                }
                if let Some(t) = source.1.and_then(|t| u32::try_from(t).ok()) {
                    attrs.atime = Some(t);
                    attrs.mtime = Some(t);
                }
                let _ = remote.session().set_metadata(dest.clone(), attrs).await;
                progress(done, offset, &mut last, true);
            }
            Direction::Download => {
                let dest_path = PathBuf::from(&dest);
                let dir = dest_path
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| PathBuf::from("/"));
                let name = dest_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                safe_local_name(&name)?;
                tokio::fs::create_dir_all(&dir)
                    .await
                    .map_err(|e| SftpError::from_io(&dir.display().to_string(), e))?;
                let tmp = dir.join(part_name(&name));
                let tmp_s = tmp.display().to_string();
                let mut src = remote
                    .session()
                    .open(info.remote_path.clone())
                    .await
                    .map_err(|e| SftpError::from_sftp(&info.remote_path, e))?;
                let src_meta = src
                    .metadata()
                    .await
                    .map_err(|e| SftpError::from_sftp(&info.remote_path, e))?;
                let source = (src_meta.size.unwrap_or(0), src_meta.mtime.map(i64::from));
                if let Some(p) = partial.as_ref().filter(|p| p.tmp != tmp_s) {
                    let _ = tokio::fs::remove_file(&p.tmp).await;
                }
                if let Some(p) = partial.filter(|p| p.tmp == tmp_s && p.source == source)
                    && let Ok(m) = tokio::fs::symlink_metadata(&p.tmp).await
                    && m.is_file()
                    && m.len() <= source.0
                {
                    offset = m.len();
                }
                let mut out = if offset > 0 {
                    let mut f = tokio::fs::OpenOptions::new()
                        .write(true)
                        .open(&tmp)
                        .await
                        .map_err(|e| SftpError::from_io(&tmp_s, e))?;
                    f.seek(SeekFrom::Start(offset))
                        .await
                        .map_err(|e| SftpError::from_io(&tmp_s, e))?;
                    src.seek(SeekFrom::Start(offset))
                        .await
                        .map_err(|e| SftpError::from_io(&info.remote_path, e))?;
                    f
                } else {
                    tokio::fs::File::create(&tmp)
                        .await
                        .map_err(|e| SftpError::from_io(&tmp_s, e))?
                };
                self.started_at(id, offset);
                let mut done = offset;
                let copy: SftpResult<()> = async {
                    loop {
                        if *cancel.borrow() {
                            return Err(SftpError::Cancelled);
                        }
                        let n = until_cancelled(cancel, src.read(&mut buf))
                            .await?
                            .map_err(|e| SftpError::from_io(&info.remote_path, e))?;
                        if n == 0 {
                            break;
                        }
                        until_cancelled(cancel, out.write_all(&buf[..n]))
                            .await?
                            .map_err(|e| SftpError::from_io(&tmp_s, e))?;
                        done += n as u64;
                        progress(done, offset, &mut last, false);
                    }
                    out.flush()
                        .await
                        .map_err(|e| SftpError::from_io(&tmp_s, e))?;
                    out.sync_all()
                        .await
                        .map_err(|e| SftpError::from_io(&tmp_s, e))?;
                    Ok(())
                }
                .await;
                if let Err(e) = copy {
                    drop(out);
                    let partial = Partial {
                        tmp: tmp_s.clone(),
                        source,
                    };
                    self.after_failure(id, &e, done, partial, || async {
                        let _ = tokio::fs::remove_file(&tmp).await;
                    })
                    .await;
                    return Err(e);
                }
                // The server's modification time (best effort), as `scp -p`.
                let std_file = out.into_std().await;
                if let Some(t) = source.1.and_then(|t| u64::try_from(t).ok()) {
                    let _ = std_file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(t));
                }
                drop(std_file);
                if cfg!(windows) && dest_path.exists() {
                    let _ = tokio::fs::remove_file(&dest_path).await;
                }
                if let Err(e) = tokio::fs::rename(&tmp, &dest_path).await {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(SftpError::from_io(&dest, e));
                }
                progress(done, offset, &mut last, true);
            }
        }
        Ok(Outcome::Done)
    }

    /// An attempt starts: from byte `offset` (0, or what an earlier one kept).
    fn started_at(&self, id: &str, offset: u64) {
        self.update(id, |i| {
            i.resumed_from = offset;
            i.transferred = offset;
        });
    }

    /// A failed attempt: a lost connection keeps the part written so far for
    /// a retry to continue; anything else (a cancel, a refused write) drops it.
    async fn after_failure<F, Fut>(
        &self,
        id: &str,
        error: &SftpError,
        done: u64,
        partial: Partial,
        discard: F,
    ) where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        if matches!(error, SftpError::Disconnected) && done > 0 {
            if let Some(slot) = self.lock().get_mut(id) {
                slot.partial = Some(partial);
            }
            self.update(id, |i| i.resumed_from = done);
        } else {
            discard().await;
        }
    }

    /// Cancels a queued, running or waiting transfer.
    pub fn cancel(&self, id: &str) -> bool {
        let queued = {
            let slots = self.lock();
            let Some(slot) = slots.get(id) else {
                return false;
            };
            let _ = slot.cancel.send(true);
            slot.info.state == TransferState::Queued
        };
        if queued {
            self.update(id, |i| i.state = TransferState::Cancelled);
        }
        true
    }

    /// Answers a `conflict` transfer.
    pub fn resolve(&self, id: &str, policy: ConflictPolicy) -> bool {
        if policy == ConflictPolicy::Ask {
            return false;
        }
        self.lock()
            .get(id)
            .map(|s| s.decision.send(Some(policy)).is_ok())
            .unwrap_or(false)
    }

    /// Restarts a failed or cancelled transfer from the beginning, optionally
    /// on a new SFTP session (after the connection was re-established).
    pub fn retry(&self, id: &str, remote: Option<RemoteFs>) -> SftpResult<TransferInfo> {
        {
            let mut slots = self.lock();
            let slot = slots
                .get_mut(id)
                .ok_or_else(|| SftpError::NotFound(id.into()))?;
            if !matches!(
                slot.info.state,
                TransferState::Failed | TransferState::Cancelled
            ) {
                return Err(SftpError::Other(
                    "only failed or cancelled transfers can be retried".into(),
                ));
            }
            if let Some(r) = remote {
                slot.remote = r;
            }
            slot.cancel = watch::channel(false).0;
            slot.info.state = TransferState::Queued;
            // What a lost connection left is continued (`run` checks it is
            // still this transfer's part and the source did not change).
            slot.info.transferred = if slot.partial.is_some() {
                slot.info.resumed_from
            } else {
                0
            };
            slot.info.bytes_per_sec = 0.0;
        }
        let info = self
            .update(id, |_| {})
            .ok_or_else(|| SftpError::NotFound(id.into()))?;
        self.spawn(id.to_owned());
        Ok(info)
    }

    /// Forgets finished transfers (and removes the parts failed ones kept
    /// for a retry that will not come now).
    pub fn clear_finished(&self) {
        let mut slots = self.lock();
        for s in slots.values_mut() {
            if s.info.state.is_finished()
                && let Some(p) = s.partial.take()
            {
                let remote = s.remote.clone();
                let direction = s.info.direction;
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move { discard_part(direction, &remote, &p.tmp).await });
                }
            }
        }
        slots.retain(|_, s| !s.info.state.is_finished());
        self.order
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|id| slots.contains_key(id));
    }

    /// Cancels everything (app exit / browser closed).
    pub fn cancel_all(&self, browser_id: Option<&str>) {
        let ids: Vec<String> = self
            .lock()
            .values()
            .filter(|s| {
                !s.info.state.is_finished() && browser_id.is_none_or(|b| s.info.browser_id == b)
            })
            .map(|s| s.info.id.clone())
            .collect();
        for id in ids {
            self.cancel(&id);
        }
    }
}

enum Outcome {
    Done,
    Skipped,
}

/// Runs one I/O step unless the transfer is cancelled first: a stalled
/// chunk (slow link, unresponsive server) must not delay a cancel. The
/// partial temporary file is removed by the caller either way.
async fn until_cancelled<T>(
    cancel: &mut watch::Receiver<bool>,
    io: impl std::future::Future<Output = T>,
) -> SftpResult<T> {
    tokio::select! {
        biased;
        _ = cancel.wait_for(|c| *c) => Err(SftpError::Cancelled),
        r = io => Ok(r),
    }
}

/// A local file's modification time, seconds since the Unix epoch.
pub(crate) fn mtime_of(meta: &std::fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_secs()).ok())
}

/// Removes a part file kept for a retry (best effort).
async fn discard_part(direction: Direction, remote: &RemoteFs, tmp: &str) {
    match direction {
        Direction::Upload => remote.discard(tmp).await,
        Direction::Download => {
            let _ = tokio::fs::remove_file(tmp).await;
        }
    }
}

/// Validates a user-typed single name for a new remote file/folder.
pub fn check_name(name: &str) -> SftpResult<&str> {
    safe_name(name)
}
