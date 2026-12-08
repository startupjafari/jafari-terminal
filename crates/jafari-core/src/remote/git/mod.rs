//! Git & CI/CD Manager (ТЗ §20), agentless: the server's own `git` run over
//! the engine, its machine formats (`status --porcelain=v2 -z`, `log` with
//! separator bytes, `for-each-ref`) parsed in [`parse`].
//!
//! Every git call is `git -C <repo> -c …` with options that keep it
//! predictable and non-interactive:
//! - `GIT_TERMINAL_PROMPT=0` — a remote that wants a password fails instead
//!   of waiting for input nobody can type (there is no TTY anyway);
//! - `GIT_OPTIONAL_LOCKS=0` on reads — a status poll never takes
//!   `index.lock` away from the user's own git in the terminal;
//! - `GIT_LITERAL_PATHSPECS=1` — a file named `*.txt` is that file, not a glob;
//! - `core.fsmonitor=false`, `core.pager=cat`, `color.ui=false`,
//!   `--no-ext-diff --no-textconv` — nothing configured in a repository
//!   runs as a side effect of looking at it (git's own `safe.directory`
//!   check still refuses repositories owned by someone else; we never
//!   override it).
//!
//! Actions (stage, commit, pull, push, checkout, branches, stash) are
//! registry actions with an honest [`Danger`]: the engine asks for
//! confirmation by danger and environment and writes the audit entry.
//!
//! CI/CD: pipeline definitions found in the repository are listed (open in
//! the Editor); pipelines, jobs and their logs come from the providers'
//! official APIs ([`ci`]).

pub mod ci;
pub mod parse;
mod store;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script, check_abs_path};
use super::{CommandOutput, RunOptions, Sudo};
use crate::{Core, CoreError, CoreResult};
use jafari_security::SecretString;

pub use parse::{
    GitBranch, GitChange, GitChangeKind, GitCommit, GitDiff, GitDiffFile, GitDiffLine,
    GitDiffLineKind, GitHunk, GitRemote, GitRepoState, GitStash,
};

// ---- registry -----------------------------------------------------------------------

pub static GIT_DISCOVER: CommandDef = CommandDef::read("git.discover", "Поиск Git-репозиториев")
    .with_timeout(Duration::from_secs(90))
    .with_limit(512 * 1024);
pub static GIT_OVERVIEW: CommandDef = CommandDef::read("git.overview", "Состояние репозитория")
    .with_timeout(Duration::from_secs(30))
    .with_limit(8 * 1024 * 1024);
pub static GIT_LOG: CommandDef = CommandDef::read("git.log", "История коммитов")
    .with_timeout(Duration::from_secs(30))
    .with_limit(4 * 1024 * 1024);
pub static GIT_DIFF: CommandDef = CommandDef::read("git.diff", "Изменения (diff)")
    .with_timeout(Duration::from_secs(30))
    .with_limit(DIFF_LIMIT);
pub static GIT_STAGE: CommandDef =
    CommandDef::action("git.stage", "Git: добавить в индекс", Danger::Safe);
pub static GIT_UNSTAGE: CommandDef =
    CommandDef::action("git.unstage", "Git: убрать из индекса", Danger::Safe);
pub static GIT_DISCARD: CommandDef = CommandDef::action(
    "git.discard",
    "Git: отменить изменения в файлах",
    Danger::Destructive,
);
pub static GIT_CLEAN: CommandDef = CommandDef::action(
    "git.clean",
    "Git: удалить неотслеживаемые файлы",
    Danger::Destructive,
);
pub static GIT_COMMIT: CommandDef = CommandDef::action("git.commit", "Git: коммит", Danger::Safe)
    .with_timeout(Duration::from_secs(120));
pub static GIT_FETCH: CommandDef = CommandDef::action("git.fetch", "Git: fetch", Danger::Safe)
    .with_timeout(Duration::from_secs(180));
pub static GIT_PULL: CommandDef =
    CommandDef::action("git.pull", "Git: pull (fast-forward)", Danger::Caution)
        .with_timeout(Duration::from_secs(180));
pub static GIT_PUSH: CommandDef = CommandDef::action("git.push", "Git: push", Danger::Caution)
    .with_timeout(Duration::from_secs(180));
pub static GIT_CHECKOUT: CommandDef =
    CommandDef::action("git.checkout", "Git: переключить ветку", Danger::Caution)
        .with_timeout(Duration::from_secs(120));
