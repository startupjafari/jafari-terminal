//! Parser tests on recorded git output (2.43 on Ubuntu 24.04, 2.39 on
//! Debian 12, 2.17 on CentOS 7 / Ubuntu 18.04 — the porcelain v2 and
//! for-each-ref formats are the same since 2.11) and live tests that run
//! the real scripts through `sh` against throwaway repositories.

use super::parse::{self, *};
use super::*;

// ---- validation -----------------------------------------------------------------------

#[test]
fn branch_names_are_checked() {
    for ok in ["main", "feature/x-1", "release/1.2.3", "fix_+thing", "a.b"] {
        assert!(check_branch(ok).is_ok(), "{ok}");
    }
    for bad in [
        "",
        "-x",
        "--force",
        "a..b",
        "a b",
        "a;b",
        "$(id)",
        "x.lock",
        "a/",
        "/a",
        ".a",
        "a//b",
        "a@{1}",
        "HEAD",
        "@",
        "a/.b",
        "ветка",
    ] {
        assert!(check_branch(bad).is_err(), "{bad}");
    }
}

#[test]
fn paths_stay_inside_the_repository() {
    assert!(check_rel_path("src/main.rs").is_ok());
    assert!(check_rel_path("имя с пробелом.txt").is_ok());
    assert!(
        check_rel_path("-n").is_ok(),
        "after `--` a dash is a file name"
    );
    for bad in ["", "/etc/passwd", "../x", "a/../../x", "a\nb", "a\0b"] {
        assert!(check_rel_path(bad).is_err(), "{bad:?}");
    }
    assert!(check_oid("a1b2c3d").is_ok());
    assert!(check_oid("HEAD").is_err());
    assert!(check_oid("a1b2c3d; rm").is_err());
    assert!(check_repo("relative").is_err());
}

#[test]
fn scripts_quote_every_value() {
    let s = files_script(
        "/srv/my app",
        GitFilesAction::Stage,
        &["$(reboot).txt".into()],
    )
    .unwrap()
    .body();
    assert!(s.contains("'/srv/my app'"));
    assert!(s.contains("-- '$(reboot).txt'"));
    // Options that keep a repository's config from running anything.
    assert!(s.contains("core.fsmonitor=false"));
    assert!(s.contains("GIT_TERMINAL_PROMPT=0"));
    assert!(files_script("/r", GitFilesAction::Stage, &[]).is_err());
    assert!(files_script("/r", GitFilesAction::Clean, &["../../etc".into()]).is_err());
    // The commit message never reaches the command line.
    let c = commit_script("/r", false).unwrap().body();
    assert!(c.ends_with("-F -"));
    // Reads do not take index.lock from the user's own git.
    assert!(
        overview_script("/r")
            .unwrap()
            .body()
            .contains("GIT_OPTIONAL_LOCKS=0")
    );
    assert!(
        log_script("/r", 0, 10, false)
            .unwrap()
            .body()
            .ends_with("--")
    );
    assert!(
        stash_script("/r", GitStashAction::Drop, 2)
            .unwrap()
            .body()
            .contains("'stash@{2}'")
    );
    assert!(checkout_script("/r", "--orphan", None).is_err());
    assert!(
        diff_script(
            "/r",
            &GitDiffTarget::Commit {
                oid: "HEAD~1".into()
            }
        )
        .is_err()
    );
    assert!(discover_script(&["relative".into()], &[]).is_err());
}

// ---- recorded output ------------------------------------------------------------------------

/// `git status --porcelain=v2 --branch -z --untracked-files=all` (2.43):
/// a modified file staged and changed again, a rename to a Cyrillic name,
/// untracked files with a tab and a quote in their names.
const STATUS: &str = "# branch.oid 46406d9ae8ddf153ffe86e36712d01e29c2f5f68\0# branch.head main\0\
# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 MM N... 100644 100644 100644 7898192261 3b2afb6025 a.txt\0\
2 R. N... 100644 100644 100644 b77b4eb1d9 b77b4eb1d9 R100 renamed тест.txt\0sp ace.txt\0\
? tab\tname\0? un\"tracked.txt\0\n";

