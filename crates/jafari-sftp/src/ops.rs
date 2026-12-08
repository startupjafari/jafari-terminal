//! Operations over a whole tree or a file's contents, the same for both
//! sides: file search, directory comparison with a sync plan, recursive
//! permissions and the text editor's read/save.
//!
//! The tree walks follow the crate's rules: links are never followed, names
//! come from listings (already checked), and every walk has a limit and a
//! cancel flag, so a huge or hostile tree cannot hold the app.

use std::collections::{BTreeMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use ts_rs::TS;

use crate::local::check_absolute;
use crate::paths::{
    join_remote, name_remote, normalize_remote, parent_remote, part_name, safe_name,
};
use crate::{EntryKind, FileEntry, LocalFs, RemoteFs, SftpError, SftpResult};

// Create, copy and move inside one side live in `same_side`; they are part
// of the same operation set.
pub use crate::same_side::{
    COPY_MAX_ENTRIES, COPY_MAX_REMOTE_BYTES, CopyLimits, CopyProgress, CopyReport, OnProgress,
    copy_entries, create_file, move_entries,
};

/// Which file system an operation runs on.
#[derive(Clone, Debug)]
pub enum Fs {
    Local,
    Remote(RemoteFs),
}

/// Set by the caller to stop a walk; checked once per directory.
pub type CancelFlag = Arc<AtomicBool>;

pub(crate) fn check(cancel: &CancelFlag) -> SftpResult<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(SftpError::Cancelled)
    } else {
        Ok(())
    }
}

impl Fs {
    pub async fn list(&self, dir: &str) -> SftpResult<Vec<FileEntry>> {
        match self {
            Self::Local => LocalFs.list(dir).await,
            Self::Remote(r) => r.list(dir).await,
        }
    }

    pub async fn stat(&self, path: &str) -> SftpResult<FileEntry> {
        match self {
            Self::Local => LocalFs.stat(path).await,
            Self::Remote(r) => r.stat(path).await,
        }
    }

    pub async fn chmod(&self, path: &str, mode: u32) -> SftpResult<()> {
        match self {
            Self::Local => LocalFs.chmod(path, mode).await,
            Self::Remote(r) => r.chmod(path, mode).await,
        }
    }

    /// `path` + one `/`-separated relative path, every component checked.
    pub fn join_rel(&self, root: &str, rel: &str) -> SftpResult<String> {
        let parts = rel_parts(rel)?;
        match self {
            Self::Local => {
                let mut p = check_absolute(root)?;
                for c in parts {
                    p.push(crate::paths::safe_local_name(c)?);
                }
                Ok(p.display().to_string())
            }
            Self::Remote(_) => {
                let mut p = normalize_remote(root)?;
                for c in parts {
                    p = join_remote(&p, c)?;
                }
                Ok(p)
            }
        }
    }

    /// The directory `path` is in.
    pub fn parent(&self, path: &str) -> String {
        match self {
            Self::Local => PathBuf::from(path)
                .parent()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| path.to_owned()),
            Self::Remote(_) => parent_remote(path),
        }
    }
}

/// Components of a relative path from the UI (`a/b/c`): each a safe name.
fn rel_parts(rel: &str) -> SftpResult<Vec<&str>> {
    if rel.is_empty() {
        return Ok(Vec::new());
    }
    rel.split('/').map(safe_name).collect()
}

// ---- search -------------------------------------------------------------------

/// Most matches one search returns.
pub const SEARCH_MAX_RESULTS: usize = 1000;
/// Most directories one search (or one side of a comparison) lists.
pub const WALK_MAX_DIRS: usize = 20_000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchResult {
    pub matches: Vec<FileEntry>,
    /// A limit was reached: there may be more.
    pub truncated: bool,
    /// Directories that could not be listed (no permission, vanished).
    pub skipped: Vec<String>,
    #[ts(type = "number")]
    pub scanned_dirs: u64,
}

/// A name pattern: `*` and `?` wildcards when present, else a substring;
/// case is ignored either way.
#[derive(Clone, Debug)]
pub struct NamePattern {
    lower: Vec<char>,
    glob: bool,
}

impl NamePattern {
    pub fn new(pattern: &str) -> SftpResult<Self> {
        let p = pattern.trim();
        if p.is_empty() {
            return Err(SftpError::InvalidPath("empty search pattern".into()));
        }
        Ok(Self {
            lower: p.to_lowercase().chars().collect(),
            glob: p.contains(['*', '?']),
        })
    }

    pub fn matches(&self, name: &str) -> bool {
        let name: Vec<char> = name.to_lowercase().chars().collect();
        if self.glob {
            glob_match(&self.lower, &name)
        } else {
            let n = self.lower.len();
            n <= name.len() && name.windows(n).any(|w| w == self.lower.as_slice())
        }
    }
}