pub static GIT_BRANCH_CREATE: CommandDef =
    CommandDef::action("git.branch_create", "Git: создать ветку", Danger::Safe);
pub static GIT_BRANCH_DELETE: CommandDef = CommandDef::action(
    "git.branch_delete",
    "Git: удалить ветку",
    Danger::Destructive,
);
pub static GIT_STASH_PUSH: CommandDef = CommandDef::action(
    "git.stash_push",
    "Git: спрятать изменения (stash)",
    Danger::Safe,
);
pub static GIT_STASH_APPLY: CommandDef =
    CommandDef::action("git.stash_apply", "Git: применить stash", Danger::Caution);
pub static GIT_STASH_POP: CommandDef = CommandDef::action(
    "git.stash_pop",
    "Git: применить и удалить stash",
    Danger::Caution,
);
pub static GIT_STASH_DROP: CommandDef =
    CommandDef::action("git.stash_drop", "Git: удалить stash", Danger::Destructive);

/// Bytes of diff text read (more is cut and marked truncated).
pub const DIFF_LIMIT: usize = 4 * 1024 * 1024;
/// Most commits one log page returns.
pub const MAX_LOG: u32 = 1000;
/// Most repositories discovery lists.
pub const MAX_REPOS: usize = 500;

// ---- types --------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitRepoRef {
    /// The working tree (absolute).
    pub path: String,
    /// The checked-out branch read from `.git/HEAD`, a short commit when
    /// detached, empty when unknown (worktree or submodule `.git` files).
    pub head: String,
    /// Added by the user (kept per server) rather than found by the search.
    pub added: bool,
    /// For an added path: it is still a repository.
    pub exists: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitDiscovery {
    pub repos: Vec<GitRepoRef>,
    /// Folders searched (the defaults that exist plus the user's).
    pub roots: Vec<String>,
    /// The search stopped early (time or count limit): there may be more.
    pub truncated: bool,
    pub git_version: Option<String>,
}

/// A CI/CD pipeline definition in the repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CiFile {
    /// Relative to the working tree.
    pub path: String,
    pub system: CiSystem,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CiSystem {
    GitlabCi,
    GithubActions,
    Jenkins,
    Drone,
    CircleCi,
    Bitbucket,
    AzurePipelines,
    Travis,
    Woodpecker,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitOverview {
    /// Working tree root (`rev-parse --show-toplevel`).
    pub root: String,
    /// Checked-out branch; `None` when detached.
    pub branch: Option<String>,
    /// Current commit; `None` before the first commit.
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub state: GitRepoState,
    pub changes: Vec<GitChange>,
    /// More changes than listed (huge untracked trees).
    pub changes_truncated: bool,
    pub branches: Vec<GitBranch>,
    pub remotes: Vec<GitRemote>,
    pub stashes: Vec<GitStash>,
    pub ci: Vec<CiFile>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitLogPage {
    pub commits: Vec<GitCommit>,
    /// There are older commits (ask again with `skip`).
    pub more: bool,
}

/// What to diff.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export)]
pub enum GitDiffTarget {
    /// Working tree against the index (one file or all).
    Worktree { path: Option<String> },
    /// Index against HEAD.
    Staged { path: Option<String> },
    /// A new file git does not track yet.
    Untracked { path: String },
    /// A commit against its first parent (the root commit: against nothing).
    Commit { oid: String },
}

/// What an action did (git's own words; empty on silent success).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitActionResult {
    pub ok: bool,
    pub output: String,
    pub exit_code: Option<u32>,
    pub truncated: bool,
    pub duration_ms: u32,
}

/// Actions on files of the working tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitFilesAction {
    Stage,
    Unstage,
    /// Tracked files back to the index's version.
    Discard,
    /// Untracked files deleted.
    Clean,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitStashAction {
    Apply,
    Pop,
    Drop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitSyncAction {
    Fetch,
    /// `pull --ff-only`: never a merge commit nobody asked for.
    Pull,
    /// The current branch to its upstream (`-u origin <branch>` when it has none).
    Push,
}

// ---- validation ---------------------------------------------------------------------

/// A repository path: absolute, no NUL or line break.
pub fn check_repo(path: &str) -> CoreResult<()> {
    check_abs_path("repo", path)
}

/// A path inside the working tree, as git prints it (relative, no `..`
/// escaping the tree, no NUL or line breaks).
pub fn check_rel_path(path: &str) -> CoreResult<()> {
    if path.is_empty() || path.len() > 4096 {
        return Err(CoreError::invalid("path", "is empty or too long"));
    }
    if path.starts_with('/') {
        return Err(CoreError::invalid(
            "path",
            "must be relative to the repository",
        ));
    }
    if path.contains(['\0', '\n', '\r']) {
        return Err(CoreError::invalid(
            "path",
            "contains a NUL byte or a line break",
        ));
    }
    if path.split('/').any(|c| c == "..") {
        return Err(CoreError::invalid(
            "path",
            "must stay inside the repository",
        ));
    }
    Ok(())
}

/// A branch name git would accept (`git check-ref-format --branch`), a
/// little stricter: ASCII letters, digits and `._-/+`, no leading `-`.
pub fn check_branch(name: &str) -> CoreResult<()> {
    let bad = name.is_empty()
        || name.len() > 200
        || name.starts_with(['-', '/', '.'])
        || name.ends_with(['/', '.'])
        || name.ends_with(".lock")
        || name.contains("..")
        || name.contains("//")
        || name.contains("@{")
        || name.contains("/.")
        || name == "@"
        || name == "HEAD"
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | '+'));
    if bad {
        Err(CoreError::invalid("branch", "not a valid branch name"))
    } else {
        Ok(())
    }
}

