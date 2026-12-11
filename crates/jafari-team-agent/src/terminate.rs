//! Ending live sessions whose credential has been revoked (threat T4).
//!
//! `RevokedKeys` only stops **new** logins: a session opened with a
//! certificate that is revoked a minute later would otherwise live until
//! its owner logs out. After a newer revocation list is in effect the agent
//! therefore looks through its table of live sessions
//! ([`crate::sshlog::OpenSession`], kept on disk with the event queue) for
//! logins whose certificate serial, key id or key is on the list, and ends
//! their sshd process: `SIGTERM` (sshd closes the connection and the
//! session cleanly), and `SIGKILL` when the process is still there after a
//! grace period.
//!
//! This module sends signals as root, so it would rather do nothing than
//! signal the wrong process:
//!
//! - a session is only ever signalled when its process was identified at
//!   login ([`crate::proc::identify`]) and is **still** that process — same
//!   pid, same start time, root, named sshd, titled for the same OS user,
//!   not the listener, not the pid in sshd's pid file, not the agent. The
//!   check is repeated immediately before every signal;
//! - a revoked session that cannot be identified is reported
//!   (`revoked-active`) and left alone;
//! - the number of signals per pass is bounded; the rest follow on the next
//!   pass;
//! - nothing here depends on the list only growing: a session that is no
//!   longer on the list is simply no longer a candidate, and a `SIGKILL`
//!   that was pending for it is dropped.
//!
//! Between the last check and the signal the kernel could, in principle,
//! reuse the pid (the agent has no pidfd: the workspace forbids `unsafe`
//! and it signals through `kill(1)`). The window is a few milliseconds and
//! the pid would have to wrap around completely within it.
//!
//! What ending the sshd process does **not** do: processes the user
//! detached from the session (`nohup`, `tmux`, `systemd-run`) keep running.
//! That is a property of sshd sessions, not of the agent.

use std::fs;

use jafari_team_proto::SshdEvent;
use serde::{Deserialize, Serialize};

use crate::krl::Revocations;
use crate::paths::Paths;
use crate::proc::{self, ProcInfo, ProcTable};
use crate::sshlog::OpenSession;
use crate::system::System;

/// The agent ended a session (`reason`: why, and with which signal).
pub const KIND_TERMINATED: &str = "terminated";
/// A session with a revoked credential is still open and the agent did not
/// end it (`reason`: why not).
pub const KIND_REVOKED_ACTIVE: &str = "revoked-active";

pub const DEFAULT_GRACE_SECS: i64 = 10;
/// New `SIGTERM`s per pass.
const SIGNALS_PER_PASS: usize = 64;
const MARKS_MAX: usize = 4096;
const REASON_MAX: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Options {
    /// False (`--no-terminate`): revoked live sessions are reported only.
    pub enabled: bool,
    /// Seconds between `SIGTERM` and `SIGKILL`.
    pub grace_secs: i64,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            enabled: true,
            grace_secs: DEFAULT_GRACE_SECS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    /// Reported as revoked and active; not signalled (yet).
    Reported,
    /// `SIGTERM` sent.
    Term,
    /// `SIGKILL` sent.
    Kill,
}

/// What has been done about one revoked session; kept in the agent's state
/// so that a restart neither repeats an event nor forgets a grace period.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mark {
    pub pid: Option<u32>,
    /// Time of the login, with `port` the identity of the table entry.
    pub login_at: i64,
    pub port: u32,
    pub stage: Stage,
    /// When `stage` was entered.
    pub since: i64,
}

impl Mark {
    fn is_for(&self, s: &OpenSession) -> bool {
        self.pid == s.pid && self.login_at == s.at && self.port == s.port
    }
}

/// Outcome of one [`pass`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Pass {
    pub events: Vec<SshdEvent>,
    /// A `SIGTERM` is waiting for its grace period (or the per-pass bound
    /// was reached): run another pass after `grace_secs`.
    pub waiting: bool,
    /// Signals sent in this pass.
    pub signals: usize,
}

