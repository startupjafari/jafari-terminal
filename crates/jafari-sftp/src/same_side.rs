//! Operations inside one side of the file manager: an empty file created only
//! if its name is free, and copy or move from one folder to another on the
//! same file system (local → local, server → the same server).
//!
//! Nothing here replaces an existing file or folder: every new name is
//! created exclusively (`O_EXCL` locally, `CREATE|EXCLUDE` over SFTP), a move
//! checks its target first, and a name that is taken is either the user's to
//! decide (nothing is done), skipped, or given a free `name (1)` — as the
//! caller's [`ConflictPolicy`] says. Overwriting is never offered.
//!
//! A copy streams the bytes through this process (SFTP has no portable
//! server-side copy) after a scan with limits, so a huge tree is refused
//! before anything is written. Links are never followed.

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::time::{Duration, Instant};

use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use ts_rs::TS;

use crate::local::check_absolute;
use crate::ops::{CancelFlag, Fs, check};
use crate::paths::{
    join_remote, name_remote, normalize_remote, parent_remote, safe_local_name, safe_name,
    unique_name,
};
use crate::{CHUNK, ConflictPolicy, EntryKind, FileEntry, LocalFs, MAX_LIST, RemoteFs};
use crate::{SftpError, SftpResult};

// ---- exclusive create -------------------------------------------------------------------

/// Creates an empty file `name` in `dir`, only if nothing by that name is
/// there (a file, folder or link): [`SftpError::Exists`] otherwise. Returns
/// the new file's path.
pub async fn create_file(fs: &Fs, dir: &str, name: &str) -> SftpResult<String> {
    match fs {
        Fs::Local => {
            let path = check_absolute(dir)?.join(safe_local_name(name)?);
            let shown = path.display().to_string();
            let f = new_local_file(&path, None)
                .await
                .map_err(|e| SftpError::from_io(&shown, e))?;
            f.sync_all()
                .await
                .map_err(|e| SftpError::from_io(&shown, e))?;
            Ok(shown)
        }
        Fs::Remote(r) => {
            let path = join_remote(dir, name)?;
            let mut f = new_remote_file(r, &path, None).await?;
            f.shutdown()
                .await
                .map_err(|e| SftpError::from_io(&path, e))?;
            Ok(path)
        }
    }
}

/// Opens a new local file for writing; fails if the name is taken.
async fn new_local_file(path: &Path, mode: Option<u32>) -> std::io::Result<tokio::fs::File> {
    let mut o = tokio::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(m) = mode {
        o.mode(m & 0o777);
    }
    #[cfg(not(unix))]
    let _ = mode;
    match o.open(path).await {
        // Windows answers «access denied», not «exists», when the name is a
        // folder: report what the user needs to know.
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && path.exists() => Err(
            std::io::Error::new(std::io::ErrorKind::AlreadyExists, e.to_string()),
        ),
        r => r,
    }
}

/// Opens a new remote file for writing (`CREATE|EXCLUDE`); fails with
/// [`SftpError::Exists`] if the name is taken.
async fn new_remote_file(
    r: &RemoteFs,
    path: &str,
    mode: Option<u32>,
) -> SftpResult<russh_sftp::client::fs::File> {
    let mut attrs = russh_sftp::client::fs::Metadata::empty();
    attrs.permissions = mode.map(|m| m & 0o777);
    let opened = r
        .session()
        .open_with_flags_and_attributes(
            path.to_owned(),
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            attrs,
        )
        .await
        .map_err(|e| SftpError::from_sftp(path, e));
    exists_hint(r, path, opened).await
}

/// SFTPv3 has no "already exists" status: OpenSSH answers a refused
/// exclusive create or rename with the generic failure. When the name turns
/// out to be taken, say so.
async fn exists_hint<T>(r: &RemoteFs, path: &str, result: SftpResult<T>) -> SftpResult<T> {
    match result {
        Err(SftpError::Other(msg)) => match r.exists(path).await {
            Ok(true) => Err(SftpError::Exists(path.to_owned())),
            _ => Err(SftpError::Other(msg)),
        },
        other => other,
    }
}

// ---- copy and move ------------------------------------------------------------------------

/// Most entries (files, folders, links) one copy handles.
pub const COPY_MAX_ENTRIES: usize = 50_000;
/// Most bytes one copy on the server streams (they go down and up again).
pub const COPY_MAX_REMOTE_BYTES: u64 = 16 * 1024 * 1024 * 1024;
/// How often progress is reported.
const PROGRESS_EVERY: Duration = Duration::from_millis(150);
/// How many failures a report lists (all are counted).
const REPORT_FAILED: usize = 50;

#[derive(Clone, Copy, Debug)]
pub struct CopyLimits {
    pub entries: usize,
    pub remote_bytes: u64,
}