/// A commit id (full or abbreviated hex).
pub fn check_oid(oid: &str) -> CoreResult<()> {
    if (4..=64).contains(&oid.len()) && oid.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(CoreError::invalid("commit", "not a commit id"))
    }
}

/// A remote name (`origin`).
fn check_remote(name: &str) -> CoreResult<()> {
    super::shell::check_name("remote", name)
}

// ---- scripts ------------------------------------------------------------------------

/// Environment of every git call (fixed text).
const ENV_READ: &str = "GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 \
GIT_PAGER=cat GIT_ASKPASS= SSH_ASKPASS=; export GIT_TERMINAL_PROMPT GIT_OPTIONAL_LOCKS \
GIT_LITERAL_PATHSPECS GIT_PAGER GIT_ASKPASS SSH_ASKPASS;";
const ENV_ACTION: &str = "GIT_TERMINAL_PROMPT=0 GIT_LITERAL_PATHSPECS=1 GIT_PAGER=cat \
GIT_ASKPASS= SSH_ASKPASS= GIT_EDITOR=false GIT_MERGE_AUTOEDIT=no; export GIT_TERMINAL_PROMPT \
GIT_LITERAL_PATHSPECS GIT_PAGER GIT_ASKPASS SSH_ASKPASS GIT_EDITOR GIT_MERGE_AUTOEDIT;";

/// `git -C <repo>` with the safe options.
fn git(repo: &str) -> CoreResult<Cmd> {
    check_repo(repo)?;
    Ok(safe_opts(Cmd::new("git").flag("-C").arg(repo)?))
}

/// `git` with the safe options, in the current directory (after a `cd`).
fn git_here() -> Cmd {
    safe_opts(Cmd::new("git"))
}

fn safe_opts(cmd: Cmd) -> Cmd {
    cmd.flag("-c")
        .flag("core.quotepath=off")
        .flag("-c")
        .flag("color.ui=false")
        .flag("-c")
        .flag("core.fsmonitor=false")
        .flag("-c")
        .flag("core.pager=cat")
        .flag("-c")
        .flag("advice.detachedHead=false")
}