/// Iterative wildcard match with backtracking to the last `*` (linear-ish,
/// no recursion: a hostile pattern cannot blow the stack).
fn glob_match(p: &[char], s: &[char]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while si < s.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == s[si]) {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, si));
            pi += 1;
        } else if let Some((sp, ss)) = star {
            pi = sp + 1;
            si = ss + 1;
            star = Some((sp, ss + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

fn hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// Finds entries under `root` whose name matches `pattern`, breadth first.
pub async fn search(
    fs: &Fs,
    root: &str,
    pattern: &str,
    include_hidden: bool,
    cancel: &CancelFlag,
) -> SftpResult<SearchResult> {
    search_with_limits(
        fs,
        root,
        pattern,
        include_hidden,
        cancel,
        SEARCH_MAX_RESULTS,
        WALK_MAX_DIRS,
    )
    .await
}

pub(crate) async fn search_with_limits(
    fs: &Fs,
    root: &str,
    pattern: &str,
    include_hidden: bool,
    cancel: &CancelFlag,
    max_results: usize,
    max_dirs: usize,
) -> SftpResult<SearchResult> {
    let pat = NamePattern::new(pattern)?;
    // The root itself must be listable: that error is the user's to see.
    let first = fs.list(root).await?;
    let mut out = SearchResult {
        matches: Vec::new(),
        truncated: false,
        skipped: Vec::new(),
        scanned_dirs: 1,
    };
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut batch = Some(first);
    loop {
        check(cancel)?;
        let entries = match batch.take() {
            Some(b) => b,
            None => {
                let Some(dir) = queue.pop_front() else { break };
                if out.scanned_dirs as usize >= max_dirs {
                    out.truncated = true;
                    break;
                }
                out.scanned_dirs += 1;
                match fs.list(&dir).await {
                    Ok(e) => e,
                    Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
                    Err(_) => {
                        out.skipped.push(dir);
                        continue;
                    }
                }
            }
        };
        for e in entries {
            if !include_hidden && hidden(&e.name) {
                continue;
            }
            if pat.matches(&e.name) {
                if out.matches.len() >= max_results {
                    out.truncated = true;
                    return Ok(out);
                }
                out.matches.push(e.clone());
            }
            if e.kind == EntryKind::Dir {
                queue.push_back(e.path);
            }
        }
    }
    Ok(out)
}

// ---- compare and sync ---------------------------------------------------------

/// Modification times closer than this are the same (FAT keeps 2 s).
const MTIME_SLACK: i64 = 2;
/// Most differences one comparison reports.
pub const COMPARE_MAX_ENTRIES: usize = 50_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DiffKind {
    /// Only on the left (local) side; a directory is not descended.
    OnlyLeft,
    OnlyRight,
    /// Two files of different size or modification time, or two links to
    /// different targets.
    Different,
    /// A file on one side, a directory on the other: left to the user.
    TypeMismatch,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiffEntry {
    /// Path under both roots, `/`-separated.
    pub rel: String,
    pub kind: DiffKind,
    pub left: Option<FileEntry>,
    pub right: Option<FileEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CompareResult {
    pub left_root: String,
    pub right_root: String,
    pub entries: Vec<DiffEntry>,
    /// Files (and links) equal on both sides.
    #[ts(type = "number")]
    pub same: u64,
    pub truncated: bool,
    /// Directories that could not be listed on either side.
    pub skipped: Vec<String>,
}

fn differs(a: &FileEntry, b: &FileEntry) -> bool {
    match (a.kind, b.kind) {
        (EntryKind::File, EntryKind::File) => {
            a.size != b.size
                || match (a.modified, b.modified) {
                    (Some(x), Some(y)) => (x - y).abs() > MTIME_SLACK,
                    _ => false,
                }
        }
        (EntryKind::Symlink, EntryKind::Symlink) => a.link_target != b.link_target,
        _ => false,
    }
}

fn join_rel(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_owned()
    } else {
        format!("{base}/{name}")
    }
}

/// Compares two trees by name, size and modification time.
pub async fn compare(
    left: &Fs,
    left_root: &str,
    right: &Fs,
    right_root: &str,
    include_hidden: bool,
    cancel: &CancelFlag,
) -> SftpResult<CompareResult> {
    // Both roots must be listable: their errors are the user's to see.
    let l0 = left.list(left_root).await?;
    let r0 = right.list(right_root).await?;
    let mut out = CompareResult {
        left_root: left_root.to_owned(),
        right_root: right_root.to_owned(),
        entries: Vec::new(),
        same: 0,
        truncated: false,
        skipped: Vec::new(),
    };
    let mut queue: VecDeque<(String, String, String)> = VecDeque::new();
    let mut batch = Some((String::new(), l0, r0));
    let mut dirs = 1usize;
    loop {
        check(cancel)?;
        let (rel, ls, rs) = match batch.take() {
            Some(b) => b,
            None => {
                let Some((rel, lp, rp)) = queue.pop_front() else {
                    break;
                };
                if dirs >= WALK_MAX_DIRS {
                    out.truncated = true;
                    break;
                }
                dirs += 1;
                let ls = match left.list(&lp).await {
                    Ok(v) => v,
                    Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
                    Err(_) => {
                        out.skipped.push(lp);
                        continue;
                    }
                };
                let rs = match right.list(&rp).await {
                    Ok(v) => v,
                    Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
                    Err(_) => {
                        out.skipped.push(rp);
                        continue;
                    }
                };
                (rel, ls, rs)
            }
        };
        let keep = |e: &FileEntry| include_hidden || !hidden(&e.name);
        let mut by_name: BTreeMap<String, (Option<FileEntry>, Option<FileEntry>)> = BTreeMap::new();
        for e in ls.into_iter().filter(keep) {
            let name = e.name.clone();
            by_name.entry(name).or_default().0 = Some(e);
        }
        for e in rs.into_iter().filter(keep) {
            let name = e.name.clone();
            by_name.entry(name).or_default().1 = Some(e);
        }
        for (name, pair) in by_name {
            let r = join_rel(&rel, &name);
            let kind = match &pair {
                (Some(_), None) => Some(DiffKind::OnlyLeft),
                (None, Some(_)) => Some(DiffKind::OnlyRight),
                (Some(a), Some(b)) if a.kind == EntryKind::Dir && b.kind == EntryKind::Dir => {
                    queue.push_back((r.clone(), a.path.clone(), b.path.clone()));
                    None
                }
                (Some(a), Some(b)) if a.kind != b.kind => Some(DiffKind::TypeMismatch),
                (Some(a), Some(b)) if differs(a, b) => Some(DiffKind::Different),
                (Some(a), Some(_)) => {
                    if a.kind != EntryKind::Other {
                        out.same += 1;
                    }
                    None
                }
                (None, None) => None,
            };
            if let Some(kind) = kind {
                if out.entries.len() >= COMPARE_MAX_ENTRIES {
                    out.truncated = true;
                    return Ok(out);
                }
                out.entries.push(DiffEntry {
                    rel: r,
                    kind,
                    left: pair.0,
                    right: pair.1,
                });
            }
        }
    }
    Ok(out)
}

/// Which way a sync copies.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SyncDirection {
    /// Left (local) → right (remote).
    Upload,
    Download,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SyncOp {
    /// Missing on the target: copied (a directory with all it holds).
    Copy,
    /// Differs: the target's copy is replaced.
    Overwrite,
    /// Only on the target: removed (only if the user asked for it).
    Delete,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncItem {
    pub rel: String,
    pub op: SyncOp,
    pub kind: EntryKind,
    #[ts(type = "number")]
    pub size: u64,
    /// Overwrite of a target that is newer than the source.
    pub target_newer: bool,
}

/// What a sync in `direction` would do with a comparison. Links and type
/// mismatches are never touched; deletions only with `delete_extra`.
pub fn plan_sync(
    diff: &CompareResult,
    direction: SyncDirection,
    delete_extra: bool,
) -> Vec<SyncItem> {
    let mut out = Vec::new();
    for d in &diff.entries {
        let (src, dst) = match direction {
            SyncDirection::Upload => (&d.left, &d.right),
            SyncDirection::Download => (&d.right, &d.left),
        };
        let item = match (src, dst, d.kind) {
            (_, _, DiffKind::TypeMismatch) => None,
            (Some(s), None, _) if matches!(s.kind, EntryKind::File | EntryKind::Dir) => {
                Some(SyncItem {
                    rel: d.rel.clone(),
                    op: SyncOp::Copy,
                    kind: s.kind,
                    size: s.size,
                    target_newer: false,
                })
            }
            (None, Some(t), _) if delete_extra && t.kind != EntryKind::Other => Some(SyncItem {
                rel: d.rel.clone(),
                op: SyncOp::Delete,
                kind: t.kind,
                size: t.size,
                target_newer: false,
            }),
            (Some(s), Some(t), DiffKind::Different) if s.kind == EntryKind::File => {
                Some(SyncItem {
                    rel: d.rel.clone(),
                    op: SyncOp::Overwrite,
                    kind: s.kind,
                    size: s.size,
                    target_newer: matches!((s.modified, t.modified),
                        (Some(a), Some(b)) if b > a + MTIME_SLACK),
                })
            }
            _ => None,
        };
        out.extend(item);
    }
    out
}

// ---- recursive permissions --------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ChmodScope {
    /// The entry and everything under it.
    All,
    /// Files under it only (the top too, if it is a file).
    Files,
    /// Directories only, the top one included.
    Dirs,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChmodReport {
    #[ts(type = "number")]
    pub changed: u64,
    /// Paths that could not be changed, with why (the first 50).
    pub failed: Vec<String>,
    #[ts(type = "number")]
    pub failed_count: u64,
}

/// Sets `mode` on `path` and, below a directory, on what `scope` names.
/// Links are never followed nor changed.
pub async fn chmod_recursive(
    fs: &Fs,
    path: &str,
    mode: u32,
    scope: ChmodScope,
    cancel: &CancelFlag,
) -> SftpResult<ChmodReport> {
    let top = fs.stat(path).await?;
    let mut report = ChmodReport::default();
    let applies = |k: EntryKind| match scope {
        ChmodScope::All => matches!(k, EntryKind::File | EntryKind::Dir),
        ChmodScope::Files => k == EntryKind::File,
        ChmodScope::Dirs => k == EntryKind::Dir,
    };
    let fail = |report: &mut ChmodReport, p: &str, e: SftpError| {
        report.failed_count += 1;
        if report.failed.len() < 50 {
            report.failed.push(format!("{p}: {e}"));
        }
    };
    if applies(top.kind) {
        // The top entry's own error is the user's to see.
        fs.chmod(&top.path, mode).await?;
        report.changed += 1;
    }
    if top.kind != EntryKind::Dir {
        return Ok(report);
    }
    let mut queue = VecDeque::from([top.path]);
    let mut dirs = 0usize;
    while let Some(dir) = queue.pop_front() {
        check(cancel)?;
        dirs += 1;
        if dirs > WALK_MAX_DIRS {
            fail(
                &mut report,
                &dir,
                SftpError::Other("too many directories".into()),
            );
            break;
        }
        let entries = match fs.list(&dir).await {
            Ok(v) => v,
            Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
            Err(e) => {
                fail(&mut report, &dir, e);
                continue;
            }
        };
        for e in entries {
            if applies(e.kind) {
                match fs.chmod(&e.path, mode).await {
                    Ok(()) => report.changed += 1,
                    Err(SftpError::Disconnected) => return Err(SftpError::Disconnected),
                    Err(err) => fail(&mut report, &e.path, err),
                }
            }
            if e.kind == EntryKind::Dir {
                queue.push_back(e.path);
            }
        }
    }
    Ok(report)
}

// ---- text editor ----------------------------------------------------------------------

/// Largest file the editor opens.
pub const MAX_EDIT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TextFile {
    pub path: String,
    pub content: String,
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number | null")]
    pub modified: Option<i64>,
    /// What the file was when read: size, time and a content hash. Saving
    /// with it refuses if the file changed since.
    pub version: String,
    /// After a save: the local copy of the previous contents, if one was kept.
    #[serde(default)]
    pub backup: Option<String>,
}

fn version_of(bytes: &[u8], modified: Option<i64>) -> String {
    // SipHash with fixed keys: stable for this run, which is all a
    // read-then-save round trip needs.
    let mut h = std::hash::DefaultHasher::new();
    bytes.hash(&mut h);
    format!(
        "{}-{}-{:016x}",
        bytes.len(),
        modified.unwrap_or(-1),
        h.finish()
    )
}

/// The file an edit of `path` reads and writes: the path itself, or the file
/// a symbolic link points to (`/etc/nginx/sites-enabled/*` are links), so a
/// save rewrites the target and leaves the link a link.
async fn edit_target(fs: &Fs, path: &str) -> SftpResult<FileEntry> {
    let meta = fs.stat(path).await?;
    if meta.kind != EntryKind::Symlink {
        return Ok(meta);
    }
    let real = match fs {
        Fs::Local => tokio::fs::canonicalize(check_absolute(path)?)
            .await
            .map_err(|e| SftpError::from_io(path, e))?
            .display()
            .to_string(),
        Fs::Remote(r) => r.resolve(path).await?,
    };
    fs.stat(&real).await
}

async fn read_bytes(fs: &Fs, path: &str) -> SftpResult<(Vec<u8>, FileEntry)> {
    let meta = edit_target(fs, path).await?;
    if meta.kind != EntryKind::File {
        return Err(SftpError::InvalidPath(format!(
            "{path}: not a regular file"
        )));
    }
    if meta.size > MAX_EDIT_BYTES {
        return Err(SftpError::TooLarge(path.into()));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.size).unwrap_or(0));
    match fs {
        Fs::Local => {
            let f = tokio::fs::File::open(&meta.path)
                .await
                .map_err(|e| SftpError::from_io(path, e))?;
            f.take(MAX_EDIT_BYTES + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(|e| SftpError::from_io(path, e))?;
        }
        Fs::Remote(r) => {
            let f = r
                .session()
                .open(meta.path.clone())
                .await
                .map_err(|e| SftpError::from_sftp(path, e))?;
            f.take(MAX_EDIT_BYTES + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(|e| SftpError::from_io(path, e))?;
        }
    }
    // It grew between the stat and the read.
    if bytes.len() as u64 > MAX_EDIT_BYTES {
        return Err(SftpError::TooLarge(path.into()));
    }
    Ok((bytes, meta))
}

/// Reads a text file for the editor: UTF-8 only, no NUL bytes, at most
/// [`MAX_EDIT_BYTES`].
pub async fn read_text(fs: &Fs, path: &str) -> SftpResult<TextFile> {
    let (bytes, meta) = read_bytes(fs, path).await?;
    let version = version_of(&bytes, meta.modified);
    if bytes.contains(&0) {
        return Err(SftpError::NotText(path.into()));
    }
    let content = String::from_utf8(bytes).map_err(|_| SftpError::NotText(path.into()))?;
    Ok(TextFile {
        path: meta.path,
        size: meta.size,
        modified: meta.modified,
        content,
        version,
        backup: None,
    })
}

/// Saves the editor's text. With `expected` (the version read), refuses with
/// [`SftpError::Changed`] if the file changed or vanished since; without it
/// the file is written whatever it holds now (the user chose to overwrite).
/// Writes a temporary file next to it and renames it over the original
/// (keeping its permission bits); where the folder does not allow that, or
/// the new file would get another owner or group (a file of another user or
/// of root that this login may write), the file is rewritten in place, which
/// keeps owner, group, inode and hard links. A link is followed: the file it
/// points to is saved. With `backup`, the previous contents are first copied
/// to that local file.
pub async fn write_text(
    fs: &Fs,
    path: &str,
    content: &str,
    expected: Option<&str>,
    backup: Option<&std::path::Path>,
) -> SftpResult<TextFile> {
    if content.len() as u64 > MAX_EDIT_BYTES {
        return Err(SftpError::TooLarge(path.into()));
    }
    let current = match read_bytes(fs, path).await {
        Ok(v) => Some(v),
        Err(SftpError::NotFound(_)) => None,
        Err(SftpError::TooLarge(_)) if expected.is_some() => {
            return Err(SftpError::Changed(path.into()));
        }
        Err(e) => return Err(e),
    };
    if let Some(want) = expected {
        match &current {
            Some((bytes, meta)) if version_of(bytes, meta.modified) == want => {}
            _ => return Err(SftpError::Changed(path.into())),
        }
    }
    // Where the bytes go: the link's target when `path` is a link.
    let target = match &current {
        Some((_, meta)) => meta.path.clone(),
        None => path.to_owned(),
    };
    if let (Some(dest), Some((bytes, _))) = (backup, &current) {
        write_backup(dest, bytes).await?;
    }
    let perms = current.as_ref().and_then(|(_, m)| m.permissions);
    match fs {
        Fs::Local => write_local(&target, content.as_bytes(), perms).await?,
        Fs::Remote(r) => write_remote(r, &target, content.as_bytes(), perms).await?,
    }
    read_text(fs, &target).await
}

/// Copies the previous contents to the local backup file `dest` (its folder
/// is created; private to the user where the OS has modes).
async fn write_backup(dest: &std::path::Path, bytes: &[u8]) -> SftpResult<()> {
    let shown = dest.display().to_string();
    if let Some(dir) = dest.parent() {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| SftpError::from_io(&shown, e))?;
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut f = options
        .open(dest)
        .await
        .map_err(|e| SftpError::from_io(&shown, e))?;
    f.write_all(bytes)
        .await
        .map_err(|e| SftpError::from_io(&shown, e))?;
    f.sync_all()
        .await
        .map_err(|e| SftpError::from_io(&shown, e))
}

/// Whether `tmp` got the same owner and group as `original` (unknown counts
/// as the same: the server does not report owners at all).
fn same_owner(original: (Option<u32>, Option<u32>), tmp: (Option<u32>, Option<u32>)) -> bool {
    let eq = |a: Option<u32>, b: Option<u32>| a.is_none() || b.is_none() || a == b;
    eq(original.0, tmp.0) && eq(original.1, tmp.1)
}

#[cfg(unix)]
async fn local_owner(path: &str) -> SftpResult<(Option<u32>, Option<u32>)> {
    use std::os::unix::fs::MetadataExt;
    let m = tokio::fs::symlink_metadata(path)
        .await
        .map_err(|e| SftpError::from_io(path, e))?;
    Ok((Some(m.uid()), Some(m.gid())))
}

#[cfg(not(unix))]
async fn local_owner(_path: &str) -> SftpResult<(Option<u32>, Option<u32>)> {
    Ok((None, None))
}

async fn write_local_in_place(path: &str, bytes: &[u8]) -> SftpResult<()> {
    let mut f = tokio::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .await
        .map_err(|e| SftpError::from_io(path, e))?;
    f.write_all(bytes)
        .await
        .map_err(|e| SftpError::from_io(path, e))?;
    f.sync_all().await.map_err(|e| SftpError::from_io(path, e))
}

async fn write_local(path: &str, bytes: &[u8], perms: Option<u32>) -> SftpResult<()> {
    let dest = check_absolute(path)?;
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| SftpError::InvalidPath(path.into()))?;
    let tmp = dest.with_file_name(part_name(&name));
    let tmp_s = tmp.display().to_string();
    let staged: SftpResult<()> = async {
        let mut f = tokio::fs::File::create(&tmp)
            .await
            .map_err(|e| SftpError::from_io(&tmp_s, e))?;
        f.write_all(bytes)
            .await
            .map_err(|e| SftpError::from_io(&tmp_s, e))?;
        f.sync_all()
            .await
            .map_err(|e| SftpError::from_io(&tmp_s, e))?;
        Ok(())
    }
    .await;
    match staged {
        Ok(()) => {
            // A file of another owner would change hands by the rename.
            let original = match local_owner(path).await {
                Ok(o) => Some(o),
                Err(SftpError::NotFound(_)) => None,
                Err(e) => {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(e);
                }
            };
            if let Some(original) = original
                && !same_owner(original, local_owner(&tmp_s).await?)
            {
                let _ = tokio::fs::remove_file(&tmp).await;
                return write_local_in_place(path, bytes).await;
            }
            if let Some(m) = perms {
                let _ = LocalFs.chmod(&tmp_s, m).await;
            }
            if let Err(e) = tokio::fs::rename(&tmp, &dest).await {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(SftpError::from_io(path, e));
            }
            Ok(())
        }
        // The folder is not writable (but the file may be): in place.
        Err(SftpError::PermissionDenied(_)) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            write_local_in_place(path, bytes).await
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            Err(e)
        }
    }
}

async fn write_remote(
    r: &RemoteFs,
    path: &str,
    bytes: &[u8],
    perms: Option<u32>,
) -> SftpResult<()> {
    let dest = normalize_remote(path)?;
    let tmp = join_remote(&parent_remote(&dest), &part_name(name_remote(&dest)))?;
    let created = r
        .session()
        .create(tmp.clone())
        .await
        .map_err(|e| SftpError::from_sftp(&tmp, e));
    match created {
        Ok(mut f) => {
            let written: SftpResult<()> = async {
                f.write_all(bytes)
                    .await
                    .map_err(|e| SftpError::from_io(&tmp, e))?;
                f.shutdown().await.map_err(|e| SftpError::from_io(&tmp, e))
            }
            .await;
            drop(f);
            if let Err(e) = written {
                r.discard(&tmp).await;
                return Err(e);
            }
            // The temporary file belongs to the login user. Replacing a file
            // of another owner or group with it would change hands (and may
            // break the service reading it): give it the original owner, and
            // where that is refused, write the file in place instead.
            let original = match r.owner(&dest).await {
                Ok(o) => Some(o),
                Err(SftpError::NotFound(_)) => None,
                Err(e) => {
                    r.discard(&tmp).await;
                    return Err(e);
                }
            };
            if let Some(original) = original
                && !same_owner(original, r.owner(&tmp).await?)
            {
                let kept = match original {
                    (Some(uid), Some(gid)) => r.chown(&tmp, uid, gid).await.is_ok(),
                    _ => false,
                };
                if !kept || !same_owner(original, r.owner(&tmp).await?) {
                    r.discard(&tmp).await;
                    return write_remote_in_place(r, &dest, bytes).await;
                }
            }
            if let Some(m) = perms {
                let _ = r.chmod(&tmp, m).await;
            }
            if let Err(e) = r.replace(&tmp, &dest).await {
                r.discard(&tmp).await;
                return Err(e);
            }
            Ok(())
        }
        // The folder is not writable (but the file may be): in place.
        Err(SftpError::PermissionDenied(_)) => write_remote_in_place(r, &dest, bytes).await,
        Err(e) => Err(e),
    }
}

/// Truncates and rewrites the file: owner, group, mode and links stay.
async fn write_remote_in_place(r: &RemoteFs, dest: &str, bytes: &[u8]) -> SftpResult<()> {
    let mut f = r
        .session()
        .create(dest.to_owned())
        .await
        .map_err(|e| SftpError::from_sftp(dest, e))?;
    f.write_all(bytes)
        .await
        .map_err(|e| SftpError::from_io(dest, e))?;
    f.shutdown().await.map_err(|e| SftpError::from_io(dest, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flag() -> CancelFlag {
        Arc::new(AtomicBool::new(false))
    }

    #[test]
    fn name_patterns() {
        let p = NamePattern::new("*.YML").unwrap();
        assert!(p.matches("docker-compose.yml"));
        assert!(!p.matches("a.yaml"));
        let q = NamePattern::new("conf").unwrap();
        assert!(q.matches("nginx.CONF.bak"));
        assert!(NamePattern::new("a?c").unwrap().matches("ABC"));
        assert!(NamePattern::new("*a*b*c*").unwrap().matches("xxaxxbxxcxx"));
        assert!(!NamePattern::new("*a*b*c").unwrap().matches("xxaxxbxxcxx"));
        assert!(NamePattern::new("   ").is_err());
        // A pathological pattern finishes quickly.
        let long = "a".repeat(5000);
        assert!(
            !NamePattern::new(&format!("{}b", "*a".repeat(50)))
                .unwrap()
                .matches(&long)
        );
    }

    #[test]
    fn relative_paths_are_checked() {
        let fs = Fs::Local;
        // An absolute local path on this OS (`/tmp` is not one on Windows).
        let tmp = std::env::temp_dir();
        let root = tmp.display().to_string();
        let joined = fs.join_rel(&root, "a/b").unwrap();
        assert!(std::path::Path::new(&joined).ends_with("a/b"), "{joined}");
        assert!(fs.join_rel(&root, "a/../b").is_err());
        assert!(fs.join_rel(&root, "/etc").is_err());
        assert_eq!(fs.join_rel(&root, "").unwrap(), root);
        // A relative root is refused.
        assert!(fs.join_rel("relative", "a").is_err());
    }

    async fn tree(root: &std::path::Path, files: &[(&str, &str)]) {
        for (rel, body) in files {
            let p = root.join(rel);
            tokio::fs::create_dir_all(p.parent().unwrap())
                .await
                .unwrap();
            tokio::fs::write(&p, body).await.unwrap();
        }
    }

    #[tokio::test]
    async fn search_finds_by_mask_skips_hidden_and_stops_at_limits() {
        let tmp = tempfile::tempdir().unwrap();
        tree(
            tmp.path(),
            &[
                ("a/app.yml", "x"),
                ("a/b/db.yml", "x"),
                ("a/b/readme.md", "x"),
                (".git/config.yml", "x"),
                ("c/yml-dir/keep", "x"),
            ],
        )
        .await;
        let root = tmp.path().display().to_string();
        let r = search(&Fs::Local, &root, "*.yml", false, &flag())
            .await
            .unwrap();
        let mut names: Vec<_> = r.matches.iter().map(|e| e.name.as_str()).collect();
        names.sort();
        assert_eq!(names, ["app.yml", "db.yml"]);
        assert!(!r.truncated);
        let r = search(&Fs::Local, &root, "*.yml", true, &flag())
            .await
            .unwrap();
        assert_eq!(r.matches.len(), 3);
        // A substring matches directories too.
        let r = search(&Fs::Local, &root, "yml-", false, &flag())
            .await
            .unwrap();
        assert_eq!(r.matches[0].kind, EntryKind::Dir);
        let r = search_with_limits(&Fs::Local, &root, "*", false, &flag(), 2, 100)
            .await
            .unwrap();
        assert!(r.truncated && r.matches.len() == 2);
        let r = search_with_limits(&Fs::Local, &root, "*.md", false, &flag(), 100, 1)
            .await
            .unwrap();
        assert!(r.truncated && r.matches.is_empty());
        let cancelled = flag();
        cancelled.store(true, Ordering::Relaxed);
        assert!(matches!(
            search(&Fs::Local, &root, "x", false, &cancelled).await,
            Err(SftpError::Cancelled)
        ));
    }

    #[tokio::test]
    async fn compare_and_plan_both_ways() {
        let l = tempfile::tempdir().unwrap();
        let r = tempfile::tempdir().unwrap();
        tree(
            l.path(),
            &[
                ("same.txt", "1"),
                ("changed.txt", "left"),
                ("only-left.txt", "x"),
                ("dir/inner.txt", "x"),
                ("newdir/deep/f", "x"),
                ("clash", "file"),
            ],
        )
        .await;
        tree(
            r.path(),
            &[
                ("same.txt", "1"),
                ("changed.txt", "right side"),
                ("only-right.txt", "x"),
                ("dir/inner.txt", "x"),
                ("dir/extra.txt", "x"),
                ("clash/x", "dir"),
            ],
        )
        .await;
        // Same mtimes for the files that must be equal.
        let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        for rel in ["same.txt", "dir/inner.txt"] {
            for root in [l.path(), r.path()] {
                std::fs::File::options()
                    .write(true)
                    .open(root.join(rel))
                    .unwrap()
                    .set_modified(t)
                    .unwrap();
            }
        }
        let (ls, rs) = (
            l.path().display().to_string(),
            r.path().display().to_string(),
        );
        let diff = compare(&Fs::Local, &ls, &Fs::Local, &rs, false, &flag())
            .await
            .unwrap();
        let kinds: BTreeMap<&str, DiffKind> = diff
            .entries
            .iter()
            .map(|d| (d.rel.as_str(), d.kind))
            .collect();
        assert_eq!(kinds["changed.txt"], DiffKind::Different);
        assert_eq!(kinds["only-left.txt"], DiffKind::OnlyLeft);
        assert_eq!(kinds["only-right.txt"], DiffKind::OnlyRight);
        assert_eq!(kinds["dir/extra.txt"], DiffKind::OnlyRight);
        assert_eq!(
            kinds["newdir"],
            DiffKind::OnlyLeft,
            "a one-sided dir is not descended"
        );
        assert_eq!(kinds["clash"], DiffKind::TypeMismatch);
        assert!(!kinds.contains_key("same.txt"));
        assert_eq!(diff.same, 2);

        let up = plan_sync(&diff, SyncDirection::Upload, false);
        let ops: BTreeMap<&str, SyncOp> = up.iter().map(|i| (i.rel.as_str(), i.op)).collect();
        assert_eq!(ops["changed.txt"], SyncOp::Overwrite);
        assert_eq!(ops["only-left.txt"], SyncOp::Copy);
        assert_eq!(ops["newdir"], SyncOp::Copy);
        assert!(
            !ops.contains_key("only-right.txt"),
            "no deletes unless asked"
        );
        assert!(!ops.contains_key("clash"), "type mismatches are left alone");
        let up = plan_sync(&diff, SyncDirection::Upload, true);
        assert!(
            up.iter()
                .any(|i| i.rel == "dir/extra.txt" && i.op == SyncOp::Delete)
        );
        let down = plan_sync(&diff, SyncDirection::Download, false);
        assert!(
            down.iter()
                .any(|i| i.rel == "only-right.txt" && i.op == SyncOp::Copy)
        );
        assert!(!down.iter().any(|i| i.rel == "only-left.txt"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chmod_recursive_scopes() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        tree(tmp.path(), &[("d/a.sh", "x"), ("d/sub/b.sh", "x")]).await;
        let d = tmp.path().join("d").display().to_string();
        let mode = |p: &str| {
            std::fs::metadata(tmp.path().join(p))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        let r = chmod_recursive(&Fs::Local, &d, 0o700, ChmodScope::Files, &flag())
            .await
            .unwrap();
        assert_eq!(r.changed, 2);
        assert_eq!(mode("d/a.sh"), 0o700);
        assert_eq!(mode("d/sub/b.sh"), 0o700);
        let r = chmod_recursive(&Fs::Local, &d, 0o750, ChmodScope::Dirs, &flag())
            .await
            .unwrap();
        assert_eq!(
            (r.changed, mode("d"), mode("d/sub"), mode("d/a.sh")),
            (2, 0o750, 0o750, 0o700)
        );
    }

    #[tokio::test]
    async fn text_read_save_and_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("nginx.conf");
        tokio::fs::write(&p, "server {}\r\n").await.unwrap();
        let path = p.display().to_string();
        let t = read_text(&Fs::Local, &path).await.unwrap();
        assert_eq!(t.content, "server {}\r\n");
        let saved = write_text(
            &Fs::Local,
            &path,
            "server { listen 80; }\r\n",
            Some(&t.version),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&p).unwrap(),
            "server { listen 80; }\r\n"
        );
        assert_ne!(saved.version, t.version);
        // Saving with the old version: someone else's change is not lost.
        assert!(matches!(
            write_text(&Fs::Local, &path, "mine", Some(&t.version), None).await,
            Err(SftpError::Changed(_))
        ));
        // The user chose to overwrite.
        write_text(&Fs::Local, &path, "mine", None, None)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "mine");
        assert!(
            !tmp.path().join(part_name("nginx.conf")).exists(),
            "no temporary file is left"
        );
        // Deleted meanwhile.
        let v = read_text(&Fs::Local, &path).await.unwrap().version;
        std::fs::remove_file(&p).unwrap();
        assert!(matches!(
            write_text(&Fs::Local, &path, "x", Some(&v), None).await,
            Err(SftpError::Changed(_))
        ));
        // Binary and huge files are refused.
        let bin = tmp.path().join("a.bin");
        std::fs::write(&bin, [0u8, 1, 2]).unwrap();
        assert!(matches!(
            read_text(&Fs::Local, &bin.display().to_string()).await,
            Err(SftpError::NotText(_))
        ));
        let big = tmp.path().join("big.log");
        std::fs::write(&big, vec![b'a'; (MAX_EDIT_BYTES + 1) as usize]).unwrap();
        assert!(matches!(
            read_text(&Fs::Local, &big.display().to_string()).await,
            Err(SftpError::TooLarge(_))
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn save_keeps_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("run.sh");
        std::fs::write(&p, "echo 1\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o750)).unwrap();
        let path = p.display().to_string();
        let t = read_text(&Fs::Local, &path).await.unwrap();
        write_text(&Fs::Local, &path, "echo 2\n", Some(&t.version), None)
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o750
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn save_follows_links_and_keeps_a_backup() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("default");
        std::fs::write(&real, "old\n").unwrap();
        let link = tmp.path().join("enabled");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let path = link.display().to_string();
        let t = read_text(&Fs::Local, &path).await.unwrap();
        assert_eq!(t.content, "old\n");
        let backup = tmp.path().join("backups").join("default.bak");
        let saved = write_text(&Fs::Local, &path, "new\n", Some(&t.version), Some(&backup))
            .await
            .unwrap();
        // The target changed, the link is still a link to it.
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "new\n");
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            saved.path,
            real.canonicalize().unwrap().display().to_string()
        );
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), "old\n");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn owners_compare_only_what_is_known() {
        assert!(same_owner((Some(0), Some(0)), (Some(0), Some(0))));
        assert!(!same_owner((Some(0), Some(0)), (Some(1000), Some(0))));
        assert!(!same_owner(
            (Some(1000), Some(33)),
            (Some(1000), Some(1000))
        ));
        assert!(same_owner((None, None), (Some(1000), Some(1000))));
    }
}