#[test]
fn status_v2_parses() {
    let (h, changes, dropped) = parse::status(STATUS);
    assert!(!dropped);
    assert_eq!(h.branch.as_deref(), Some("main"));
    assert_eq!(h.upstream.as_deref(), Some("origin/main"));
    assert_eq!((h.ahead, h.behind), (2, 1));
    assert_eq!(changes.len(), 4);
    let a = &changes[0];
    assert_eq!(a.path, "a.txt");
    assert!(a.staged && a.unstaged);
    assert_eq!(a.kind, GitChangeKind::Modified);
    let r = &changes[1];
    assert_eq!(r.kind, GitChangeKind::Renamed);
    assert_eq!(r.path, "renamed тест.txt");
    assert_eq!(r.orig_path.as_deref(), Some("sp ace.txt"));
    assert!(r.staged && !r.unstaged);
    assert_eq!(changes[2].path, "tab\tname");
    assert_eq!(changes[2].kind, GitChangeKind::Untracked);
    assert_eq!(changes[3].path, "un\"tracked.txt");
}

#[test]
fn status_odd_cases() {
    // A fresh repository: no commit, detached head, conflicts.
    let (h, c, _) = parse::status("# branch.oid (initial)\0# branch.head master\0");
    assert_eq!(h.head, None);
    assert_eq!(h.branch.as_deref(), Some("master"));
    assert!(c.is_empty());
    let (h, _, _) = parse::status("# branch.oid abc1234\0# branch.head (detached)\0");
    assert_eq!(h.branch, None);
    let (_, c, _) = parse::status(
        "u UU N... 100644 100644 100644 100644 1111111 2222222 3333333 conflict.txt\0",
    );
    assert_eq!(c[0].kind, GitChangeKind::Conflicted);
    assert!(c[0].unstaged && !c[0].staged);
    // Cut at the limit in the middle of an entry: that entry is dropped.
    let (_, c, dropped) = parse::status("? done.txt\0? cut-in-the-mid");
    assert_eq!(c.len(), 1);
    assert!(dropped);
    // Empty and garbage.
    assert!(parse::status("").1.is_empty());
    assert!(parse::status("warning: something\0? x\0").1.len() == 1);
}

#[test]
fn many_changes_are_capped() {
    let mut s = String::new();
    for i in 0..(MAX_CHANGES + 10) {
        s.push_str(&format!("? f{i}\0"));
    }
    let (_, c, dropped) = parse::status(&s);
    assert_eq!(c.len(), MAX_CHANGES);
    assert!(dropped);
}

const BRANCHES: &str = "*\x1frefs/heads/main\x1f46406d9\x1forigin/main\x1f[ahead 2, behind 1]\x1f1733650000\x1ffirst: init\n\
 \x1frefs/heads/old\x1f1234567\x1forigin/old\x1f[gone]\x1f1700000000\x1fold | with | pipes\n\
 \x1frefs/remotes/origin/HEAD\x1f46406d9\x1f\x1f\x1f1733650000\x1fx\n\
 \x1frefs/remotes/origin/main\x1f46406d9\x1f\x1f\x1f1733650000\x1f\n";

#[test]
fn branches_parse() {
    let b = parse::branches(BRANCHES);
    assert_eq!(b.len(), 3, "origin/HEAD is a pointer");
    assert!(b[0].current && !b[0].remote);
    assert_eq!((b[0].ahead, b[0].behind), (2, 1));
    assert!(b[1].gone);
    assert_eq!(b[1].subject, "old | with | pipes");
    assert!(b[2].remote);
    assert_eq!(b[2].name, "origin/main");
    assert_eq!(b[2].upstream, None);
}