impl Default for CopyLimits {
    fn default() -> Self {
        Self {
            entries: COPY_MAX_ENTRIES,
            remote_bytes: COPY_MAX_REMOTE_BYTES,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CopyProgress {
    #[ts(type = "number")]
    pub files_done: u64,
    #[ts(type = "number")]
    pub files_total: u64,
    #[ts(type = "number")]
    pub bytes_done: u64,
    #[ts(type = "number")]
    pub bytes_total: u64,
    /// The file being copied now.
    pub current: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CopyReport {
    /// Where each item ended up (copied or moved), in the order given.
    pub placed: Vec<String>,
    #[ts(type = "number")]
    pub files: u64,
    #[ts(type = "number")]
    pub dirs: u64,
    #[ts(type = "number")]
    pub bytes: u64,
    /// Left alone: a taken name the policy said to skip, a link that cannot
    /// be copied here, a device or socket.
    pub skipped: Vec<String>,
    /// What failed, with why (the first 50).
    pub failed: Vec<String>,
    #[ts(type = "number")]
    pub failed_count: u64,
}

impl CopyReport {
    fn fail(&mut self, path: &str, e: &SftpError) {
        self.failed_count += 1;
        if self.failed.len() < REPORT_FAILED {
            self.failed.push(format!("{path}: {e}"));
        }
    }
}

/// Progress sink of a copy or move.
pub type OnProgress<'a> = &'a (dyn Fn(&CopyProgress) + Send + Sync);

/// One top-level item of a copy or move: where it is and where it goes.
#[derive(Clone, Debug)]
struct Planned {
    src: FileEntry,
    dst: String,
}

fn local_name(path: &Path) -> SftpResult<String> {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| SftpError::InvalidPath(path.display().to_string()))
}

/// `dir` + `name`, the name checked by the side's rules.
fn child(fs: &Fs, dir: &str, name: &str) -> SftpResult<String> {
    match fs {
        Fs::Local => Ok(check_absolute(dir)?
            .join(safe_local_name(name)?)
            .display()
            .to_string()),
        Fs::Remote(_) => join_remote(dir, name),
    }
}

/// Whether anything (a link included, not followed) is at `path`.
async fn taken(fs: &Fs, path: &str) -> SftpResult<bool> {
    match fs.stat(path).await {
        Ok(_) => Ok(true),
        Err(SftpError::NotFound(_)) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Real (links resolved) path of a folder that must exist.
async fn real_dir(fs: &Fs, dir: &str) -> SftpResult<String> {
    match fs {
        Fs::Local => {
            let p = check_absolute(dir)?;
            let real = tokio::fs::canonicalize(&p)
                .await
                .map_err(|e| SftpError::from_io(dir, e))?;
            let meta = tokio::fs::metadata(&real)
                .await
                .map_err(|e| SftpError::from_io(dir, e))?;
            if !meta.is_dir() {
                return Err(SftpError::InvalidPath(format!("{dir}: not a folder")));
            }
            Ok(real.display().to_string())
        }
        Fs::Remote(r) => {
            let real = r.resolve(&normalize_remote(dir)?).await?;
            let meta = r
                .session()
                .metadata(real.clone())
                .await
                .map_err(|e| SftpError::from_sftp(dir, e))?;
            if !meta.is_dir() {
                return Err(SftpError::InvalidPath(format!("{dir}: not a folder")));
            }
            Ok(real)
        }
    }
}

/// `inner` is `outer` or somewhere under it (both real paths).
fn within(fs: &Fs, inner: &str, outer: &str) -> bool {
    match fs {
        Fs::Local => Path::new(inner).starts_with(Path::new(outer)),
        Fs::Remote(_) => within_remote(inner, outer),
    }
}

fn within_remote(inner: &str, outer: &str) -> bool {
    inner == outer || outer == "/" || inner.starts_with(&format!("{outer}/"))
}

/// Checks the request and decides every item's destination before anything
/// is changed. `Ask` returns the first taken name as [`SftpError::Exists`]
/// (nothing is done: the user decides); `Skip` leaves such items out;
/// `Rename` keeps both. `Overwrite` is refused.
async fn plan(
    fs: &Fs,
    sources: &[String],
    dest_dir: &str,
    new_name: Option<&str>,
    policy: ConflictPolicy,
    moving: bool,
) -> SftpResult<(Vec<Planned>, Vec<String>)> {
    if sources.is_empty() {
        return Err(SftpError::InvalidPath("nothing to copy or move".into()));
    }
    if new_name.is_some() && sources.len() != 1 {
        return Err(SftpError::InvalidPath(
            "a new name is for one item only".into(),
        ));
    }
    if policy == ConflictPolicy::Overwrite {
        return Err(SftpError::InvalidPath(
            "replacing existing files is not offered for a copy or move in one place".into(),
        ));
    }
    let dest_real = real_dir(fs, dest_dir).await?;
    let dest = match fs {
        Fs::Local => check_absolute(dest_dir)?.display().to_string(),
        Fs::Remote(_) => normalize_remote(dest_dir)?,
    };
    let mut names_in_dest: Option<HashSet<String>> = None;
    let mut planned_names: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    for source in sources {
        let (src, src_name, src_parent) = match fs {
            Fs::Local => {
                let p = check_absolute(source)?;
                let parent = p.parent().ok_or_else(|| {
                    SftpError::InvalidPath("refusing to copy or move a root directory".into())
                })?;
                (
                    p.display().to_string(),
                    local_name(&p)?,
                    parent.display().to_string(),
                )
            }
            Fs::Remote(_) => {
                let p = normalize_remote(source)?;
                if p == "/" {
                    return Err(SftpError::InvalidPath("refusing to copy or move /".into()));
                }
                let name = name_remote(&p).to_owned();
                let parent = parent_remote(&p);
                (p, name, parent)
            }
        };
        let entry = fs.stat(&src).await?;
        // The item's real place: its folder's links resolved, not its own.
        let src_real = child(fs, &real_dir(fs, &src_parent).await?, &src_name)?;
        if entry.kind == EntryKind::Dir && within(fs, &dest_real, &src_real) {
            return Err(SftpError::InvalidPath(format!(
                "{src}: a folder cannot be copied or moved into itself"
            )));
        }
        let mut name = new_name.unwrap_or(&src_name).to_owned();
        match fs {
            Fs::Local => safe_local_name(&name)?,
            Fs::Remote(_) => safe_name(&name)?,
        };
        let mut dst = child(fs, &dest, &name)?;
        let same_place = child(fs, &dest_real, &name)? == src_real;
        if moving && same_place {
            return Err(SftpError::InvalidPath(format!("{src}: already there")));
        }
        if planned_names.contains(&name) || taken(fs, &dst).await? {
            match policy {
                ConflictPolicy::Ask | ConflictPolicy::Overwrite => {
                    return Err(SftpError::Exists(dst));
                }
                ConflictPolicy::Skip => {
                    skipped.push(src);
                    continue;
                }
                ConflictPolicy::Rename => {
                    if names_in_dest.is_none() {
                        let listed = fs.list(&dest).await?;
                        if listed.len() >= MAX_LIST {
                            return Err(SftpError::Limit(format!(
                                "{dest}: too many names to pick a free one"
                            )));
                        }
                        names_in_dest = Some(listed.into_iter().map(|e| e.name).collect());
                    }
                    let known = names_in_dest.as_ref().map_or(&planned_names, |n| n);
                    name = unique_name(&name, |n| known.contains(n) || planned_names.contains(n));
                    dst = child(fs, &dest, &name)?;
                }
            }
        }
        planned_names.insert(name);
        out.push(Planned { src: entry, dst });
    }
    Ok((out, skipped))
}

/// One thing a copy creates.
#[derive(Clone, Debug)]
enum Node {
    Dir {
        dst: String,
        perms: Option<u32>,
    },
    File {
        src: String,
        dst: String,
        size: u64,
        perms: Option<u32>,
        modified: Option<i64>,
    },
    Link {
        src: String,
        dst: String,
    },
}

/// A node and the folder node it goes into (none for a top-level item).
type Scanned = Vec<(Node, Option<usize>)>;

/// Lists what copying `item` creates, parents before children, within the
/// limits; `counted` carries entries and bytes over all items.
async fn scan(
    fs: &Fs,
    item: &Planned,
    cancel: &CancelFlag,
    limits: CopyLimits,
    counted: &mut (usize, u64),
    report: &mut CopyReport,
) -> SftpResult<Scanned> {
    let mut nodes: Scanned = Vec::new();
    let count = |n: &Node, counted: &mut (usize, u64)| -> SftpResult<()> {
        counted.0 += 1;
        if let Node::File { size, .. } = n {
            counted.1 += size;
        }
        if counted.0 > limits.entries {
            return Err(SftpError::Limit(format!(
                "more than {} files and folders",
                limits.entries
            )));
        }
        if matches!(fs, Fs::Remote(_)) && counted.1 > limits.remote_bytes {
            return Err(SftpError::Limit(format!(
                "more than {} GiB on the server",
                limits.remote_bytes / (1024 * 1024 * 1024)
            )));
        }
        Ok(())
    };
    let node_of = |e: &FileEntry, dst: String| match e.kind {
        EntryKind::Dir => Some(Node::Dir {
            dst,
            perms: e.permissions,
        }),
        EntryKind::File => Some(Node::File {
            src: e.path.clone(),
            dst,
            size: e.size,
            perms: e.permissions,
            modified: e.modified,
        }),
        EntryKind::Symlink => Some(Node::Link {
            src: e.path.clone(),
            dst,
        }),
        EntryKind::Other => None,
    };
    let Some(top) = node_of(&item.src, item.dst.clone()) else {
        report.skipped.push(item.src.path.clone());
        return Ok(nodes);
    };
    count(&top, counted)?;
    nodes.push((top, None));
    if item.src.kind != EntryKind::Dir {
        return Ok(nodes);
    }
    let mut queue = VecDeque::from([(0usize, item.src.path.clone(), item.dst.clone())]);
    while let Some((parent, src_dir, dst_dir)) = queue.pop_front() {
        check(cancel)?;
        let entries = match fs.list(&src_dir).await {
            Ok(v) => v,
            Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
            Err(e) => {
                report.fail(&src_dir, &e);
                continue;
            }
        };
        if entries.len() >= MAX_LIST {
            // A listing stops at MAX_LIST: the copy would silently miss files.
            return Err(SftpError::Limit(format!(
                "{src_dir}: more than {MAX_LIST} entries in one folder"
            )));
        }
        for e in entries {
            let dst = match child(fs, &dst_dir, &e.name) {
                Ok(d) => d,
                Err(err) => {
                    report.fail(&e.path, &err);
                    continue;
                }
            };
            let Some(node) = node_of(&e, dst.clone()) else {
                report.skipped.push(e.path.clone());
                continue;
            };
            count(&node, counted)?;
            nodes.push((node, Some(parent)));
            if e.kind == EntryKind::Dir {
                queue.push_back((nodes.len() - 1, e.path, dst));
            }
        }
    }
    Ok(nodes)
}

/// Progress, reported at most every [`PROGRESS_EVERY`].
struct Meter<'a> {
    now: CopyProgress,
    last: Option<Instant>,
    on: OnProgress<'a>,
}

impl Meter<'_> {
    fn tick(&mut self, force: bool) {
        if force || self.last.is_none_or(|t| t.elapsed() >= PROGRESS_EVERY) {
            self.last = Some(Instant::now());
            (self.on)(&self.now);
        }
    }
}

/// Copies bytes in chunks, checking the cancel flag between them.
async fn pump<R, W>(
    input: &mut R,
    output: &mut W,
    src: &str,
    dst: &str,
    cancel: &CancelFlag,
    meter: &mut Meter<'_>,
) -> SftpResult<u64>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; CHUNK];
    let mut done = 0u64;
    loop {
        check(cancel)?;
        let n = input
            .read(&mut buf)
            .await
            .map_err(|e| SftpError::from_io(src, e))?;
        if n == 0 {
            break;
        }
        output
            .write_all(&buf[..n])
            .await
            .map_err(|e| SftpError::from_io(dst, e))?;
        done += n as u64;
        meter.now.bytes_done += n as u64;
        meter.tick(false);
    }
    output
        .shutdown()
        .await
        .map_err(|e| SftpError::from_io(dst, e))?;
    Ok(done)
}

fn mtime(t: Option<i64>) -> Option<std::time::SystemTime> {
    let secs = u64::try_from(t?).ok()?;
    Some(std::time::UNIX_EPOCH + Duration::from_secs(secs))
}

/// Copies one file to a new name (never over an existing one), keeping its
/// mode and modification time where it can. A partial copy is removed.
async fn copy_file(
    fs: &Fs,
    src: &str,
    dst: &str,
    perms: Option<u32>,
    modified: Option<i64>,
    cancel: &CancelFlag,
    meter: &mut Meter<'_>,
) -> SftpResult<u64> {
    match fs {
        Fs::Local => {
            let mut input = tokio::fs::File::open(src)
                .await
                .map_err(|e| SftpError::from_io(src, e))?;
            let mut output = new_local_file(Path::new(dst), perms)
                .await
                .map_err(|e| SftpError::from_io(dst, e))?;
            let copied = pump(&mut input, &mut output, src, dst, cancel, meter).await;
            let copied = match copied {
                Ok(n) => n,
                Err(e) => {
                    drop(output);
                    let _ = tokio::fs::remove_file(dst).await;
                    return Err(e);
                }
            };
            let output = output.into_std().await;
            if let Some(t) = mtime(modified) {
                let _ = output.set_modified(t);
            }
            drop(output);
            if let Some(m) = perms {
                let _ = LocalFs.chmod(dst, m).await;
            }
            Ok(copied)
        }
        Fs::Remote(r) => {
            let mut input = r
                .session()
                .open(src.to_owned())
                .await
                .map_err(|e| SftpError::from_sftp(src, e))?;
            let mut output = new_remote_file(r, dst, perms).await?;
            let copied = pump(&mut input, &mut output, src, dst, cancel, meter).await;
            drop(output);
            let copied = match copied {
                Ok(n) => n,
                Err(e) => {
                    r.discard(dst).await;
                    return Err(e);
                }
            };
            let mut attrs = russh_sftp::client::fs::Metadata::empty();
            attrs.permissions = perms.map(|m| m & 0o7777);
            if let Some(t) = modified.and_then(|t| u32::try_from(t).ok()) {
                attrs.atime = Some(t);
                attrs.mtime = Some(t);
            }
            let _ = r.session().set_metadata(dst.to_owned(), attrs).await;
            Ok(copied)
        }
    }
}

/// Creates a new folder (never an existing one).
async fn make_dir(fs: &Fs, dst: &str) -> SftpResult<()> {
    match fs {
        Fs::Local => tokio::fs::create_dir(dst)
            .await
            .map_err(|e| SftpError::from_io(dst, e)),
        Fs::Remote(r) => {
            let made = r
                .session()
                .create_dir(dst.to_owned())
                .await
                .map_err(|e| SftpError::from_sftp(dst, e));
            exists_hint(r, dst, made).await
        }
    }
}

/// Recreates a link with the same target (local, Unix). SFTP's symlink
/// request has its arguments swapped by OpenSSH, so server links are skipped
/// rather than risk a wrong link; Windows links need privileges.
async fn copy_link(fs: &Fs, src: &str, dst: &str) -> SftpResult<bool> {
    match fs {
        #[cfg(unix)]
        Fs::Local => {
            let target = tokio::fs::read_link(src)
                .await
                .map_err(|e| SftpError::from_io(src, e))?;
            tokio::fs::symlink(&target, dst)
                .await
                .map_err(|e| SftpError::from_io(dst, e))?;
            Ok(true)
        }
        _ => {
            let _ = (src, dst);
            Ok(false)
        }
    }
}

/// Copies the scanned nodes. A node whose folder could not be made is left
/// out (its folder's failure is reported once).
async fn copy_nodes(
    fs: &Fs,
    nodes: &Scanned,
    cancel: &CancelFlag,
    meter: &mut Meter<'_>,
    report: &mut CopyReport,
) -> SftpResult<()> {
    let mut made = vec![false; nodes.len()];
    let mut dir_modes: Vec<(String, u32)> = Vec::new();
    for (i, (node, parent)) in nodes.iter().enumerate() {
        check(cancel)?;
        if parent.is_some_and(|p| !made[p]) {
            continue;
        }
        let r = match node {
            Node::Dir { dst, perms, .. } => make_dir(fs, dst).await.map(|()| {
                report.dirs += 1;
                if let Some(m) = perms {
                    dir_modes.push((dst.clone(), *m));
                }
            }),
            Node::File {
                src,
                dst,
                perms,
                modified,
                ..
            } => {
                meter.now.current = Some(src.clone());
                meter.tick(false);
                let r = copy_file(fs, src, dst, *perms, *modified, cancel, meter).await;
                if r.is_ok() {
                    meter.now.files_done += 1;
                }
                r.map(|n| {
                    report.files += 1;
                    report.bytes += n;
                })
            }
            Node::Link { src, dst } => copy_link(fs, src, dst).await.map(|copied| {
                if !copied {
                    report.skipped.push(src.clone());
                }
            }),
        };
        match r {
            Ok(()) => made[i] = true,
            Err(e @ (SftpError::Cancelled | SftpError::Disconnected)) => return Err(e),
            Err(e) => {
                let at = match node {
                    Node::Dir { dst, .. } | Node::File { dst, .. } | Node::Link { dst, .. } => dst,
                };
                report.fail(at, &e);
            }
        }
    }
    // Folder modes last: a read-only folder would refuse its own contents.
    for (dst, m) in dir_modes.into_iter().rev() {
        let _ = fs.chmod(&dst, m).await;
    }
    meter.tick(true);
    Ok(())
}

/// Scans every item first (so limits refuse a huge copy before anything is
/// written), then copies them.
async fn copy_planned(
    fs: &Fs,
    items: &[Planned],
    cancel: &CancelFlag,
    limits: CopyLimits,
    on_progress: OnProgress<'_>,
    report: &mut CopyReport,
) -> SftpResult<()> {
    let mut counted = (0usize, 0u64);
    let mut scanned = Vec::with_capacity(items.len());
    for item in items {
        scanned.push(scan(fs, item, cancel, limits, &mut counted, report).await?);
    }
    let mut meter = Meter {
        now: CopyProgress {
            files_total: scanned
                .iter()
                .flatten()
                .filter(|(n, _)| matches!(n, Node::File { .. }))
                .count() as u64,
            bytes_total: counted.1,
            ..CopyProgress::default()
        },
        last: None,
        on: on_progress,
    };
    meter.tick(true);
    for (item, nodes) in items.iter().zip(&scanned) {
        if nodes.is_empty() {
            continue;
        }
        copy_nodes(fs, nodes, cancel, &mut meter, report).await?;
        // The top item exists: it was placed, even if some of it failed.
        if taken(fs, &item.dst).await.unwrap_or(false) {
            report.placed.push(item.dst.clone());
        }
    }
    Ok(())
}

/// Copies `sources` into `dest_dir` (as `new_name` when one item). Folders
/// are copied with all they hold; nothing existing is replaced (see
/// [`ConflictPolicy`] handling in the module docs). A cancelled copy keeps
/// what was finished and removes the file it was writing.
#[allow(clippy::too_many_arguments)]
pub async fn copy_entries(
    fs: &Fs,
    sources: &[String],
    dest_dir: &str,
    new_name: Option<&str>,
    policy: ConflictPolicy,
    cancel: &CancelFlag,
    limits: CopyLimits,
    on_progress: OnProgress<'_>,
) -> SftpResult<CopyReport> {
    let (items, skipped) = plan(fs, sources, dest_dir, new_name, policy, false).await?;
    let mut report = CopyReport {
        skipped,
        ..CopyReport::default()
    };
    copy_planned(fs, &items, cancel, limits, on_progress, &mut report).await?;
    Ok(report)
}

/// Renames `src` to `dst` unless something is at `dst`.
async fn rename_new(fs: &Fs, src: &str, dst: &str) -> SftpResult<()> {
    if taken(fs, dst).await? {
        return Err(SftpError::Exists(dst.to_owned()));
    }
    match fs {
        Fs::Local => tokio::fs::rename(src, dst)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::CrossesDevices => SftpError::Other(CROSS_DEVICE.into()),
                _ => SftpError::from_io(src, e),
            }),
        // Plain SFTPv3 rename: OpenSSH refuses an existing target (unlike
        // posix-rename, which replaces it).
        Fs::Remote(r) => {
            let moved = r
                .session()
                .rename(src.to_owned(), dst.to_owned())
                .await
                .map_err(|e| SftpError::from_sftp(src, e));
            exists_hint(r, dst, moved).await
        }
    }
}