/// Default search roots (those that exist are searched) and the depth.
const DISCOVER_HEAD: &str = "if timeout 5 true >/dev/null 2>&1; then JT_T='timeout 10'; else JT_T=; fi; \
echo @version; git --version 2>/dev/null | head -n 1; \
echo @found; for r in \"$HOME\" /srv /var/www /opt /home /var/lib/git";
const DISCOVER_LOOP: &str = "; do [ -d \"$r\" ] || continue; echo \"@root $r\" >&2; \
$JT_T find \"$r\" -xdev -maxdepth 5 \\( -name node_modules -o -name .cache -o -name vendor \
-o -name .npm -o -name .cargo -o -name .rustup -o -name proc -o -name snap \\) -prune \
-o -name .git -print -prune 2>/dev/null; [ $? -eq 124 ] && echo '#timeout'; done \
| sort -u | head -n 501 | while IFS= read -r g; do case \"$g\" in '#timeout') echo '#timeout'; continue;; esac; \
h=$(head -n 1 \"$g/HEAD\" 2>/dev/null); printf '%s\\t%s\\n' \"${g%/.git}\" \"$h\"; done; \
echo @added";
const DISCOVER_ADDED: &str = "; do if [ -e \"$d/.git\" ]; then h=$(head -n 1 \"$d/.git/HEAD\" 2>/dev/null); \
printf 'y\\t%s\\t%s\\n' \"$d\" \"$h\"; else printf 'n\\t%s\\t\\n' \"$d\"; fi; done; echo @end";

pub fn discover_script(roots: &[String], added: &[String]) -> CoreResult<Script> {
    let mut s = Script::new().raw(ENV_READ).raw(DISCOVER_HEAD);
    for r in roots {
        check_abs_path("root", r)?;
        s = s.cmd(Cmd::new("").arg(r)?);
    }
    s = s.raw(DISCOVER_LOOP).raw("; for d in");
    for a in added {
        check_repo(a)?;
        s = s.cmd(Cmd::new("").arg(a)?);
    }
    Ok(s.raw(DISCOVER_ADDED))
}

/// Status, branches, remotes, stashes, in-progress operation and CI files
/// in one round trip.
pub fn overview_script(repo: &str) -> CoreResult<Script> {
    let g = || git(repo);
    Ok(Script::new()
        .raw(ENV_READ)
        .raw("echo @root;")
        .cmd(g()?.flag("rev-parse").flag("--show-toplevel"))
        .raw("|| exit 3; echo @gitdir;")
        .cmd(g()?.flag("rev-parse").flag("--absolute-git-dir"))
        .raw("; echo @status;")
        .cmd(
            g()?.flag("status")
                .flag("--porcelain=v2")
                .flag("--branch")
                .flag("-z")
                .flag("--untracked-files=all"),
        )
        .raw("2>/dev/null | head -c 2000000; echo; echo @branches;")
        .cmd(
            g()?.flag("for-each-ref")
                .flag("--sort=-committerdate")
                .flag("--count=500")
                .arg(
                    "--format=%(HEAD)%1f%(refname)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(subject)",
                )?
                .flag("refs/heads")
                .flag("refs/remotes"),
        )
        .raw("; echo @remotes;")
        .cmd(g()?.flag("remote").flag("-v"))
        .raw("; echo @stash;")
        .cmd(
            g()?.flag("stash")
                .flag("list")
                .flag("--format=%gd%x1f%ct%x1f%gs")
                .flag("-n")
                .flag("200"),
        )
        .raw("2>/dev/null; echo @state; JT_G=$(")
        .cmd(g()?.flag("rev-parse").flag("--absolute-git-dir"))
        .raw(
            "2>/dev/null); [ -f \"$JT_G/MERGE_HEAD\" ] && echo merge; \
             { [ -d \"$JT_G/rebase-merge\" ] || [ -d \"$JT_G/rebase-apply\" ]; } && echo rebase; \
             [ -f \"$JT_G/CHERRY_PICK_HEAD\" ] && echo cherry-pick; \
             [ -f \"$JT_G/REVERT_HEAD\" ] && echo revert; \
             [ -f \"$JT_G/BISECT_LOG\" ] && echo bisect; \
             echo @ci; JT_R=$(",
        )
        .cmd(g()?.flag("rev-parse").flag("--show-toplevel"))
        .raw(
            "2>/dev/null) && cd \"$JT_R\" && for f in .gitlab-ci.yml .github/workflows/*.yml \
             .github/workflows/*.yaml Jenkinsfile .drone.yml .circleci/config.yml \
             bitbucket-pipelines.yml azure-pipelines.yml .travis.yml .woodpecker.yml \
             .woodpecker/*.yml; do [ -f \"$f\" ] && echo \"$f\"; done; \
             echo @end",
        ))
}