#[test]
fn remotes_hide_credentials() {
    let r = parse::remotes(
        "origin\thttps://deploy:s3cr3t@gitlab.example.com/a/b.git (fetch)\n\
         origin\thttps://deploy:s3cr3t@gitlab.example.com/a/b.git (push)\n\
         gh\thttps://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/x/y (fetch)\n\
         gh\tgit@github.com:x/y.git (push)\n",
    );
    assert_eq!(r.len(), 2);
    assert_eq!(
        r[0].fetch_url,
        "https://deploy:***@gitlab.example.com/a/b.git"
    );
    assert!(!r[0].push_url.contains("s3cr3t"));
    assert_eq!(r[1].fetch_url, "https://***@github.com/x/y");
    assert_eq!(r[1].push_url, "git@github.com:x/y.git");
    assert_eq!(mask_url("ssh://git@host/x"), "ssh://git@host/x");
}

#[test]
fn stashes_and_log_parse() {
    let s = parse::stashes(
        "stash@{0}\x1f1733650000\x1fWIP on main: 46406d9 first\nstash@{1}\x1f1733640000\x1fOn main: мой stash\nbroken\n",
    );
    assert_eq!(s.len(), 2);
    assert_eq!(s[1].index, 1);
    assert_eq!(s[1].message, "On main: мой stash");

    let log = "46406d9ae8ddf153ffe86e36712d01e29c2f5f68\x1f1111111111111111111111111111111111111111 2222222222222222222222222222222222222222\x1fТест User\x1fa@b\x1f1733650000\x1fHEAD -> main, origin/main, tag: v1\x1fMerge branch 'x'\x1e\n\
1111111111111111111111111111111111111111\x1f\x1fA\x1fa@b\x1f1733640000\x1f\x1froot\x1e\n\
2222222";
    let c = parse::log(log);
    assert_eq!(c.len(), 2, "the record cut at the limit is dropped");
    assert_eq!(c[0].parents.len(), 2);
    assert_eq!(c[0].refs, vec!["HEAD -> main", "origin/main", "tag: v1"]);
    assert_eq!(c[0].author, "Тест User");
    assert!(c[1].parents.is_empty());
    assert!(parse::log("").is_empty());
}

const DIFF: &str = "diff --git a/a.txt b/a.txt
index 7898192..3b2afb6 100644
--- a/a.txt
+++ b/a.txt
@@ -1 +1,3 @@
 a
+b
+-- not a header
diff --git \"a/tab\\tname\" \"b/tab\\tname\"
new file mode 100644
index 0000000..7c4a013
--- /dev/null
+++ \"b/tab\\tname\"
@@ -0,0 +1 @@
+q
\\ No newline at end of file
diff --git a/sp ace.txt b/renamed тест.txt
similarity 80%
rename from sp ace.txt
rename to renamed тест.txt
index 1..2 100644
--- a/sp ace.txt
+++ b/renamed тест.txt
@@ -1,2 +1,2 @@
-x
+z
 y
diff --git a/img.png b/img.png
deleted file mode 100644
index 1234567..0000000
Binary files a/img.png and /dev/null differ
";

#[test]
fn diff_parses() {
    let d = parse::diff(DIFF, false);
    assert!(!d.truncated);
    assert_eq!(d.files.len(), 4);
    let a = &d.files[0];
    assert_eq!(a.new_path.as_deref(), Some("a.txt"));
    assert_eq!((a.additions, a.deletions), (2, 0));
    let h = &a.hunks[0];
    assert_eq!(h.lines.len(), 3);
    assert_eq!(h.lines[1].new_no, Some(2));
    assert_eq!(h.lines[2].text, "-- not a header");
    let t = &d.files[1];
    assert_eq!(t.kind, GitChangeKind::Added);
    assert_eq!(t.new_path.as_deref(), Some("tab\tname"));
    assert_eq!(t.old_path, None);
    assert_eq!(
        t.hunks[0].lines.last().unwrap().kind,
        GitDiffLineKind::NoNewline
    );
    let r = &d.files[2];
    assert_eq!(r.kind, GitChangeKind::Renamed);
    assert_eq!(r.old_path.as_deref(), Some("sp ace.txt"));
    assert_eq!(r.new_path.as_deref(), Some("renamed тест.txt"));
    assert_eq!(r.hunks[0].lines[0].old_no, Some(1));
    let b = &d.files[3];
    assert!(b.binary);
    assert_eq!(b.kind, GitChangeKind::Deleted);
}