fn event(kind: &str, s: &OpenSession, now: i64, reason: &str) -> SshdEvent {
    SshdEvent {
        at: now,
        kind: kind.to_owned(),
        os_user: s.os_user.clone(),
        key_id: s.key_id.clone(),
        serial: s.serial,
        source_ip: s.ip.clone(),
        reason: reason
            .chars()
            .filter(|c| !c.is_control())
            .take(REASON_MAX)
            .collect(),
    }
}

/// The pid in sshd's pid file: the listener.
fn listener_pid(paths: &Paths) -> Option<u32> {
    paths
        .sshd_pid_files()
        .iter()
        .find_map(|file| fs::read_to_string(file).ok()?.trim().parse().ok())
}

/// The process to signal for `session`, checked now. `Err` says why there
/// is none; `Ok(None)` means the process is simply gone.
fn target(
    paths: &Paths,
    procs: &dyn ProcTable,
    session: &OpenSession,
) -> Result<Option<ProcInfo>, String> {
    let (Some(pid), Some(start)) = (session.pid, session.start_ticks) else {
        return Err("its sshd process was not identified at login".into());
    };
    if pid <= 1 || pid == std::process::id() || listener_pid(paths) == Some(pid) {
        return Err(format!("pid {pid} is not a session process"));
    }
    if proc::inspect(procs, pid).is_none() {
        return Ok(None);
    }
    proc::same_session(procs, pid, &session.os_user, start).map(Some)
}

fn signal(sys: &dyn System, name: &str, pid: u32) -> Result<(), String> {
    match sys.run("kill", &[name, &pid.to_string()]) {
        Ok(out) if out.success => Ok(()),
        Ok(out) => Err(format!("kill {name} {pid}: {}", out.message())),
        Err(e) => Err(format!("kill {name} {pid}: {e}")),
    }
}

/// `SIGKILL` for a session that ignored `SIGTERM`: first the unprivileged
/// sshd process that carries the connection (killing only its parent would
/// leave it serving), then the session process. Every pid is checked again
/// immediately before its signal.
fn kill_hard(
    paths: &Paths,
    sys: &dyn System,
    procs: &dyn ProcTable,
    session: &OpenSession,
    parent: &ProcInfo,
) -> Result<usize, String> {
    let mut sent = 0;
    for child in proc::session_children(procs, parent, &session.os_user) {
        let still = proc::inspect(procs, child.pid).is_some_and(|now| {
            now.ppid == parent.pid
                && now.start_ticks == child.start_ticks
                && proc::is_sshd_comm(&now.comm)
        });
        if still && signal(sys, "-KILL", child.pid).is_ok() {
            sent += 1;
        }
    }
    if target(paths, procs, session)?.is_some() {
        signal(sys, "-KILL", parent.pid)?;
        sent += 1;
    }
    Ok(sent)
}