pub fn log_script(repo: &str, skip: u32, limit: u32, all: bool) -> CoreResult<Script> {
    let limit = limit.clamp(1, MAX_LOG);
    let mut cmd = git(repo)?
        .flag("log")
        .flag("--topo-order")
        .flag("--no-color")
        .flag("--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1e")
        .flag("-n")
        // One more than asked: tells whether there is a next page.
        .arg((limit + 1).to_string())?
        .flag("--skip")
        .arg(skip.to_string())?;
    if all {
        cmd = cmd
            .flag("--branches")
            .flag("--remotes")
            .flag("--tags")
            .flag("HEAD");
    }
    Ok(Script::new().raw(ENV_READ).cmd(cmd).raw("--"))
}

pub fn diff_script(repo: &str, target: &GitDiffTarget) -> CoreResult<Script> {
    let base = || -> CoreResult<Cmd> {
        Ok(git(repo)?
            .flag("diff")
            .flag("--no-color")
            .flag("--no-ext-diff")
            .flag("--no-textconv")
            .flag("-M"))
    };
    let s = Script::new().raw(ENV_READ);
    Ok(match target {
        GitDiffTarget::Worktree { path } | GitDiffTarget::Staged { path } => {
            let mut cmd = base()?;
            if matches!(target, GitDiffTarget::Staged { .. }) {
                cmd = cmd.flag("--cached");
            }
            cmd = cmd.flag("--");
            if let Some(p) = path {
                check_rel_path(p)?;
                cmd = cmd.arg(p)?;
            }
            s.cmd(cmd)
        }
        GitDiffTarget::Untracked { path } => {
            check_rel_path(path)?;
            // --no-index exits 1 when the files differ (always, here).
            s.raw("JT_R=$(")
                .cmd(git(repo)?.flag("rev-parse").flag("--show-toplevel"))
                .raw(") && cd \"$JT_R\" &&")
                .cmd(
                    git_here()
                        .flag("diff")
                        .flag("--no-color")
                        .flag("--no-ext-diff")
                        .flag("--no-textconv")
                        .flag("--no-index")
                        .flag("--")
                        .flag("/dev/null")
                        .arg(path)?,
                )
                .raw("; [ $? -le 1 ]")
        }
        GitDiffTarget::Commit { oid } => {
            check_oid(oid)?;
            s.raw("if")
                .cmd(
                    git(repo)?
                        .flag("rev-parse")
                        .flag("-q")
                        .flag("--verify")
                        .arg(format!("{oid}^"))?,
                )
                .raw(">/dev/null 2>&1; then")
                .cmd(base()?.arg(format!("{oid}^"))?.arg(oid)?.flag("--"))
                .raw("; else")
                .cmd(
                    git(repo)?
                        .flag("diff-tree")
                        .flag("-p")
                        .flag("-M")
                        .flag("--root")
                        .flag("--no-color")
                        .flag("--no-ext-diff")
                        .flag("--no-textconv")
                        .flag("--no-commit-id")
                        .arg(oid)?,
                )
                .raw("; fi")
        }
    })
}

pub fn files_script(repo: &str, action: GitFilesAction, paths: &[String]) -> CoreResult<Script> {
    if paths.is_empty() || paths.len() > 5000 {
        return Err(CoreError::invalid("paths", "between 1 and 5000 files"));
    }
    let mut cmd = match action {
        GitFilesAction::Stage => git_here().flag("add").flag("-A"),
        GitFilesAction::Unstage => git_here().flag("reset").flag("-q"),
        GitFilesAction::Discard => git_here().flag("checkout").flag("-q"),
        GitFilesAction::Clean => git_here().flag("clean").flag("-f").flag("-q"),
    }
    .flag("--");
    for p in paths {
        check_rel_path(p)?;
        cmd = cmd.arg(p)?;
    }
    // Paths are relative to the top of the working tree, as status prints them.
    Ok(Script::new()
        .raw(ENV_ACTION)
        .raw("JT_R=$(")
        .cmd(git(repo)?.flag("rev-parse").flag("--show-toplevel"))
        .raw(") || exit 3; cd \"$JT_R\" &&")
        .cmd(cmd)
        .raw("2>&1"))
}

/// `git commit -F -`: the message comes on stdin (multi-line, never on
/// the command line).
pub fn commit_script(repo: &str, amend: bool) -> CoreResult<Script> {
    let mut cmd = git(repo)?.flag("commit").flag("-q").flag("--cleanup=strip");
    if amend {
        cmd = cmd.flag("--amend");
    }
    Ok(Script::new().raw(ENV_ACTION).cmd(cmd.flag("-F").flag("-")))
}