#[test]
fn cut_diff_is_marked() {
    let cut = &DIFF[..DIFF.len() - 40];
    let d = parse::diff(cut, true);
    assert!(d.truncated);
    assert!(d.files.len() >= 3);
    assert!(parse::diff("", false).files.is_empty());
    // Huge: capped by lines.
    let mut big = String::from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,100000 @@\n");
    for i in 0..(MAX_DIFF_LINES + 5) {
        big.push_str(&format!("+{i}\n"));
    }
    let d = parse::diff(&big, false);
    assert!(d.truncated);
    assert_eq!(d.files[0].hunks[0].lines.len(), MAX_DIFF_LINES);
}

#[test]
fn unquote_handles_octal_utf8() {
    assert_eq!(
        parse::unquote("\"\\321\\202\\320\\265\\321\\201\\321\\202\""),
        "тест"
    );
    assert_eq!(parse::unquote("plain"), "plain");
    assert_eq!(parse::unquote("\"a\\\"b\""), "a\"b");
}

#[test]
fn discovery_parses() {
    let d = parse::discovery(
        "@version\ngit version 2.39.5\n@found\n#timeout\n/home/u/app\tref: refs/heads/main\n/srv/site\t46406d9ae8ddf153ffe86e36712d01e29c2f5f68\n/srv/wt\t\n@added\ny\t/srv/site\tref: refs/heads/dev\nn\t/gone\t\n@end\n",
        "@root /home/u\n@root /srv\nfind: permission denied\n",
        false,
    );
    assert_eq!(d.git_version.as_deref(), Some("2.39.5"));
    assert!(d.truncated, "a root timed out");
    assert_eq!(d.roots, vec!["/home/u", "/srv"]);
    assert_eq!(d.repos.len(), 4);
    assert_eq!(d.repos[0].head, "main");
    assert_eq!(d.repos[1].head, "46406d9");
    assert!(d.repos[1].added);
    assert_eq!(d.repos[2].head, "");
    assert!(!d.repos[3].exists);
    // No git, nothing found.
    let d = parse::discovery("@version\n@found\n@added\n@end\n", "", false);
    assert!(d.repos.is_empty() && d.git_version.is_none() && !d.truncated);
}

#[test]
fn overview_parses_and_requires_a_root() {
    let out = format!(
        "@root\n/srv/app\n@gitdir\n/srv/app/.git\n@status\n{STATUS}\n@branches\n{BRANCHES}@remotes\norigin\tgit@x:y (fetch)\n@stash\n@state\nrebase\n@ci\n.gitlab-ci.yml\n.github/workflows/ci.yml\nunknown.yml\n@end\n"
    );
    let o = parse::overview(&out).unwrap();
    assert_eq!(o.root, "/srv/app");
    assert_eq!(o.branch.as_deref(), Some("main"));
    assert_eq!(o.changes.len(), 4);
    assert_eq!(o.branches.len(), 3);
    assert_eq!(o.state, GitRepoState::Rebase);
    assert_eq!(o.ci.len(), 2);
    assert_eq!(o.ci[1].system, CiSystem::GithubActions);
    assert!(parse::overview("@root\nfatal: not a git repository\n@end\n").is_err());
}

#[test]
fn git_errors_get_codes() {
    let out = |code: u32, err: &str| CommandOutput {
        stdout: String::new(),
        stderr: err.into(),
        exit_code: Some(code),
        truncated: false,
        duration_ms: 1,
    };
    assert_eq!(
        git_error(&out(127, "sh: git: not found")).code(),
        "git.not_installed"
    );
    assert_eq!(
        git_error(&out(
            128,
            "fatal: detected dubious ownership in repository at '/srv/x'"
        ))
        .code(),
        "git.dubious_ownership"
    );
    assert_eq!(
        git_error(&out(
            128,
            "fatal: not a git repository (or any of the parent directories): .git"
        ))
        .code(),
        "git.not_repository"
    );
    assert_eq!(
        git_error(&out(
            128,
            "fatal: cannot change to '/nope': No such file or directory"
        ))
        .code(),
        "git.no_such_path"
    );
    assert_eq!(git_error(&out(1, "boom")).code(), "git.failed");
}