/// One look at every live session against the revocation list.
///
/// `marks` is the memory between passes; it is pruned to the sessions that
/// still exist. Idempotent: a second pass over the same state sends nothing
/// and reports nothing.
#[allow(clippy::too_many_arguments)]
pub fn pass(
    paths: &Paths,
    sys: &dyn System,
    procs: &dyn ProcTable,
    revoked: &Revocations,
    sessions: &[OpenSession],
    marks: &mut Vec<Mark>,
    now: i64,
    options: Options,
) -> Pass {
    let mut out = Pass::default();
    // Sessions that ended, and sessions that are no longer revoked (the
    // list shrank): nothing is owed to them any more.
    marks.retain(|m| {
        sessions
            .iter()
            .any(|s| m.is_for(s) && revoked.find(&s.credential()).is_some())
    });
    if revoked.is_empty() {
        return out;
    }
    let mut terms = 0;
    for session in sessions {
        let Some(why) = revoked.find(&session.credential()) else {
            continue;
        };
        let index = marks.iter().position(|m| m.is_for(session));
        let stage = index.map(|i| marks[i].stage);
        // What this pass did about the session: a new stage and an event.
        let mut step: Option<(Stage, &str, String)> = None;
        // Not ended, and why: said once, tried again on every pass.
        let left_alone = |cause: &str| {
            stage.is_none().then(|| {
                (
                    Stage::Reported,
                    KIND_REVOKED_ACTIVE,
                    format!("{why}; session not ended: {cause}"),
                )
            })
        };
        match stage {
            None | Some(Stage::Reported) => {
                if !options.enabled {
                    step = left_alone("termination is switched off (--no-terminate)");
                } else if terms >= SIGNALS_PER_PASS {
                    out.waiting = true;
                } else {
                    match target(paths, procs, session) {
                        // Gone already: the follower closes the session.
                        Ok(None) => {}
                        Err(cause) => step = left_alone(&cause),
                        Ok(Some(process)) => match signal(sys, "-TERM", process.pid) {
                            Ok(()) => {
                                terms += 1;
                                out.signals += 1;
                                out.waiting = true;
                                step =
                                    Some((Stage::Term, KIND_TERMINATED, format!("{why}; SIGTERM")));
                            }
                            Err(cause) => step = left_alone(&cause),
                        },
                    }
                }
            }
            Some(Stage::Term) if options.enabled => {
                let waited = now.saturating_sub(index.map_or(now, |i| marks[i].since));
                // Gone, or no longer provably the same process: nothing.
                if let Ok(Some(process)) = target(paths, procs, session) {
                    if waited < options.grace_secs {
                        out.waiting = true;
                    } else {
                        match kill_hard(paths, sys, procs, session, &process) {
                            Ok(sent) if sent > 0 => {
                                out.signals += sent;
                                step = Some((
                                    Stage::Kill,
                                    KIND_TERMINATED,
                                    format!("{why}; SIGKILL after {waited} s"),
                                ));
                            }
                            // Not signalled: try again on the next pass.
                            _ => out.waiting = true,
                        }
                    }
                }
            }
            Some(Stage::Term | Stage::Kill) => {}
        }
        let Some((stage, kind, reason)) = step else {
            continue;
        };
        out.events.push(event(kind, session, now, &reason));
        match index {
            Some(i) => {
                marks[i].stage = stage;
                marks[i].since = now;
            }
            None if marks.len() < MARKS_MAX => marks.push(Mark {
                pid: session.pid,
                login_at: session.at,
                port: session.port,
                stage,
                since: now,
            }),
            None => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::krl::{self, fingerprint};
    use crate::proc::{ProcFs, fake};
    use crate::system::{CmdOutput, ScriptedSystem};
    use jafari_team_ca::{CaRevocations, Krl};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    const CA: [u8; 4] = [1, 2, 3, 4];
    const OTHER_CA: [u8; 4] = [9, 9, 9, 9];
    const DEVICE: [u8; 6] = [7, 7, 7, 7, 7, 7];

    struct Env {
        _dir: tempfile::TempDir,
        paths: Paths,
        proc_dir: PathBuf,
        procs: ProcFs,
        /// `kill -TERM` makes the process exit (removes it from the table).
        term_works: Arc<AtomicBool>,
        sys: ScriptedSystem,
    }

    fn env() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        let proc_dir = paths.at("/proc");
        fs::create_dir_all(&proc_dir).unwrap();
        fs::create_dir_all(paths.at("/run")).unwrap();
        fs::write(paths.at("/run/sshd.pid"), "100\n").unwrap();
        fake::write(
            &proc_dir,
            100,
            1,
            "sshd",
            0,
            10,
            "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
        );
        let term_works = Arc::new(AtomicBool::new(true));
        let (works, table) = (term_works.clone(), proc_dir.clone());
        let sys = ScriptedSystem::new(move |program, args| {
            assert_eq!(program, "kill", "only kill may be run here");
            let pid: u32 = args[1].parse().unwrap();
            if args[0] == "-KILL" || works.load(Ordering::SeqCst) {
                fake::remove(&table, pid);
            }
            Ok(CmdOutput::ok(""))
        });
        Env {
            procs: ProcFs::new(proc_dir.clone()),
            _dir: dir,
            paths,
            proc_dir,
            term_works,
            sys,
        }
    }

    /// A login of `user` by process `pid` (started at tick `pid * 10`), with
    /// a certificate of `CA`.
    fn session(pid: u32, user: &str, serial: u64) -> OpenSession {
        OpenSession {
            ip: "10.0.0.7".into(),
            port: 40_000 + pid,
            os_user: user.into(),
            key_id: format!("{user}@acme/laptop/{serial}"),
            serial: Some(serial),
            at: 1_000,
            pid: Some(pid),
            key_fp: format!("SHA256:key-of-{serial}"),
            ca_fp: fingerprint(&CA),
            start_ticks: Some(u64::from(pid) * 10),
            closing: None,
            gone: false,
        }
    }

    fn live(e: &Env, pid: u32, user: &str) {
        fake::write(
            &e.proc_dir,
            pid,
            100,
            "sshd",
            0,
            u64::from(pid) * 10,
            &format!("sshd: {user} [priv]"),
        );
        fake::write(
            &e.proc_dir,
            pid + 1,
            pid,
            "sshd",
            1000,
            u64::from(pid) * 10 + 5,
            &format!("sshd: {user}@pts/0"),
        );
    }

    fn list(serials: &[u64], key_ids: &[&str], keys: &[&[u8]]) -> Revocations {
        let krl = Krl {
            version: 2,
            comment: String::new(),
            cas: vec![CaRevocations {
                ca_key: CA.to_vec(),
                serials: serials.to_vec(),
                key_ids: key_ids.iter().map(|s| (*s).to_owned()).collect(),
            }],
            keys: keys.iter().map(|k| k.to_vec()).collect(),
        };
        krl::read(&krl.encode(0)).unwrap()
    }

    fn run(
        e: &Env,
        revoked: &Revocations,
        sessions: &[OpenSession],
        marks: &mut Vec<Mark>,
        now: i64,
    ) -> Pass {
        pass(
            &e.paths,
            &e.sys,
            &e.procs,
            revoked,
            sessions,
            marks,
            now,
            Options::default(),
        )
    }

    #[test]
    fn a_revoked_serial_ends_its_session_and_only_that_one() {
        let e = env();
        live(&e, 200, "deploy");
        live(&e, 300, "intern");
        let sessions = [session(200, "deploy", 1001), session(300, "intern", 1002)];
        let mut marks = Vec::new();
        let done = run(&e, &list(&[1001], &[], &[]), &sessions, &mut marks, 2_000);
        assert_eq!(e.sys.calls(), ["kill -TERM 200"]);
        assert_eq!(done.signals, 1);
        assert_eq!(done.events.len(), 1);
        let ev = &done.events[0];
        assert_eq!(
            (ev.kind.as_str(), ev.os_user.as_str(), ev.serial, ev.at),
            ("terminated", "deploy", Some(1001), 2_000)
        );
        assert_eq!(ev.key_id, "deploy@acme/laptop/1001");
        assert_eq!(ev.source_ip, "10.0.0.7");
        assert_eq!(ev.reason, "certificate serial 1001 revoked; SIGTERM");
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].stage, Stage::Term);

        // Idempotent: the process is gone, nothing more is sent or said.
        let again = run(&e, &list(&[1001], &[], &[]), &sessions, &mut marks, 2_001);
        assert_eq!(again, Pass::default());
        assert_eq!(e.sys.count("kill"), 1);
        // The follower closed the session: its mark goes.
        let after = run(
            &e,
            &list(&[1001], &[], &[]),
            &sessions[1..],
            &mut marks,
            2_002,
        );
        assert_eq!(after, Pass::default());
        assert!(marks.is_empty());
    }

    #[test]
    fn key_id_and_device_key_end_sessions_too() {
        let e = env();
        live(&e, 200, "deploy");
        live(&e, 300, "intern");
        live(&e, 400, "ops");
        let mut by_key = session(300, "intern", 1002);
        by_key.key_fp = fingerprint(&DEVICE);
        // A plain-key login (no certificate) with the revoked device key.
        let mut plain = session(400, "ops", 0);
        plain.serial = None;
        plain.key_id = String::new();
        plain.ca_fp = String::new();
        plain.key_fp = fingerprint(&DEVICE);
        let sessions = [session(200, "deploy", 1001), by_key, plain];
        let mut marks = Vec::new();
        let done = run(
            &e,
            &list(&[], &["deploy@acme/laptop/1001"], &[&DEVICE]),
            &sessions,
            &mut marks,
            2_000,
        );
        assert_eq!(
            e.sys.calls(),
            ["kill -TERM 200", "kill -TERM 300", "kill -TERM 400"]
        );
        assert_eq!(done.events[0].reason, "certificate key id revoked; SIGTERM");
        assert!(done.events[1].reason.starts_with("key SHA256:"));
        assert!(done.events[1].reason.ends_with(" revoked; SIGTERM"));
        assert_eq!(done.events[2].key_id, "");
    }

    #[test]
    fn unrelated_sessions_and_other_cas_are_never_signalled() {
        let e = env();
        live(&e, 200, "deploy");
        live(&e, 300, "intern");
        live(&e, 400, "ops");
        // Same serial, certificate of another CA.
        let mut foreign = session(300, "intern", 1001);
        foreign.ca_fp = fingerprint(&OTHER_CA);
        // A password login.
        let mut password = session(400, "ops", 0);
        password.serial = None;
        password.key_id = String::new();
        password.key_fp = String::new();
        password.ca_fp = String::new();
        let sessions = [session(200, "deploy", 5), foreign, password];
        let mut marks = Vec::new();
        let done = run(
            &e,
            &list(&[1001], &["x"], &[&DEVICE]),
            &sessions,
            &mut marks,
            2_000,
        );
        assert_eq!(done, Pass::default());
        assert!(e.sys.calls().is_empty() && marks.is_empty());
        // An empty list revokes nothing.
        let done = run(&e, &list(&[], &[], &[]), &sessions, &mut marks, 2_000);
        assert_eq!(done, Pass::default());
    }

    #[test]
    fn a_stale_or_reused_pid_is_reported_or_ignored_never_signalled() {
        let e = env();
        let revoked = list(&[1001, 1002, 1003, 1004, 1005, 1006], &[], &[]);
        // 200: the process is gone.
        // 300: the pid now belongs to a younger sshd session of the same user.
        fake::write(
            &e.proc_dir,
            300,
            100,
            "sshd",
            0,
            99_999,
            "sshd: intern [priv]",
        );
        // 400: the pid now belongs to an unrelated root process.
        fake::write(&e.proc_dir, 400, 1, "cron", 0, 4_000, "/usr/sbin/cron -f");
        // 500: same start time, but another user's session title.
        fake::write(&e.proc_dir, 500, 100, "sshd", 0, 5_000, "sshd: root@pts/3");
        // 600: never identified at login.
        live(&e, 600, "late");
        let mut unidentified = session(600, "late", 1005);
        unidentified.start_ticks = None;
        // 700: no pid at all.
        let mut no_pid = session(700, "nopid", 1006);
        no_pid.pid = None;
        let sessions = [
            session(200, "deploy", 1001),
            session(300, "intern", 1002),
            session(400, "ops", 1003),
            session(500, "dba", 1004),
            unidentified,
            no_pid,
        ];
        let mut marks = Vec::new();
        let done = run(&e, &revoked, &sessions, &mut marks, 2_000);
        assert!(e.sys.calls().is_empty(), "{:?}", e.sys.calls());
        assert_eq!(done.signals, 0);
        let said: Vec<(&str, &str)> = done
            .events
            .iter()
            .map(|ev| (ev.os_user.as_str(), ev.reason.as_str()))
            .collect();
        assert_eq!(
            done.events
                .iter()
                .filter(|ev| ev.kind == "revoked-active")
                .count(),
            5
        );
        assert!(
            said[0].1.contains("pid 300 now belongs to another process"),
            "{said:?}"
        );
        assert!(said[1].1.contains("another process") || said[1].1.contains("not sshd"));
        assert!(
            said[2].1.contains("not an sshd session of this user"),
            "{said:?}"
        );
        assert!(said[3].1.contains("not identified at login"));
        assert!(said[4].1.contains("not identified at login"));
        assert!(said.iter().all(|(_, r)| r.contains("session not ended")));
        // Reported once.
        let again = run(&e, &revoked, &sessions, &mut marks, 2_030);
        assert!(again.events.is_empty() && e.sys.calls().is_empty());
    }

    #[test]
    fn the_listener_the_pid_file_and_the_agent_itself_are_out_of_reach() {
        let e = env();
        // Sessions whose recorded pid is the listener (with the listener's
        // real start time), a process titled like a session but named in
        // sshd's pid file, and the agent's own pid.
        let mut at_listener = session(100, "deploy", 1001);
        at_listener.start_ticks = Some(10);
        fake::write(&e.proc_dir, 150, 1, "sshd", 0, 1_500, "sshd: deploy [priv]");
        fs::write(e.paths.at("/run/sshd.pid"), "150\n").unwrap();
        let in_pid_file = session(150, "deploy", 1002);
        let me = std::process::id();
        fake::write(&e.proc_dir, me, 1, "sshd", 0, 77, "sshd: deploy [priv]");
        let mut own = session(me, "deploy", 1003);
        own.start_ticks = Some(77);
        let sessions = [at_listener, in_pid_file, own];
        let mut marks = Vec::new();
        let done = run(
            &e,
            &list(&[1001, 1002, 1003], &[], &[]),
            &sessions,
            &mut marks,
            2_000,
        );
        assert!(e.sys.calls().is_empty(), "{:?}", e.sys.calls());
        assert_eq!(done.events.len(), 3);
        assert!(
            done.events[0].reason.contains("listener"),
            "{}",
            done.events[0].reason
        );
        assert!(done.events[1].reason.contains("not a session process"));
        assert!(done.events[2].reason.contains("not a session process"));
    }

    #[test]
    fn sigkill_follows_only_after_the_grace_period_and_takes_the_child_first() {
        let e = env();
        e.term_works.store(false, Ordering::SeqCst);
        live(&e, 200, "deploy");
        // Another user's session and an unrelated child must survive.
        live(&e, 300, "intern");
        fake::write(&e.proc_dir, 250, 200, "bash", 1000, 2_100, "-bash");
        let sessions = [session(200, "deploy", 1001), session(300, "intern", 1002)];
        let revoked = list(&[1001], &[], &[]);
        let mut marks = Vec::new();
        let first = run(&e, &revoked, &sessions, &mut marks, 2_000);
        assert!(first.waiting);
        assert_eq!(e.sys.calls(), ["kill -TERM 200"]);
        // Inside the grace period: nothing, but still waiting.
        let early = run(&e, &revoked, &sessions, &mut marks, 2_009);
        assert!(early.waiting && early.events.is_empty());
        assert_eq!(e.sys.count("kill"), 1);
        let late = run(&e, &revoked, &sessions, &mut marks, 2_010);
        assert_eq!(
            e.sys.calls(),
            ["kill -TERM 200", "kill -KILL 201", "kill -KILL 200"]
        );
        assert_eq!(late.signals, 2);
        assert_eq!(late.events.len(), 1);
        assert_eq!(late.events[0].kind, "terminated");
        assert_eq!(
            late.events[0].reason,
            "certificate serial 1001 revoked; SIGKILL after 10 s"
        );
        assert_eq!(marks[0].stage, Stage::Kill);
        assert!(!late.waiting);
        // Nothing after that.
        let after = run(&e, &revoked, &sessions, &mut marks, 2_100);
        assert_eq!(after, Pass::default());
        assert_eq!(e.sys.count("kill"), 3);
    }

    #[test]
    fn no_sigkill_when_the_pid_changed_hands_or_the_list_shrank() {
        let e = env();
        e.term_works.store(false, Ordering::SeqCst);
        live(&e, 200, "deploy");
        live(&e, 300, "intern");
        let sessions = [session(200, "deploy", 1001), session(300, "intern", 1002)];
        let revoked = list(&[1001, 1002], &[], &[]);
        let mut marks = Vec::new();
        run(&e, &revoked, &sessions, &mut marks, 2_000);
        assert_eq!(e.sys.count("kill -TERM"), 2);
        // 200 exited on its own and its pid was reused by another session of
        // the same user; serial 1002 was taken off the list.
        fake::write(
            &e.proc_dir,
            200,
            100,
            "sshd",
            0,
            123_456,
            "sshd: deploy [priv]",
        );
        let shrunk = list(&[1001], &[], &[]);
        let late = run(&e, &shrunk, &sessions, &mut marks, 2_060);
        assert_eq!(e.sys.count("kill -KILL"), 0, "{:?}", e.sys.calls());
        assert!(late.events.is_empty());
        // The mark of the session that is no longer revoked is gone.
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].pid, Some(200));
    }

    #[test]
    fn dry_run_reports_once_and_signals_nothing_until_it_is_switched_on() {
        let e = env();
        live(&e, 200, "deploy");
        let sessions = [session(200, "deploy", 1001)];
        let revoked = list(&[1001], &[], &[]);
        let off = Options {
            enabled: false,
            ..Options::default()
        };
        let mut marks = Vec::new();
        let dry = pass(
            &e.paths, &e.sys, &e.procs, &revoked, &sessions, &mut marks, 2_000, off,
        );
        assert!(e.sys.calls().is_empty());
        assert_eq!(dry.events.len(), 1);
        assert_eq!(dry.events[0].kind, "revoked-active");
        assert_eq!(
            dry.events[0].reason,
            "certificate serial 1001 revoked; session not ended: termination is switched off (--no-terminate)"
        );
        assert!(!dry.waiting);
        let again = pass(
            &e.paths, &e.sys, &e.procs, &revoked, &sessions, &mut marks, 2_030, off,
        );
        assert_eq!(again, Pass::default());
        // Restarted without --no-terminate: now it is ended.
        let on = run(&e, &revoked, &sessions, &mut marks, 2_060);
        assert_eq!(e.sys.calls(), ["kill -TERM 200"]);
        assert_eq!(on.events[0].kind, "terminated");
    }

    #[test]
    fn a_failing_kill_is_reported_once_and_retried() {
        let e = env();
        live(&e, 200, "deploy");
        let sys = ScriptedSystem::new(|_, _| Ok(CmdOutput::failed("Operation not permitted")));
        let sessions = [session(200, "deploy", 1001)];
        let revoked = list(&[1001], &[], &[]);
        let mut marks = Vec::new();
        let opts = Options::default();
        let first = pass(
            &e.paths, &sys, &e.procs, &revoked, &sessions, &mut marks, 2_000, opts,
        );
        assert_eq!(first.events.len(), 1);
        assert_eq!(first.events[0].kind, "revoked-active");
        assert!(first.events[0].reason.contains("Operation not permitted"));
        let second = pass(
            &e.paths, &sys, &e.procs, &revoked, &sessions, &mut marks, 2_030, opts,
        );
        assert!(second.events.is_empty());
        assert_eq!(sys.count("kill -TERM 200"), 2);
    }

    #[test]
    fn the_number_of_signals_per_pass_is_bounded() {
        let e = env();
        let mut sessions = Vec::new();
        let mut serials = Vec::new();
        for i in 0..(SIGNALS_PER_PASS as u32 + 10) {
            let pid = 1_000 + i * 2;
            live(&e, pid, "deploy");
            sessions.push(session(pid, "deploy", u64::from(pid)));
            serials.push(u64::from(pid));
        }
        let revoked = list(&serials, &[], &[]);
        let mut marks = Vec::new();
        let first = run(&e, &revoked, &sessions, &mut marks, 2_000);
        assert_eq!(first.signals, SIGNALS_PER_PASS);
        assert!(first.waiting);
        let second = run(&e, &revoked, &sessions, &mut marks, 2_001);
        assert_eq!(second.signals, 10);
        assert_eq!(e.sys.count("kill -TERM"), SIGNALS_PER_PASS + 10);
    }
}