pub fn sync_script(
    repo: &str,
    action: GitSyncAction,
    set_upstream: Option<(&str, &str)>,
) -> CoreResult<Script> {
    let cmd = match action {
        GitSyncAction::Fetch => git(repo)?.flag("fetch").flag("--all").flag("--prune"),
        GitSyncAction::Pull => git(repo)?.flag("pull").flag("--ff-only"),
        GitSyncAction::Push => match set_upstream {
            Some((remote, branch)) => {
                check_remote(remote)?;
                check_branch(branch)?;
                git(repo)?
                    .flag("push")
                    .flag("--porcelain")
                    .flag("-u")
                    .arg(remote)?
                    .arg(branch)?
            }
            None => git(repo)?.flag("push").flag("--porcelain"),
        },
    };
    Ok(Script::new().raw(ENV_ACTION).cmd(cmd).raw("2>&1"))
}

/// Switches to a local branch, or creates a tracking branch for a remote one.
pub fn checkout_script(repo: &str, branch: &str, track: Option<&str>) -> CoreResult<Script> {
    check_branch(branch)?;
    let cmd = match track {
        Some(remote_ref) => {
            check_branch(remote_ref)?;
            git(repo)?
                .flag("checkout")
                .flag("-q")
                .flag("--track")
                .flag("-b")
                .arg(branch)?
                .arg(remote_ref)?
        }
        None => git(repo)?.flag("checkout").flag("-q").arg(branch)?,
    };
    Ok(Script::new()
        .raw(ENV_ACTION)
        .cmd(cmd.flag("--"))
        .raw("2>&1"))
}

pub fn branch_create_script(
    repo: &str,
    name: &str,
    start: Option<&str>,
    checkout: bool,
) -> CoreResult<Script> {
    check_branch(name)?;
    let mut cmd = if checkout {
        git(repo)?
            .flag("checkout")
            .flag("-q")
            .flag("-b")
            .arg(name)?
    } else {
        git(repo)?.flag("branch").arg(name)?
    };
    if let Some(s) = start {
        if check_oid(s).is_err() {
            check_branch(s)?;
        }
        cmd = cmd.arg(s)?;
    }
    Ok(Script::new()
        .raw(ENV_ACTION)
        .cmd(cmd.flag("--"))
        .raw("2>&1"))
}

/// `git branch -d`: only merged branches (git refuses the rest and says why).
pub fn branch_delete_script(repo: &str, name: &str) -> CoreResult<Script> {
    check_branch(name)?;
    Ok(Script::new()
        .raw(ENV_ACTION)
        .cmd(git(repo)?.flag("branch").flag("-d").arg(name)?)
        .raw("2>&1"))
}

pub fn stash_push_script(repo: &str, message: &str, untracked: bool) -> CoreResult<Script> {
    let mut cmd = git(repo)?.flag("stash").flag("push").flag("-q");
    if untracked {
        cmd = cmd.flag("-u");
    }
    let message = message.trim();
    if !message.is_empty() {
        if message.len() > 500 {
            return Err(CoreError::invalid("message", "too long"));
        }
        cmd = cmd.flag("-m").arg(message)?;
    }
    Ok(Script::new().raw(ENV_ACTION).cmd(cmd).raw("2>&1"))
}

pub fn stash_script(repo: &str, action: GitStashAction, index: u32) -> CoreResult<Script> {
    let cmd = git(repo)?.flag("stash").flag(match action {
        GitStashAction::Apply => "apply",
        GitStashAction::Pop => "pop",
        GitStashAction::Drop => "drop",
    });
    let cmd = if action == GitStashAction::Drop {
        cmd
    } else {
        cmd.flag("-q")
    };
    Ok(Script::new()
        .raw(ENV_ACTION)
        .cmd(cmd.arg(format!("stash@{{{index}}}"))?)
        .raw("2>&1"))
}

// ---- engine -------------------------------------------------------------------------