// ---- live: the real scripts through sh against real repositories ------------------------

#[cfg(unix)]
mod live {
    use super::*;
    use crate::remote::shell::SudoWrap;
    use std::io::Write;
    use std::path::Path;
    use std::process::{Command, Stdio};

    fn have_git() -> bool {
        Command::new("git").arg("--version").output().is_ok()
    }

    /// Runs `script` exactly as the engine would (`sh -c '<line>'`).
    fn run(script: &Script, home: &Path, stdin: Option<&str>) -> (String, String, i32) {
        let line = script.command_line(SudoWrap::None).unwrap();
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(&line)
            .env("HOME", home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        if let Some(s) = stdin {
            input.write_all(s.as_bytes()).unwrap();
        }
        drop(input);
        let out = child.wait_with_output().unwrap();
        if out.status.code() == Some(2) {
            eprintln!("{line}\n{}", String::from_utf8_lossy(&out.stderr));
        }
        (
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
            out.status.code().unwrap_or(-1),
        )
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("HOME", dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    }

    fn repo() -> (tempfile::TempDir, String) {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("my repo");
        std::fs::create_dir(&dir).unwrap();
        // git reports the resolved path (macOS: /var -> /private/var).
        let dir = dir.canonicalize().unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@example.com"]);
        git(&dir, &["config", "user.name", "Тест"]);
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        std::fs::write(dir.join("$(touch pwned)"), "x\n").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "first"]);
        (t, dir.to_str().unwrap().to_owned())
    }