const CROSS_DEVICE: &str = "cross-device";

/// Moves `sources` into `dest_dir` (as `new_name` when one item): a rename,
/// refused where the destination name is taken. Locally, a move to another
/// disk copies the item and deletes the original only if all of it was
/// copied.
#[allow(clippy::too_many_arguments)]
pub async fn move_entries(
    fs: &Fs,
    sources: &[String],
    dest_dir: &str,
    new_name: Option<&str>,
    policy: ConflictPolicy,
    cancel: &CancelFlag,
    limits: CopyLimits,
    on_progress: OnProgress<'_>,
) -> SftpResult<CopyReport> {
    let (items, skipped) = plan(fs, sources, dest_dir, new_name, policy, true).await?;
    let mut report = CopyReport {
        skipped,
        ..CopyReport::default()
    };
    for item in items {
        check(cancel)?;
        match rename_new(fs, &item.src.path, &item.dst).await {
            Ok(()) => {
                match item.src.kind {
                    EntryKind::Dir => report.dirs += 1,
                    _ => {
                        report.files += 1;
                        report.bytes += item.src.size;
                    }
                }
                report.placed.push(item.dst);
            }
            Err(SftpError::Other(m)) if m == CROSS_DEVICE && matches!(fs, Fs::Local) => {
                let before = report.failed_count;
                let placed = report.placed.len();
                copy_planned(
                    fs,
                    std::slice::from_ref(&item),
                    cancel,
                    limits,
                    on_progress,
                    &mut report,
                )
                .await?;
                if report.failed_count == before && report.placed.len() > placed {
                    if let Err(e) = LocalFs.remove(&item.src.path).await {
                        report.fail(&item.src.path, &e);
                    }
                } else {
                    report.fail(
                        &item.src.path,
                        &SftpError::Other(
                            "not all of it was copied to the other disk; the original is kept"
                                .into(),
                        ),
                    );
                }
            }
            Err(e @ SftpError::Disconnected) => return Err(e),
            Err(e) => report.fail(&item.src.path, &e),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use super::*;

    fn flag() -> CancelFlag {
        Arc::new(AtomicBool::new(false))
    }

    fn quiet() -> impl Fn(&CopyProgress) + Send + Sync {
        |_: &CopyProgress| {}
    }

    fn s(p: &Path) -> String {
        p.display().to_string()
    }

    fn write(root: &Path, rel: &str, body: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    async fn copy(
        sources: &[String],
        dest: &Path,
        name: Option<&str>,
        policy: ConflictPolicy,
    ) -> SftpResult<CopyReport> {
        copy_entries(
            &Fs::Local,
            sources,
            &s(dest),
            name,
            policy,
            &flag(),
            CopyLimits::default(),
            &quiet(),
        )
        .await
    }

    async fn mv(
        sources: &[String],
        dest: &Path,
        name: Option<&str>,
        policy: ConflictPolicy,
    ) -> SftpResult<CopyReport> {
        move_entries(
            &Fs::Local,
            sources,
            &s(dest),
            name,
            policy,
            &flag(),
            CopyLimits::default(),
            &quiet(),
        )
        .await
    }

    #[tokio::test]
    async fn create_file_never_replaces() {
        let tmp = tempfile::tempdir().unwrap();
        let root = s(tmp.path());
        let made = create_file(&Fs::Local, &root, "new.txt").await.unwrap();
        assert_eq!(std::fs::read(&made).unwrap(), b"");
        // Taken by a file with contents: refused, the contents stay.
        std::fs::write(&made, "keep").unwrap();
        assert!(matches!(
            create_file(&Fs::Local, &root, "new.txt").await,
            Err(SftpError::Exists(_))
        ));
        assert_eq!(std::fs::read_to_string(&made).unwrap(), "keep");
        // Taken by a folder.
        std::fs::create_dir(tmp.path().join("d")).unwrap();
        assert!(matches!(
            create_file(&Fs::Local, &root, "d").await,
            Err(SftpError::Exists(_))
        ));
        // Names are single components; the folder must be absolute.
        assert!(matches!(
            create_file(&Fs::Local, &root, "../x").await,
            Err(SftpError::InvalidPath(_))
        ));
        assert!(matches!(
            create_file(&Fs::Local, "relative", "x").await,
            Err(SftpError::InvalidPath(_))
        ));
        assert!(matches!(
            create_file(&Fs::Local, &s(&tmp.path().join("missing")), "x").await,
            Err(SftpError::NotFound(_))
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_file_does_not_follow_a_dangling_link() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside.txt");
        std::os::unix::fs::symlink(&outside, tmp.path().join("link")).unwrap();
        assert!(matches!(
            create_file(&Fs::Local, &s(tmp.path()), "link").await,
            Err(SftpError::Exists(_))
        ));
        assert!(!outside.exists(), "the link's target was not created");
    }

    #[tokio::test]
    async fn copy_files_and_trees_into_another_folder() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "src/a.txt", "alpha");
        write(tmp.path(), "src/tree/b.txt", "beta");
        write(tmp.path(), "src/tree/deep/c.txt", "gamma");
        std::fs::create_dir(tmp.path().join("src/tree/empty")).unwrap();
        std::fs::create_dir(tmp.path().join("dst")).unwrap();
        let dst = tmp.path().join("dst");
        let seen = Arc::new(Mutex::new(Vec::<CopyProgress>::new()));
        let sink = {
            let seen = seen.clone();
            move |p: &CopyProgress| seen.lock().unwrap().push(p.clone())
        };
        let r = copy_entries(
            &Fs::Local,
            &[
                s(&tmp.path().join("src/a.txt")),
                s(&tmp.path().join("src/tree")),
            ],
            &s(&dst),
            None,
            ConflictPolicy::Ask,
            &flag(),
            CopyLimits::default(),
            &sink,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "alpha");
        assert_eq!(
            std::fs::read_to_string(dst.join("tree/deep/c.txt")).unwrap(),
            "gamma"
        );
        assert!(dst.join("tree/empty").is_dir());
        assert_eq!((r.files, r.dirs, r.bytes), (3, 3, 14));
        assert_eq!(r.placed, [s(&dst.join("a.txt")), s(&dst.join("tree"))]);
        assert!(r.failed.is_empty());
        // The sources are untouched.
        assert!(tmp.path().join("src/tree/b.txt").exists());
        let last = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!((last.files_done, last.files_total), (3, 3));
        assert_eq!((last.bytes_done, last.bytes_total), (14, 14));
    }

    #[tokio::test]
    async fn copy_conflicts_follow_the_policy_and_never_overwrite() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "a.txt", "new");
        write(tmp.path(), "b.txt", "b");
        write(tmp.path(), "dst/a.txt", "old");
        let dst = tmp.path().join("dst");
        let both = [s(&tmp.path().join("a.txt")), s(&tmp.path().join("b.txt"))];
        // Ask: nothing is done, the taken name is returned.
        assert!(matches!(
            copy(&both, &dst, None, ConflictPolicy::Ask).await,
            Err(SftpError::Exists(p)) if p.ends_with("a.txt")
        ));
        assert!(!dst.join("b.txt").exists(), "nothing was copied");
        // Overwrite is not offered.
        assert!(matches!(
            copy(&both, &dst, None, ConflictPolicy::Overwrite).await,
            Err(SftpError::InvalidPath(_))
        ));
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "old");
        // Skip.
        let r = copy(&both, &dst, None, ConflictPolicy::Skip).await.unwrap();
        assert_eq!(r.skipped, [both[0].clone()]);
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "old");
        assert!(dst.join("b.txt").exists());
        // Keep both.
        let r = copy(&both[..1], &dst, None, ConflictPolicy::Rename)
            .await
            .unwrap();
        assert_eq!(r.placed, [s(&dst.join("a (1).txt"))]);
        assert_eq!(
            std::fs::read_to_string(dst.join("a (1).txt")).unwrap(),
            "new"
        );
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "old");
    }

    #[tokio::test]
    async fn copy_in_the_same_folder_needs_a_new_name() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "conf.yml", "x: 1");
        let src = [s(&tmp.path().join("conf.yml"))];
        assert!(matches!(
            copy(&src, tmp.path(), None, ConflictPolicy::Ask).await,
            Err(SftpError::Exists(_))
        ));
        let r = copy(&src, tmp.path(), Some("conf.copy.yml"), ConflictPolicy::Ask)
            .await
            .unwrap();
        assert_eq!(r.files, 1);
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("conf.copy.yml")).unwrap(),
            "x: 1"
        );
        // A duplicate next to the original.
        copy(&src, tmp.path(), None, ConflictPolicy::Rename)
            .await
            .unwrap();
        assert!(tmp.path().join("conf (1).yml").exists());
    }

    #[tokio::test]
    async fn requests_are_checked_before_anything_changes() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "d/inner/f", "x");
        write(tmp.path(), "f.txt", "x");
        let d = s(&tmp.path().join("d"));
        // Into itself or below it.
        for dest in [tmp.path().join("d"), tmp.path().join("d/inner")] {
            assert!(matches!(
                copy(
                    std::slice::from_ref(&d),
                    &dest,
                    Some("x"),
                    ConflictPolicy::Rename
                )
                .await,
                Err(SftpError::InvalidPath(_))
            ));
            assert!(matches!(
                mv(
                    std::slice::from_ref(&d),
                    &dest,
                    Some("x"),
                    ConflictPolicy::Rename
                )
                .await,
                Err(SftpError::InvalidPath(_))
            ));
        }
        // Destination missing or a file.
        assert!(matches!(
            copy(
                std::slice::from_ref(&d),
                &tmp.path().join("nope"),
                None,
                ConflictPolicy::Ask
            )
            .await,
            Err(SftpError::NotFound(_))
        ));
        assert!(matches!(
            copy(
                std::slice::from_ref(&d),
                &tmp.path().join("f.txt"),
                None,
                ConflictPolicy::Ask
            )
            .await,
            Err(SftpError::InvalidPath(_))
        ));
        // Nothing, a new name for several items, a bad name, a missing source.
        assert!(
            copy(&[], tmp.path(), None, ConflictPolicy::Ask)
                .await
                .is_err()
        );
        assert!(matches!(
            copy(
                &[d.clone(), s(&tmp.path().join("f.txt"))],
                tmp.path(),
                Some("n"),
                ConflictPolicy::Rename
            )
            .await,
            Err(SftpError::InvalidPath(_))
        ));
        assert!(matches!(
            copy(
                std::slice::from_ref(&d),
                tmp.path(),
                Some("../up"),
                ConflictPolicy::Ask
            )
            .await,
            Err(SftpError::InvalidPath(_))
        ));
        assert!(matches!(
            copy(
                &[s(&tmp.path().join("ghost"))],
                tmp.path(),
                Some("g"),
                ConflictPolicy::Ask
            )
            .await,
            Err(SftpError::NotFound(_))
        ));
        // A relative path.
        assert!(matches!(
            copy(&["relative".into()], tmp.path(), None, ConflictPolicy::Ask).await,
            Err(SftpError::InvalidPath(_))
        ));
        // A root is never copied or moved.
        let root = std::path::Path::new(&std::env::temp_dir())
            .ancestors()
            .last()
            .unwrap()
            .to_path_buf();
        assert!(matches!(
            mv(&[s(&root)], tmp.path(), None, ConflictPolicy::Ask).await,
            Err(SftpError::InvalidPath(_))
        ));
        assert!(!tmp.path().join("x").exists());
    }

    #[tokio::test]
    async fn limits_refuse_before_writing() {
        let tmp = tempfile::tempdir().unwrap();
        for i in 0..5 {
            write(tmp.path(), &format!("src/f{i}"), "x");
        }
        std::fs::create_dir(tmp.path().join("dst")).unwrap();
        let r = copy_entries(
            &Fs::Local,
            &[s(&tmp.path().join("src"))],
            &s(&tmp.path().join("dst")),
            None,
            ConflictPolicy::Ask,
            &flag(),
            CopyLimits {
                entries: 3,
                remote_bytes: u64::MAX,
            },
            &quiet(),
        )
        .await;
        assert!(matches!(r, Err(SftpError::Limit(_))), "{r:?}");
        assert!(!tmp.path().join("dst/src").exists(), "nothing was written");
    }

    #[tokio::test]
    async fn cancel_stops_and_removes_the_partial_file() {
        let tmp = tempfile::tempdir().unwrap();
        // Several chunks, so the flag is seen mid-file.
        let big = tmp.path().join("big.bin");
        std::fs::write(&big, vec![7u8; CHUNK * 4]).unwrap();
        std::fs::create_dir(tmp.path().join("dst")).unwrap();
        let cancel = flag();
        let sink = {
            let cancel = cancel.clone();
            move |p: &CopyProgress| {
                if p.bytes_done > 0 {
                    cancel.store(true, Ordering::Relaxed);
                }
            }
        };
        // A fresh meter reports the first chunk at once: the flag is set
        // after it and seen before the second.
        let mut meter = Meter {
            now: CopyProgress::default(),
            last: None,
            on: &sink,
        };
        let dst = tmp.path().join("dst/big.bin");
        let r = copy_file(
            &Fs::Local,
            &s(&big),
            &s(&dst),
            None,
            None,
            &cancel,
            &mut meter,
        )
        .await;
        assert!(matches!(r, Err(SftpError::Cancelled)), "{r:?}");
        assert!(meter.now.bytes_done > 0 && meter.now.bytes_done < 4 * CHUNK as u64);
        assert!(!dst.exists(), "the partial copy is removed");
        // Cancelled before the start: nothing is written.
        let r = copy_entries(
            &Fs::Local,
            &[s(&big)],
            &s(&tmp.path().join("dst")),
            None,
            ConflictPolicy::Ask,
            &cancel,
            CopyLimits::default(),
            &quiet(),
        )
        .await;
        assert!(matches!(r, Err(SftpError::Cancelled)));
        assert!(!dst.exists());
    }

    #[tokio::test]
    async fn move_renames_and_refuses_a_taken_name() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "a.txt", "a");
        write(tmp.path(), "d/inner.txt", "i");
        write(tmp.path(), "dst/a.txt", "old");
        let dst = tmp.path().join("dst");
        let a = s(&tmp.path().join("a.txt"));
        let d = s(&tmp.path().join("d"));
        assert!(matches!(
            mv(std::slice::from_ref(&a), &dst, None, ConflictPolicy::Ask).await,
            Err(SftpError::Exists(_))
        ));
        assert!(tmp.path().join("a.txt").exists());
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "old");
        // Moving to where it already is.
        assert!(matches!(
            mv(
                std::slice::from_ref(&a),
                tmp.path(),
                None,
                ConflictPolicy::Rename
            )
            .await,
            Err(SftpError::InvalidPath(_))
        ));
        let r = mv(&[a.clone(), d.clone()], &dst, None, ConflictPolicy::Rename)
            .await
            .unwrap();
        assert_eq!(r.placed, [s(&dst.join("a (1).txt")), s(&dst.join("d"))]);
        assert_eq!((r.files, r.dirs), (1, 1));
        assert!(!tmp.path().join("a.txt").exists() && !tmp.path().join("d").exists());
        assert_eq!(
            std::fs::read_to_string(dst.join("d/inner.txt")).unwrap(),
            "i"
        );
        // A move with a new name is a rename.
        let r = mv(&[s(&dst.join("d"))], &dst, Some("e"), ConflictPolicy::Ask)
            .await
            .unwrap();
        assert_eq!(r.placed, [s(&dst.join("e"))]);
    }

    #[test]
    fn containment_is_by_component() {
        let fs = Fs::Local;
        let tmp = std::env::temp_dir();
        let a = tmp.join("a");
        assert!(within(&fs, &s(&a.join("b")), &s(&a)));
        assert!(within(&fs, &s(&a), &s(&a)));
        assert!(!within(&fs, &s(&tmp.join("ab")), &s(&a)));
        assert!(within_remote("/srv/app/data", "/srv/app"));
        assert!(within_remote("/srv/app", "/srv/app"));
        assert!(within_remote("/anything", "/"));
        assert!(!within_remote("/srv/application", "/srv/app"));
        assert!(!within_remote("/srv", "/srv/app"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_are_copied_as_links_and_modes_kept() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "src/run.sh", "echo");
        std::fs::set_permissions(
            tmp.path().join("src/run.sh"),
            std::fs::Permissions::from_mode(0o750),
        )
        .unwrap();
        std::os::unix::fs::symlink("/etc", tmp.path().join("src/etc-link")).unwrap();
        std::fs::create_dir(tmp.path().join("dst")).unwrap();
        let r = copy(
            &[s(&tmp.path().join("src"))],
            &tmp.path().join("dst"),
            None,
            ConflictPolicy::Ask,
        )
        .await
        .unwrap();
        let link = tmp.path().join("dst/src/etc-link");
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(std::fs::read_link(&link).unwrap(), Path::new("/etc"));
        assert_eq!(
            std::fs::metadata(tmp.path().join("dst/src/run.sh"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o750
        );
        assert_eq!(r.files, 1, "a link is not counted as a copied file");
        assert!(r.skipped.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_to_the_source_does_not_hide_a_copy_into_itself() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "d/f", "x");
        // `alias` is the same folder as `d`.
        std::os::unix::fs::symlink(tmp.path().join("d"), tmp.path().join("alias")).unwrap();
        assert!(matches!(
            copy(
                &[s(&tmp.path().join("d"))],
                &tmp.path().join("alias"),
                Some("x"),
                ConflictPolicy::Ask
            )
            .await,
            Err(SftpError::InvalidPath(_))
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_unreadable_file_is_reported_and_the_rest_copied() {
        use std::os::unix::fs::PermissionsExt;
        if std::env::var("USER").is_ok_and(|u| u == "root") {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "src/ok.txt", "ok");
        write(tmp.path(), "src/secret.txt", "no");
        let secret = tmp.path().join("src/secret.txt");
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o000)).unwrap();
        std::fs::create_dir(tmp.path().join("dst")).unwrap();
        let r = copy(
            &[s(&tmp.path().join("src"))],
            &tmp.path().join("dst"),
            None,
            ConflictPolicy::Ask,
        )
        .await
        .unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(r.failed_count, 1, "{:?}", r.failed);
        assert!(tmp.path().join("dst/src/ok.txt").exists());
        assert!(!tmp.path().join("dst/src/secret.txt").exists());
    }
}