/// Maps git's failure to a code the UI explains.
fn git_error(out: &CommandOutput) -> CoreError {
    let text = if out.stderr.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    let msg: String = text.lines().take(12).collect::<Vec<_>>().join("\n");
    let lower = msg.to_ascii_lowercase();
    let code = if out.exit_code == Some(127) || lower.contains("git: not found") {
        "git.not_installed"
    } else if lower.contains("dubious ownership") {
        "git.dubious_ownership"
    } else if lower.contains("not a git repository") {
        "git.not_repository"
    } else if lower.contains("cannot change to") || lower.contains("no such file or directory") {
        "git.no_such_path"
    } else if lower.contains("permission denied") {
        "git.permission_denied"
    } else {
        "git.failed"
    };
    CoreError::domain(
        code,
        if msg.is_empty() {
            "git failed".into()
        } else {
            msg
        },
    )
}

fn action_result(out: CommandOutput) -> GitActionResult {
    let mut output = out.stdout;
    if !out.stderr.trim().is_empty() {
        if !output.is_empty() && !output.ends_with('\n') {
            output.push('\n');
        }
        output.push_str(&out.stderr);
    }
    GitActionResult {
        ok: out.exit_code == Some(0),
        output,
        exit_code: out.exit_code,
        truncated: out.truncated,
        duration_ms: out.duration_ms,
    }
}

/// Sudo for actions on repositories the login user cannot write.
fn run_opts(confirmed: bool, sudo: Sudo, input: Option<SecretString>) -> RunOptions {
    RunOptions {
        sudo,
        confirmed,
        input,
        ..RunOptions::default()
    }
}

/// Default discovery roots shown in the UI (the script searches those that exist).
pub const DEFAULT_ROOTS: &[&str] = &["~", "/srv", "/var/www", "/opt", "/home", "/var/lib/git"];