    #[test]
    fn the_whole_flow_works_on_a_real_repository() {
        if !have_git() {
            return;
        }
        let (t, r) = repo();
        let home = t.path();
        let root = Path::new(&r);
        std::fs::write(root.join("a.txt"), "a\nb\n").unwrap();
        std::fs::write(root.join("new file.txt"), "n\n").unwrap();

        // Overview.
        let (out, _, code) = run(&overview_script(&r).unwrap(), home, None);
        assert_eq!(code, 0);
        let o = parse::overview(&out).unwrap();
        assert_eq!(o.root, r);
        assert_eq!(o.branch.as_deref(), Some("main"));
        assert_eq!(o.changes.len(), 2);
        assert!(o.changes.iter().any(|c| c.kind == GitChangeKind::Untracked));

        // Diff of the worktree and of an untracked file.
        let (out, _, code) = run(
            &diff_script(&r, &GitDiffTarget::Worktree { path: None }).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        let d = parse::diff(&out, false);
        assert_eq!(d.files[0].additions, 1);
        let (out, _, code) = run(
            &diff_script(
                &r,
                &GitDiffTarget::Untracked {
                    path: "new file.txt".into(),
                },
            )
            .unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0, "--no-index exits 1, the script maps it to 0");
        assert_eq!(parse::diff(&out, false).files[0].kind, GitChangeKind::Added);

        // Stage, commit with a multi-line message on stdin.
        let (_, _, code) = run(
            &files_script(
                &r,
                GitFilesAction::Stage,
                &["a.txt".into(), "new file.txt".into()],
            )
            .unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        let msg = "second: it's \"quoted\" $(id)\n\nbody line";
        let (_, err, code) = run(&commit_script(&r, false).unwrap(), home, Some(msg));
        assert_eq!(code, 0, "{err}");

        // Log: two commits, the message intact.
        let (out, _, code) = run(&log_script(&r, 0, 10, false).unwrap(), home, None);
        assert_eq!(code, 0);
        let log = parse::log(&out);
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].subject, "second: it's \"quoted\" $(id)");
        assert!(log[0].refs.iter().any(|x| x == "HEAD -> main"));

        // Commit diff, root commit diff.
        let (out, _, code) = run(
            &diff_script(
                &r,
                &GitDiffTarget::Commit {
                    oid: log[0].oid.clone(),
                },
            )
            .unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        assert_eq!(parse::diff(&out, false).files.len(), 2);
        let (out, _, code) = run(
            &diff_script(
                &r,
                &GitDiffTarget::Commit {
                    oid: log[1].oid.clone(),
                },
            )
            .unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        assert_eq!(parse::diff(&out, false).files.len(), 2);

        // Branches: create, checkout, delete.
        let (_, _, code) = run(
            &branch_create_script(&r, "feature/x", None, true).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        let (_, _, code) = run(&checkout_script(&r, "main", None).unwrap(), home, None);
        assert_eq!(code, 0);
        let (_, _, code) = run(&branch_delete_script(&r, "feature/x").unwrap(), home, None);
        assert_eq!(code, 0);

        // Stash with a message, list, pop.
        std::fs::write(root.join("a.txt"), "changed\n").unwrap();
        let (_, _, code) = run(
            &stash_push_script(&r, "мой 'stash'", false).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        let (out, _, _) = run(&overview_script(&r).unwrap(), home, None);
        let o = parse::overview(&out).unwrap();
        assert_eq!(o.stashes.len(), 1);
        assert!(o.stashes[0].message.contains("мой 'stash'"));
        assert!(o.changes.is_empty());
        let (_, _, code) = run(
            &stash_script(&r, GitStashAction::Pop, 0).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);

        // Discard and clean.
        std::fs::write(root.join("junk.txt"), "j\n").unwrap();
        let (_, _, code) = run(
            &files_script(&r, GitFilesAction::Discard, &["a.txt".into()]).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        let (_, _, code) = run(
            &files_script(&r, GitFilesAction::Clean, &["junk.txt".into()]).unwrap(),
            home,
            None,
        );
        assert_eq!(code, 0);
        assert!(!root.join("junk.txt").exists());
        let (out, _, _) = run(&overview_script(&r).unwrap(), home, None);
        assert!(parse::overview(&out).unwrap().changes.is_empty());

        // Nothing in any file name or message ran.
        assert!(!root.join("pwned").exists());
    }

    #[test]
    fn discovery_finds_repositories_under_extra_roots() {
        if !have_git() {
            return;
        }
        let (t, r) = repo();
        let root = t.path().to_str().unwrap().to_owned();
        let (out, err, code) = run(
            &discover_script(
                std::slice::from_ref(&root),
                &[r.clone(), "/nonexistent/x".into()],
            )
            .unwrap(),
            t.path(),
            None,
        );
        assert_eq!(code, 0, "{err}");
        let d = parse::discovery(&out, &err, false);
        let found = d.repos.iter().find(|x| x.path == r).expect("found");
        assert_eq!(found.head, "main");
        assert!(found.added);
        assert!(
            d.repos
                .iter()
                .any(|x| x.path == "/nonexistent/x" && !x.exists)
        );
        assert!(d.roots.contains(&root));
    }

    #[test]
    fn not_a_repository_is_an_error_code() {
        if !have_git() {
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let p = t.path().to_str().unwrap().to_owned();
        let (out, err, code) = run(&overview_script(&p).unwrap(), t.path(), None);
        assert_eq!(code, 3);
        let e = git_error(&CommandOutput {
            stdout: out,
            stderr: err,
            exit_code: Some(3),
            truncated: false,
            duration_ms: 0,
        });
        assert_eq!(e.code(), "git.not_repository");
    }

    #[test]
    fn empty_repository_has_no_history_and_a_root_diff() {
        if !have_git() {
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("e");
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        let r = dir.to_str().unwrap().to_owned();
        let (out, _, code) = run(&overview_script(&r).unwrap(), t.path(), None);
        assert_eq!(code, 0);
        let o = parse::overview(&out).unwrap();
        assert_eq!(o.head, None);
        assert!(o.branches.is_empty());
        let (_, err, code) = run(&log_script(&r, 0, 10, false).unwrap(), t.path(), None);
        assert_ne!(code, 0);
        let e = err.to_ascii_lowercase();
        assert!(
            e.contains("does not have any commits") || e.contains("bad default revision"),
            "{err}"
        );
    }
}
