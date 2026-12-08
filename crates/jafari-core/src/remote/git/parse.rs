//! Parsers of git's machine formats into typed structs. Pure functions over
//! text so they are tested on recorded output of real git versions
//! (`testdata/git/`), including odd file names, empty repositories and
//! output cut at the engine's limit.

use serde::Serialize;
use ts_rs::TS;

use super::{CiFile, CiSystem, GitDiscovery, GitOverview, GitRepoRef, MAX_REPOS};

/// Most changed files listed (a huge untracked tree: the rest are counted
/// as «more»).
pub const MAX_CHANGES: usize = 5000;
/// Most diff lines kept over all files.
pub const MAX_DIFF_LINES: usize = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Untracked,
    Ignored,
    Conflicted,
}

/// One entry of `git status`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitChange {
    /// Relative to the top of the working tree.
    pub path: String,
    /// The old name of a rename or copy.
    pub orig_path: Option<String>,
    /// Status letters as git prints them (`.` — unchanged): index, worktree.
    pub index: String,
    pub worktree: String,
    pub kind: GitChangeKind,
    /// Something of it is in the index (would be committed).
    pub staged: bool,
    /// The working tree differs from the index (or it is untracked).
    pub unstaged: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitRepoState {
    Clean,
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitBranch {
    /// Short name: `main`, `origin/main`.
    pub name: String,
    pub remote: bool,
    pub current: bool,
    pub oid: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// The upstream branch was deleted on the remote.
    pub gone: bool,
    /// Last commit time, seconds since the epoch.
    #[ts(type = "number")]
    pub time: i64,
    pub subject: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitRemote {
    pub name: String,
    /// URLs with any embedded password masked (`https://user:***@host`).
    pub fetch_url: String,
    pub push_url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitStash {
    pub index: u32,
    #[ts(type = "number")]
    pub time: i64,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitCommit {
    pub oid: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    #[ts(type = "number")]
    pub time: i64,
    /// Decorations: `HEAD -> main`, `origin/main`, `tag: v1.0`.
    pub refs: Vec<String>,
    pub subject: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitDiffLineKind {
    Context,
    Add,
    Delete,
    /// `\ No newline at end of file`.
    NoNewline,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitDiffLine {
    pub kind: GitDiffLineKind,
    pub text: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitHunk {
    /// The `@@ … @@` line, with the function context git found.
    pub header: String,
    pub old_start: u32,
    pub new_start: u32,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitDiffFile {
    /// `None` for an added file.
    pub old_path: Option<String>,
    /// `None` for a deleted file.
    pub new_path: Option<String>,
    pub kind: GitChangeKind,
    pub binary: bool,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<GitHunk>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitDiff {
    pub files: Vec<GitDiffFile>,
    /// Cut at the size limit: the last file may be incomplete.
    pub truncated: bool,
}

// ---- sections -------------------------------------------------------------------------

/// `@name` marker lines split the output; returns (name, body) pairs in order.
fn sections(out: &str) -> Vec<(&str, &str)> {
    let mut res = Vec::new();
    let mut name: Option<&str> = None;
    let mut start = 0;
    let mut pos = 0;
    for line in out.split_inclusive('\n') {
        let t = line.trim_end_matches(['\n', '\r']);
        let is_marker = t.starts_with('@')
            && t.len() > 1
            && t[1..].chars().all(|c| c.is_ascii_lowercase() || c == '-');
        if is_marker {
            if let Some(n) = name {
                res.push((n, &out[start..pos]));
            }
            name = Some(&t[1..]);
            start = pos + line.len();
        }
        pos += line.len();
    }
    if let Some(n) = name {
        res.push((n, &out[start..]));
    }
    res
}

fn section<'a>(all: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    all.iter().find(|(n, _)| *n == name).map(|(_, b)| *b)
}

/// `ref: refs/heads/main` → `main`; a detached commit → its short id.
fn head_label(head: &str) -> String {
    let head = head.trim();
    if let Some(r) = head.strip_prefix("ref:") {
        let r = r.trim();
        return r.strip_prefix("refs/heads/").unwrap_or(r).to_owned();
    }
    if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) {
        return head[..7].to_owned();
    }
    String::new()
}

// ---- discovery -------------------------------------------------------------------------

pub fn discovery(stdout: &str, stderr: &str, cut: bool) -> GitDiscovery {
    let all = sections(stdout);
    let git_version = section(&all, "version")
        .map(str::trim)
        .filter(|v| v.starts_with("git version"))
        .map(|v| v.trim_start_matches("git version").trim().to_owned());
    let mut repos = Vec::new();
    let mut truncated = cut || section(&all, "end").is_none();
    for line in section(&all, "found").unwrap_or("").lines() {
        if line == "#timeout" {
            truncated = true;
            continue;
        }
        let (path, head) = line.split_once('\t').unwrap_or((line, ""));
        if !path.starts_with('/') {
            continue;
        }
        if repos.len() >= MAX_REPOS {
            truncated = true;
            break;
        }
        repos.push(GitRepoRef {
            path: path.to_owned(),
            head: head_label(head),
            added: false,
            exists: true,
        });
    }
    for line in section(&all, "added").unwrap_or("").lines() {
        let mut f = line.splitn(3, '\t');
        let (Some(flag), Some(path)) = (f.next(), f.next()) else {
            continue;
        };
        let head = f.next().unwrap_or("");
        if let Some(found) = repos.iter_mut().find(|r| r.path == path) {
            found.added = true;
            continue;
        }
        repos.push(GitRepoRef {
            path: path.to_owned(),
            head: head_label(head),
            added: true,
            exists: flag == "y",
        });
    }
    let roots = stderr
        .lines()
        .filter_map(|l| l.strip_prefix("@root "))
        .map(str::to_owned)
        .collect();
    GitDiscovery {
        repos,
        roots,
        truncated,
        git_version,
    }
}

// ---- status (porcelain v2, -z) ------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
pub struct StatusHeader {
    pub head: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
}

fn change_kind(x: char, y: char) -> GitChangeKind {
    let any = |c: char| x == c || y == c;
    if any('R') {
        GitChangeKind::Renamed
    } else if any('C') {
        GitChangeKind::Copied
    } else if any('A') {
        GitChangeKind::Added
    } else if any('D') {
        GitChangeKind::Deleted
    } else if any('T') {
        GitChangeKind::TypeChanged
    } else {
        GitChangeKind::Modified
    }
}

/// Parses `git status --porcelain=v2 --branch -z`. Returns the header,
/// changes, and whether entries were dropped (cap or cut output).
pub fn status(text: &str) -> (StatusHeader, Vec<GitChange>, bool) {
    let mut header = StatusHeader::default();
    let mut changes = Vec::new();
    let mut dropped = false;
    // The last field is complete only if a NUL follows it.
    let complete = text.trim_end_matches(['\n', '\r']).ends_with('\0');
    let mut fields: Vec<&str> = text.trim_end_matches(['\n', '\r']).split('\0').collect();
    if !complete {
        if fields.last().is_some_and(|f| !f.is_empty()) {
            dropped = true;
        }
        fields.pop();
    }
    let mut it = fields.into_iter();
    while let Some(f) = it.next() {
        let f = f.trim_start_matches('\n');
        if f.is_empty() {
            continue;
        }
        if let Some(h) = f.strip_prefix("# ") {
            let (k, v) = h.split_once(' ').unwrap_or((h, ""));
            match k {
                "branch.oid" if v != "(initial)" => header.head = Some(v.to_owned()),
                "branch.head" if v != "(detached)" => header.branch = Some(v.to_owned()),
                "branch.upstream" => header.upstream = Some(v.to_owned()),
                "branch.ab" => {
                    for part in v.split_whitespace() {
                        if let Some(n) = part.strip_prefix('+') {
                            header.ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = part.strip_prefix('-') {
                            header.behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let push = |changes: &mut Vec<GitChange>, dropped: &mut bool, c: GitChange| {
            if changes.len() < MAX_CHANGES {
                changes.push(c);
            } else {
                *dropped = true;
            }
        };
        let kind = f.as_bytes()[0];
        match kind {
            b'1' | b'2' | b'u' => {
                let n = match kind {
                    b'1' => 9,
                    b'2' => 10,
                    _ => 11,
                };
                let parts: Vec<&str> = f.splitn(n, ' ').collect();
                if parts.len() != n {
                    continue;
                }
                let xy: Vec<char> = parts[1].chars().collect();
                let (x, y) = (
                    xy.first().copied().unwrap_or('.'),
                    xy.get(1).copied().unwrap_or('.'),
                );
                let path = parts[n - 1].to_owned();
                let orig_path = if kind == b'2' {
                    it.next().map(str::to_owned)
                } else {
                    None
                };
                let conflicted = kind == b'u';
                push(
                    &mut changes,
                    &mut dropped,
                    GitChange {
                        path,
                        orig_path,
                        index: x.to_string(),
                        worktree: y.to_string(),
                        kind: if conflicted {
                            GitChangeKind::Conflicted
                        } else {
                            change_kind(x, y)
                        },
                        staged: !conflicted && x != '.',
                        unstaged: conflicted || y != '.',
                    },
                );
            }
            b'?' | b'!' => {
                let Some(path) = f.get(2..) else { continue };
                let untracked = kind == b'?';
                push(
                    &mut changes,
                    &mut dropped,
                    GitChange {
                        path: path.to_owned(),
                        orig_path: None,
                        index: if untracked { "?" } else { "!" }.to_owned(),
                        worktree: if untracked { "?" } else { "!" }.to_owned(),
                        kind: if untracked {
                            GitChangeKind::Untracked
                        } else {
                            GitChangeKind::Ignored
                        },
                        staged: false,
                        unstaged: untracked,
                    },
                );
            }
            _ => {}
        }
    }
    (header, changes, dropped)
}

// ---- refs, remotes, stash -------------------------------------------------------------------

fn track(text: &str) -> (u32, u32, bool) {
    let t = text.trim().trim_start_matches('[').trim_end_matches(']');
    if t == "gone" {
        return (0, 0, true);
    }
    let (mut ahead, mut behind) = (0, 0);
    for part in t.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.trim().parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind, false)
}

pub fn branches(text: &str) -> Vec<GitBranch> {
    let mut out = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.splitn(7, '\x1f').collect();
        if f.len() < 7 {
            continue;
        }
        let (remote, name) = if let Some(n) = f[1].strip_prefix("refs/heads/") {
            (false, n)
        } else if let Some(n) = f[1].strip_prefix("refs/remotes/") {
            // `origin/HEAD` is a pointer, not a branch.
            if n.ends_with("/HEAD") {
                continue;
            }
            (true, n)
        } else {
            continue;
        };
        let (ahead, behind, gone) = track(f[4]);
        out.push(GitBranch {
            name: name.to_owned(),
            remote,
            current: f[0] == "*",
            oid: f[2].to_owned(),
            upstream: Some(f[3]).filter(|u| !u.is_empty()).map(str::to_owned),
            ahead,
            behind,
            gone,
            time: f[5].trim().parse().unwrap_or(0),
            subject: f[6].to_owned(),
        });
    }
    out
}

/// `https://user:secret@host/x` → `https://user:***@host/x`.
pub fn mask_url(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_owned();
    };
    let rest = &url[scheme_end + 3..];
    let auth_end = rest.find('/').unwrap_or(rest.len());
    let Some(at) = rest[..auth_end].rfind('@') else {
        return url.to_owned();
    };
    let userinfo = &rest[..at];
    match userinfo.split_once(':') {
        Some((user, _)) => format!("{}{user}:***{}", &url[..scheme_end + 3], &rest[at..]),
        // A lone token as the user name (`https://ghp_xxx@github.com`).
        None if userinfo.len() > 20 => format!("{}***{}", &url[..scheme_end + 3], &rest[at..]),
        None => url.to_owned(),
    }
}

pub fn remotes(text: &str) -> Vec<GitRemote> {
    let mut out: Vec<GitRemote> = Vec::new();
    for line in text.lines() {
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        let (url, kind) = match rest.rsplit_once(' ') {
            Some((u, k)) => (u, k),
            None => (rest, "(fetch)"),
        };
        let url = mask_url(url);
        let entry = match out.iter_mut().position(|r| r.name == name) {
            Some(i) => &mut out[i],
            None => {
                out.push(GitRemote {
                    name: name.to_owned(),
                    fetch_url: String::new(),
                    push_url: String::new(),
                });
                out.last_mut().expect("just pushed")
            }
        };
        if kind == "(push)" {
            entry.push_url = url;
        } else {
            entry.fetch_url = url;
        }
    }
    out
}

pub fn stashes(text: &str) -> Vec<GitStash> {
    text.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.splitn(3, '\x1f').collect();
            let index = f
                .first()?
                .strip_prefix("stash@{")?
                .strip_suffix('}')?
                .parse()
                .ok()?;
            Some(GitStash {
                index,
                time: f.get(1)?.trim().parse().unwrap_or(0),
                message: f.get(2).copied().unwrap_or("").to_owned(),
            })
        })
        .collect()
}

fn repo_state(text: &str) -> GitRepoState {
    match text.lines().map(str::trim).find(|l| !l.is_empty()) {
        Some("merge") => GitRepoState::Merge,
        Some("rebase") => GitRepoState::Rebase,
        Some("cherry-pick") => GitRepoState::CherryPick,
        Some("revert") => GitRepoState::Revert,
        Some("bisect") => GitRepoState::Bisect,
        _ => GitRepoState::Clean,
    }
}

pub fn ci_system(path: &str) -> Option<CiSystem> {
    Some(match path {
        ".gitlab-ci.yml" => CiSystem::GitlabCi,
        "Jenkinsfile" => CiSystem::Jenkins,
        ".drone.yml" => CiSystem::Drone,
        ".circleci/config.yml" => CiSystem::CircleCi,
        "bitbucket-pipelines.yml" => CiSystem::Bitbucket,
        "azure-pipelines.yml" => CiSystem::AzurePipelines,
        ".travis.yml" => CiSystem::Travis,
        ".woodpecker.yml" => CiSystem::Woodpecker,
        p if p.starts_with(".github/workflows/") => CiSystem::GithubActions,
        p if p.starts_with(".woodpecker/") => CiSystem::Woodpecker,
        _ => return None,
    })
}

/// Parses the overview script's output.
pub fn overview(out: &str) -> Result<GitOverview, String> {
    let all = sections(out);
    let root = section(&all, "root")
        .and_then(|s| s.lines().next())
        .map(str::trim)
        .filter(|s| s.starts_with('/'))
        .ok_or_else(|| "not a git working tree".to_owned())?
        .to_owned();
    let status_text = section(&all, "status").unwrap_or("");
    let (header, changes, dropped) = status(status_text);
    let ci = section(&all, "ci")
        .unwrap_or("")
        .lines()
        .filter_map(|p| {
            ci_system(p.trim()).map(|system| CiFile {
                path: p.trim().to_owned(),
                system,
            })
        })
        .collect();
    Ok(GitOverview {
        root,
        branch: header.branch,
        head: header.head,
        upstream: header.upstream,
        ahead: header.ahead,
        behind: header.behind,
        state: repo_state(section(&all, "state").unwrap_or("")),
        changes,
        changes_truncated: dropped,
        branches: branches(section(&all, "branches").unwrap_or("")),
        remotes: remotes(section(&all, "remotes").unwrap_or("")),
        stashes: stashes(section(&all, "stash").unwrap_or("")),
        ci,
    })
}

// ---- log ------------------------------------------------------------------------------------

pub fn log(text: &str) -> Vec<GitCommit> {
    let mut out = Vec::new();
    for rec in text.split('\x1e') {
        let rec = rec.trim_start_matches(['\n', '\r']);
        if rec.is_empty() {
            continue;
        }
        let f: Vec<&str> = rec.splitn(7, '\x1f').collect();
        // A record cut at the output limit has fewer fields: dropped.
        if f.len() < 7 || f[0].len() < 7 || !f[0].chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        out.push(GitCommit {
            oid: f[0].to_owned(),
            parents: f[1].split_whitespace().map(str::to_owned).collect(),
            author: f[2].to_owned(),
            email: f[3].to_owned(),
            time: f[4].trim().parse().unwrap_or(0),
            refs: f[5]
                .split(", ")
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(str::to_owned)
                .collect(),
            subject: f[6].trim_end_matches(['\n', '\r']).to_owned(),
        });
    }
    out
}

// ---- diff -----------------------------------------------------------------------------------

/// Undoes git's C-style quoting of unusual path names (`"a\tb"`).
pub fn unquote(path: &str) -> String {
    let Some(inner) = path.strip_prefix('"').and_then(|p| p.strip_suffix('"')) else {
        return path.to_owned();
    };
    let mut bytes = Vec::with_capacity(inner.len());
    let mut chars = inner.bytes().peekable();
    while let Some(b) = chars.next() {
        if b != b'\\' {
            bytes.push(b);
            continue;
        }
        match chars.next() {
            Some(b'n') => bytes.push(b'\n'),
            Some(b't') => bytes.push(b'\t'),
            Some(b'r') => bytes.push(b'\r'),
            Some(b'a') => bytes.push(7),
            Some(b'b') => bytes.push(8),
            Some(b'f') => bytes.push(12),
            Some(b'v') => bytes.push(11),
            Some(d @ b'0'..=b'7') => {
                let mut v = u32::from(d - b'0');
                for _ in 0..2 {
                    match chars.peek() {
                        Some(&n @ b'0'..=b'7') => {
                            v = v * 8 + u32::from(n - b'0');
                            chars.next();
                        }
                        _ => break,
                    }
                }
                bytes.push(u8::try_from(v).unwrap_or(b'?'));
            }
            Some(other) => bytes.push(other),
            None => bytes.push(b'\\'),
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// `a/x` → `x`; `/dev/null` → None.
fn side_path(p: &str, prefix: &str) -> Option<String> {
    let p = p.trim_end_matches('\t');
    if p == "/dev/null" {
        return None;
    }
    let p = unquote(p);
    Some(p.strip_prefix(prefix).map(str::to_owned).unwrap_or(p))
}

fn hunk_start(header: &str) -> Option<(u32, u32)> {
    // @@ -12,7 +12,8 @@ fn x
    let body = header.strip_prefix("@@ ")?;
    let mut parts = body.split_whitespace();
    let old = parts.next()?.strip_prefix('-')?;
    let new = parts.next()?.strip_prefix('+')?;
    let start = |s: &str| s.split(',').next()?.parse::<u32>().ok();
    Some((start(old)?, start(new)?))
}

pub fn diff(text: &str, cut: bool) -> GitDiff {
    let mut files: Vec<GitDiffFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = cut;
    let (mut old_no, mut new_no) = (0u32, 0u32);
    let lines: Vec<&str> = text.split('\n').collect();
    let last = lines.len().saturating_sub(1);
    for (i, raw) in lines.iter().enumerate() {
        // The final piece after the last newline is empty, or a cut line.
        if i == last && (raw.is_empty() || cut) {
            break;
        }
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(rest) = line.strip_prefix("diff --git ") {
            // Fallback names from the header; ---/+++ and rename lines refine them.
            let (a, b) = split_git_header(rest);
            files.push(GitDiffFile {
                old_path: a,
                new_path: b,
                kind: GitChangeKind::Modified,
                binary: false,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
            });
            continue;
        }
        let Some(file) = files.last_mut() else {
            continue;
        };
        let in_hunk = !file.hunks.is_empty();
        if line.starts_with("@@ ") {
            if let Some((o, n)) = hunk_start(line) {
                old_no = o;
                new_no = n;
                file.hunks.push(GitHunk {
                    header: line.to_owned(),
                    old_start: o,
                    new_start: n,
                    lines: Vec::new(),
                });
            }
            continue;
        }
        if in_hunk {
            let (kind, text) = match line.as_bytes().first() {
                Some(b' ') => (GitDiffLineKind::Context, &line[1..]),
                Some(b'+') => (GitDiffLineKind::Add, &line[1..]),
                Some(b'-') => (GitDiffLineKind::Delete, &line[1..]),
                Some(b'\\') => (GitDiffLineKind::NoNewline, line),
                // An empty context line (some tools strip the space).
                None => (GitDiffLineKind::Context, ""),
                _ => {
                    // Start of the next file's extended header, if any.
                    header_line(file, line);
                    continue;
                }
            };
            if total >= MAX_DIFF_LINES {
                truncated = true;
                continue;
            }
            total += 1;
            let (o, n) = match kind {
                GitDiffLineKind::Context => {
                    old_no += 1;
                    new_no += 1;
                    (Some(old_no - 1), Some(new_no - 1))
                }
                GitDiffLineKind::Add => {
                    file.additions += 1;
                    new_no += 1;
                    (None, Some(new_no - 1))
                }
                GitDiffLineKind::Delete => {
                    file.deletions += 1;
                    old_no += 1;
                    (Some(old_no - 1), None)
                }
                GitDiffLineKind::NoNewline => (None, None),
            };
            if let Some(h) = file.hunks.last_mut() {
                h.lines.push(GitDiffLine {
                    kind,
                    text: text.to_owned(),
                    old_no: o,
                    new_no: n,
                });
            }
            continue;
        }
        header_line(file, line);
    }
    GitDiff { files, truncated }
}

/// Extended header lines between `diff --git` and the first hunk.
fn header_line(file: &mut GitDiffFile, line: &str) {
    if line.starts_with("new file mode") {
        file.kind = GitChangeKind::Added;
        file.old_path = None;
    } else if line.starts_with("deleted file mode") {
        file.kind = GitChangeKind::Deleted;
        file.new_path = None;
    } else if let Some(p) = line.strip_prefix("rename from ") {
        file.kind = GitChangeKind::Renamed;
        file.old_path = Some(unquote(p));
    } else if let Some(p) = line.strip_prefix("rename to ") {
        file.kind = GitChangeKind::Renamed;
        file.new_path = Some(unquote(p));
    } else if let Some(p) = line.strip_prefix("copy from ") {
        file.kind = GitChangeKind::Copied;
        file.old_path = Some(unquote(p));
    } else if let Some(p) = line.strip_prefix("copy to ") {
        file.kind = GitChangeKind::Copied;
        file.new_path = Some(unquote(p));
    } else if let Some(p) = line.strip_prefix("--- ") {
        file.old_path = side_path(p, "a/");
        if file.old_path.is_none() {
            file.kind = GitChangeKind::Added;
        }
    } else if let Some(p) = line.strip_prefix("+++ ") {
        file.new_path = side_path(p, "b/");
        if file.new_path.is_none() {
            file.kind = GitChangeKind::Deleted;
        }
    } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
        file.binary = true;
    }
}

/// `a/x b/x` (or quoted) → both names without prefixes. Unquoted names
/// with spaces are split in the middle (both sides are the same file
/// unless renamed, and a rename has its own lines).
fn split_git_header(rest: &str) -> (Option<String>, Option<String>) {
    if let Some(inner) = rest.strip_prefix('"') {
        // "a/x y" "b/x y" or "a/x" b/x
        if let Some(end) = inner.find("\" ").map(|i| i + 1) {
            let a = &rest[..=end];
            let b = rest[end + 1..].trim_start();
            return (side_path(a, "a/"), side_path(b, "b/"));
        }
    }
    if let Some(i) = rest.find(" \"b/") {
        return (side_path(&rest[..i], "a/"), side_path(&rest[i + 1..], "b/"));
    }
    let half = rest.len() / 2;
    if rest.len() % 2 == 1 && rest.as_bytes().get(half) == Some(&b' ') {
        return (
            side_path(&rest[..half], "a/"),
            side_path(&rest[half + 1..], "b/"),
        );
    }
    match rest.find(" b/") {
        Some(i) => (side_path(&rest[..i], "a/"), side_path(&rest[i + 1..], "b/")),
        None => (None, None),
    }
}