impl Core {
    /// Repositories on the server (ТЗ §20 «Определение Git-репозиториев»):
    /// a bounded search of the usual places and `extra_roots`, plus the
    /// paths the user added for this server.
    pub async fn git_discover(
        &self,
        session_id: &str,
        extra_roots: Vec<String>,
    ) -> CoreResult<GitDiscovery> {
        let target = self.remote().target(self.sessions(), session_id).await?;
        let added = store::repos(self.paths().data_dir.clone(), target.profile_id.clone()).await?;
        let script = discover_script(&extra_roots, &added)?;
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &GIT_DISCOVER,
                script,
                RunOptions::default(),
            )
            .await?;
        Ok(parse::discovery(&out.stdout, &out.stderr, out.truncated))
    }

    /// Remembers a repository path for this server's profile.
    pub async fn git_add_repo(&self, session_id: &str, path: String) -> CoreResult<Vec<String>> {
        check_repo(&path)?;
        let path = path.trim_end_matches('/').to_owned();
        let path = if path.is_empty() {
            "/".to_owned()
        } else {
            path
        };
        let target = self.remote().target(self.sessions(), session_id).await?;
        store::add_repo(self.paths().data_dir.clone(), target.profile_id, path).await
    }

    pub async fn git_remove_repo(&self, session_id: &str, path: String) -> CoreResult<Vec<String>> {
        let target = self.remote().target(self.sessions(), session_id).await?;
        store::remove_repo(self.paths().data_dir.clone(), target.profile_id, path).await
    }

    pub async fn git_overview(&self, session_id: &str, repo: &str) -> CoreResult<GitOverview> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &GIT_OVERVIEW,
                overview_script(repo)?,
                RunOptions::default(),
            )
            .await?;
        if !out.stdout.contains("@status") || out.exit_code == Some(3) {
            return Err(git_error(&out));
        }
        parse::overview(&out.stdout).map_err(|m| CoreError::domain("git.failed", m))
    }

    pub async fn git_log(
        &self,
        session_id: &str,
        repo: &str,
        skip: u32,
        limit: u32,
        all: bool,
    ) -> CoreResult<GitLogPage> {
        let limit = limit.clamp(1, MAX_LOG);
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &GIT_LOG,
                log_script(repo, skip, limit, all)?,
                RunOptions::default(),
            )
            .await?;
        if !out.success() {
            // An empty repository has no HEAD: no history, not an error.
            let e = out.stderr.to_ascii_lowercase();
            if e.contains("does not have any commits") || e.contains("bad default revision") {
                return Ok(GitLogPage {
                    commits: Vec::new(),
                    more: false,
                });
            }
            return Err(git_error(&out));
        }
        let mut commits = parse::log(&out.stdout);
        let more = commits.len() > limit as usize;
        commits.truncate(limit as usize);
        Ok(GitLogPage { commits, more })
    }

    pub async fn git_diff(
        &self,
        session_id: &str,
        repo: &str,
        target: GitDiffTarget,
    ) -> CoreResult<GitDiff> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &GIT_DIFF,
                diff_script(repo, &target)?,
                RunOptions::default(),
            )
            .await?;
        if !out.success() {
            return Err(git_error(&out));
        }
        Ok(parse::diff(&out.stdout, out.truncated))
    }

    async fn git_action(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        opts: RunOptions,
    ) -> CoreResult<GitActionResult> {
        let out = self
            .remote()
            .run(self.sessions(), session_id, def, script, opts)
            .await?;
        if out.exit_code == Some(127) {
            return Err(git_error(&out));
        }
        Ok(action_result(out))
    }

    pub async fn git_files(
        &self,
        session_id: &str,
        repo: &str,
        action: GitFilesAction,
        paths: Vec<String>,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        let def = match action {
            GitFilesAction::Stage => &GIT_STAGE,
            GitFilesAction::Unstage => &GIT_UNSTAGE,
            GitFilesAction::Discard => &GIT_DISCARD,
            GitFilesAction::Clean => &GIT_CLEAN,
        };
        self.git_action(
            session_id,
            def,
            files_script(repo, action, &paths)?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }

    pub async fn git_commit(
        &self,
        session_id: &str,
        repo: &str,
        message: String,
        amend: bool,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        if message.trim().is_empty() {
            return Err(CoreError::invalid("message", "is empty"));
        }
        if message.len() > 64 * 1024 || message.contains('\0') {
            return Err(CoreError::invalid("message", "too long or contains NUL"));
        }
        self.git_action(
            session_id,
            &GIT_COMMIT,
            commit_script(repo, amend)?,
            run_opts(confirmed, Sudo::No, Some(SecretString::new(message))),
        )
        .await
    }

    pub async fn git_sync(
        &self,
        session_id: &str,
        repo: &str,
        action: GitSyncAction,
        set_upstream: Option<(String, String)>,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        let def = match action {
            GitSyncAction::Fetch => &GIT_FETCH,
            GitSyncAction::Pull => &GIT_PULL,
            GitSyncAction::Push => &GIT_PUSH,
        };
        let up = set_upstream.as_ref().map(|(r, b)| (r.as_str(), b.as_str()));
        self.git_action(
            session_id,
            def,
            sync_script(repo, action, up)?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }

    pub async fn git_checkout(
        &self,
        session_id: &str,
        repo: &str,
        branch: String,
        track: Option<String>,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        self.git_action(
            session_id,
            &GIT_CHECKOUT,
            checkout_script(repo, &branch, track.as_deref())?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }

    pub async fn git_branch_create(
        &self,
        session_id: &str,
        repo: &str,
        name: String,
        start: Option<String>,
        checkout: bool,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        let (def, script) = if checkout {
            (
                &GIT_CHECKOUT,
                branch_create_script(repo, &name, start.as_deref(), true)?,
            )
        } else {
            (
                &GIT_BRANCH_CREATE,
                branch_create_script(repo, &name, start.as_deref(), false)?,
            )
        };
        self.git_action(session_id, def, script, run_opts(confirmed, Sudo::No, None))
            .await
    }

    pub async fn git_branch_delete(
        &self,
        session_id: &str,
        repo: &str,
        name: String,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        self.git_action(
            session_id,
            &GIT_BRANCH_DELETE,
            branch_delete_script(repo, &name)?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }

    pub async fn git_stash_push(
        &self,
        session_id: &str,
        repo: &str,
        message: String,
        untracked: bool,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        self.git_action(
            session_id,
            &GIT_STASH_PUSH,
            stash_push_script(repo, &message, untracked)?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }

    pub async fn git_stash(
        &self,
        session_id: &str,
        repo: &str,
        action: GitStashAction,
        index: u32,
        confirmed: bool,
    ) -> CoreResult<GitActionResult> {
        let def = match action {
            GitStashAction::Apply => &GIT_STASH_APPLY,
            GitStashAction::Pop => &GIT_STASH_POP,
            GitStashAction::Drop => &GIT_STASH_DROP,
        };
        self.git_action(
            session_id,
            def,
            stash_script(repo, action, index)?,
            run_opts(confirmed, Sudo::No, None),
        )
        .await
    }
}

#[cfg(test)]
mod tests;
