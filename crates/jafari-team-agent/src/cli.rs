//! Command line: `enroll`, `run`, `status`, `unenroll`.

use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use jafari_team_proto::AgentEnrollRequest;

use crate::daemon::{self, Daemon};
use crate::follow::{Follower, LogSource};
use crate::fsutil::{self, MODE_PRIVATE_DIR, MODE_PRIVATE_FILE};
use crate::http::{TeamClient, Trust};
use crate::paths::Paths;
use crate::proc::ProcFs;
use crate::spool::{self, Spool};
use crate::state::State;
use crate::system::{self, System};
use crate::{AGENT_VERSION, apply, enforce, log, terminate, timeutil};

pub const ENROLL_TOKEN_ENV: &str = "JAFARI_TEAM_ENROLL_TOKEN";

pub const USAGE: &str = "\
jafari-team-agent — Jafari Terminal Teams agent for a target server

Usage: jafari-team-agent [--root DIR] <command> [options]

Commands:
  enroll     Register this server with the Team Server
               --server URL         https:// address of the Team Server
               --token-stdin        read the one-time enrolment token from
                                    standard input (same as --token -), or
               --token-file FILE    a file holding it, or the environment
                                    variable JAFARI_TEAM_ENROLL_TOKEN
               --token TOKEN        the token itself: visible in the process
                                    list and the shell history, avoid
               --ca-file PEM        trust only this CA for the Team Server
               --insecure-http      allow http:// to a loopback address (tests)
               --force              replace an existing enrolment
  run        Run the service (started by systemd)
               --log-source SRC     auto (default), journald, file:/path, none
               --once               one poll and report, then exit
               --max-queued-events N  bound of the on-disk event queue
               --no-terminate       do not end live sessions whose certificate
                                    or key was revoked; only report them
               --terminate-grace S  seconds between SIGTERM and SIGKILL for
                                    such a session (default 10)
               --assume-cert-login-works
                                    switch certificates-only enforcement on
                                    without waiting for a certificate login
                                    to be seen on this server
               --max-poll-age S     report the revocation list as stale when
                                    the Team Server has not confirmed it for
                                    S seconds (default 300)
  status     Show applied versions, last contact and last error
               --json               machine-readable
               --max-poll-age S     a last successful poll older than S
                                    seconds is a problem (default 300)
             Exit code: 0 healthy, 1 not enrolled, 2 enrolled with a problem
  unenroll   Remove the team settings from sshd and forget the Team Server
               --force              delete team files even if sshd could not
                                    be checked or reloaded
  version    Print the version

  --root DIR  Prefix for every path (default /); for tests.
";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Enroll {
        server: String,
        token: Option<String>,
        token_stdin: bool,
        token_file: Option<PathBuf>,
        ca_file: Option<PathBuf>,
        insecure_http: bool,
        force: bool,
    },
    Run {
        log_source: String,
        once: bool,
        max_events: usize,
        options: daemon::Options,
    },
    Status {
        json: bool,
        max_poll_age_secs: i64,
    },
    Unenroll {
        force: bool,
    },
    Version,
    Help,
}

/// Arguments (without the program name) to the root prefix and a command.
pub fn parse(args: &[String]) -> Result<(PathBuf, Command), String> {
    // `--key=value` is the same as `--key value`.
    let mut words: Vec<String> = Vec::new();
    for arg in args {
        match arg.split_once('=') {
            Some((key, value)) if key.starts_with("--") => {
                words.push(key.to_owned());
                words.push(value.to_owned());
            }
            _ => words.push(arg.clone()),
        }
    }
    let mut words = words.into_iter();
    let mut root = PathBuf::from("/");
    let mut command: Option<String> = None;
    let mut values: std::collections::BTreeMap<&'static str, String> = Default::default();
    let mut flags: std::collections::BTreeSet<&'static str> = Default::default();
    const VALUES: [&str; 8] = [
        "--server",
        "--token",
        "--token-file",
        "--ca-file",
        "--log-source",
        "--max-queued-events",
        "--terminate-grace",
        "--max-poll-age",
    ];
    const FLAGS: [&str; 7] = [
        "--insecure-http",
        "--force",
        "--once",
        "--json",
        "--token-stdin",
        "--no-terminate",
        "--assume-cert-login-works",
    ];
    while let Some(word) = words.next() {
        if word == "--root" {
            root = PathBuf::from(words.next().ok_or("--root needs a directory")?);
        } else if word == "--help" || word == "-h" {
            return Ok((root, Command::Help));
        } else if word == "--version" || word == "-V" {
            return Ok((root, Command::Version));
        } else if let Some(key) = VALUES.iter().find(|k| **k == word) {
            let value = words.next().ok_or_else(|| format!("{key} needs a value"))?;
            values.insert(key, value);
        } else if let Some(key) = FLAGS.iter().find(|k| **k == word) {
            flags.insert(key);
        } else if word.starts_with('-') {
            return Err(format!("unknown option {word}"));
        } else if command.is_none() {
            command = Some(word);
        } else {
            return Err(format!("unexpected argument {word:?}"));
        }
    }
    let allowed = |command: &str, options: &[&str]| -> Result<(), String> {
        let given = values.keys().chain(flags.iter());
        match given.into_iter().find(|k| !options.contains(k)) {
            Some(extra) => Err(format!("{extra} is not an option of `{command}`")),
            None => Ok(()),
        }
    };
    let seconds = |key: &str, default: i64, max: i64| -> Result<i64, String> {
        match values.get(key) {
            None => Ok(default),
            Some(n) => n
                .parse()
                .ok()
                .filter(|n| (1..=max).contains(n))
                .ok_or_else(|| format!("{key} needs a number of seconds from 1 to {max}")),
        }
    };
    let command = match command.as_deref() {
        None | Some("help") => Command::Help,
        Some("version") => Command::Version,
        Some("enroll") => {
            allowed(
                "enroll",
                &[
                    "--server",
                    "--token",
                    "--token-stdin",
                    "--token-file",
                    "--ca-file",
                    "--insecure-http",
                    "--force",
                ],
            )?;
            // `--token -` is `--token-stdin`.
            let token = values.get("--token").cloned().filter(|t| t != "-");
            let token_stdin =
                flags.contains("--token-stdin") || values.get("--token").is_some_and(|t| t == "-");
            let token_file = values.get("--token-file").map(PathBuf::from);
            if usize::from(token.is_some())
                + usize::from(token_stdin)
                + usize::from(token_file.is_some())
                > 1
            {
                return Err(
                    "give the enrolment token one way: --token-stdin, --token-file or --token"
                        .into(),
                );
            }
            Command::Enroll {
                server: values
                    .get("--server")
                    .cloned()
                    .ok_or("enroll needs --server URL")?,
                token,
                token_stdin,
                token_file,
                ca_file: values.get("--ca-file").map(PathBuf::from),
                insecure_http: flags.contains("--insecure-http"),
                force: flags.contains("--force"),
            }
        }
        Some("run") => {
            allowed(
                "run",
                &[
                    "--log-source",
                    "--once",
                    "--max-queued-events",
                    "--no-terminate",
                    "--terminate-grace",
                    "--assume-cert-login-works",
                    "--max-poll-age",
                ],
            )?;
            Command::Run {
                log_source: values
                    .get("--log-source")
                    .cloned()
                    .unwrap_or_else(|| "auto".into()),
                once: flags.contains("--once"),
                max_events: match values.get("--max-queued-events") {
                    Some(n) => n
                        .parse()
                        .ok()
                        .filter(|n| *n > 0)
                        .ok_or("--max-queued-events needs a positive number")?,
                    None => spool::DEFAULT_MAX_EVENTS,
                },
                options: daemon::Options {
                    terminate: terminate::Options {
                        enabled: !flags.contains("--no-terminate"),
                        grace_secs: seconds(
                            "--terminate-grace",
                            terminate::DEFAULT_GRACE_SECS,
                            600,
                        )?,
                    },
                    assume_cert_login_works: flags.contains("--assume-cert-login-works"),
                    max_poll_age_secs: seconds(
                        "--max-poll-age",
                        daemon::DEFAULT_MAX_POLL_AGE_SECS,
                        7 * 86_400,
                    )?,
                },
            }
        }
        Some("status") => {
            allowed("status", &["--json", "--max-poll-age"])?;
            Command::Status {
                json: flags.contains("--json"),
                max_poll_age_secs: seconds(
                    "--max-poll-age",
                    daemon::DEFAULT_MAX_POLL_AGE_SECS,
                    7 * 86_400,
                )?,
            }
        }
        Some("unenroll") => {
            allowed("unenroll", &["--force"])?;
            Command::Unenroll {
                force: flags.contains("--force"),
            }
        }
        Some(other) => return Err(format!("unknown command {other:?}")),
    };
    Ok((root, command))
}

fn hostname(paths: &Paths, sys: &dyn System) -> String {
    let from_file = |file: &str| {
        std::fs::read_to_string(paths.at(file))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };
    from_file("/etc/hostname")
        .or_else(|| from_file("/proc/sys/kernel/hostname"))
        .or_else(|| {
            sys.run("hostname", &[])
                .ok()
                .map(|o| o.stdout.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "unknown".into())
}

/// A token is one short line; nothing longer is read from standard input.
const TOKEN_MAX: u64 = 4096;

/// Where the enrolment token of `enroll` comes from.
pub struct TokenSource<'a> {
    pub token: Option<String>,
    pub stdin: bool,
    pub file: Option<PathBuf>,
    pub input: &'a mut dyn Read,
}

impl std::fmt::Debug for TokenSource<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenSource").finish_non_exhaustive()
    }
}

fn enrolment_token(source: TokenSource<'_>) -> Result<String, String> {
    let token = match (source.token, source.stdin, source.file) {
        (Some(token), _, _) => {
            // Arguments are readable by every local user for as long as the
            // process lives, and stay in the shell history.
            log::warn(
                "the enrolment token was given on the command line, where the process list and \
                 the shell history show it; prefer --token-stdin, --token-file or the \
                 JAFARI_TEAM_ENROLL_TOKEN variable",
            );
            token
        }
        (None, true, _) => {
            let mut text = String::new();
            source
                .input
                .take(TOKEN_MAX)
                .read_to_string(&mut text)
                .map_err(|e| format!("cannot read the enrolment token from standard input: {e}"))?;
            text
        }
        (None, false, Some(file)) => std::fs::read_to_string(&file)
            .map_err(|e| format!("cannot read {}: {e}", file.display()))?,
        (None, false, None) => std::env::var(ENROLL_TOKEN_ENV).map_err(|_| {
            format!("enroll needs --token-stdin, --token-file or the {ENROLL_TOKEN_ENV} variable")
        })?,
    };
    let token = token.trim().to_owned();
    if token.is_empty() {
        return Err("the enrolment token is empty".into());
    }
    Ok(token)
}

#[allow(clippy::too_many_arguments)]
fn enroll(
    paths: &Paths,
    sys: &dyn System,
    out: &mut dyn Write,
    server: &str,
    token: TokenSource<'_>,
    ca_file: Option<PathBuf>,
    insecure_http: bool,
    force: bool,
) -> Result<i32, String> {
    let previous = State::load(paths).map_err(|e| e.to_string())?;
    if let Some(p) = previous.as_ref().filter(|p| p.is_enrolled())
        && !force
    {
        return Err(format!(
            "this server is already enrolled with {} as {}; run `jafari-team-agent unenroll` \
                 first, or repeat with --force",
            p.server_url, p.server_id
        ));
    }
    let token = enrolment_token(token)?;
    let host_key_path = paths.host_key_pub();
    let host_public_key = std::fs::read_to_string(&host_key_path)
        .map_err(|e| {
            format!(
                "cannot read the ed25519 host key {}: {e} (create it with `ssh-keygen -A`)",
                host_key_path.display()
            )
        })?
        .trim()
        .to_owned();
    if !host_public_key.starts_with("ssh-ed25519 ") {
        return Err(format!(
            "{} is not an ed25519 public key",
            host_key_path.display()
        ));
    }
    let sshd_version = system::sshd_version(sys);
    if sshd_version.is_empty() {
        return Err("cannot run `sshd -V`: is the OpenSSH server installed?".into());
    }

    fsutil::ensure_dir(&paths.state_dir(), MODE_PRIVATE_DIR).map_err(|e| e.to_string())?;
    let pinned = paths.server_ca_file();
    if let Some(ca_file) = &ca_file {
        let pem = std::fs::read(ca_file)
            .map_err(|e| format!("cannot read {}: {e}", ca_file.display()))?;
        fsutil::write_atomic(&pinned, &pem, MODE_PRIVATE_FILE).map_err(|e| e.to_string())?;
    }
    let trust = if ca_file.is_some() {
        Trust::Pinned(&pinned)
    } else {
        Trust::System
    };
    let client = TeamClient::new(server, &trust, insecure_http).map_err(|e| e.to_string())?;
    let response = client
        .enroll(&AgentEnrollRequest {
            token,
            hostname: hostname(paths, sys),
            host_public_key,
            sshd_version: sshd_version.clone(),
            agent_version: AGENT_VERSION.to_owned(),
        })
        .map_err(|e| e.to_string())?;
    if response.server_id.is_empty() || response.agent_token.is_empty() {
        return Err("the Team Server answered without a server id or agent token".into());
    }
    if ca_file.is_none() {
        let _ = fsutil::remove_opt(&pinned);
    }
    let state = State {
        server_url: server.trim_end_matches('/').to_owned(),
        server_id: response.server_id,
        agent_token: response.agent_token,
        insecure_http,
        pinned_ca: ca_file.is_some(),
        enrolled_at: timeutil::now(),
        sshd_version,
        // A new enrolment starts from version 0: another Team Server (or a
        // restored one) numbers its bundles independently.
        host_cert_managed: previous.is_some_and(|p| p.host_cert_managed),
        ..State::default()
    };
    state.save(paths).map_err(|e| e.to_string())?;
    let _ = writeln!(
        out,
        "Enrolled as server {} at {}.",
        state.server_id, state.server_url
    );
    if let Err(instruction) = apply::check_include(paths) {
        let _ = writeln!(out, "\nAction needed: {instruction}.");
    }
    let _ = writeln!(
        out,
        "Start the service: systemctl enable --now jafari-team-agent"
    );
    Ok(0)
}

fn run(
    paths: &Paths,
    sys: Arc<dyn System>,
    log_source: &str,
    once: bool,
    max_events: usize,
    options: daemon::Options,
) -> Result<i32, String> {
    let state = match State::load(paths).map_err(|e| e.to_string())? {
        Some(state) if state.is_enrolled() => state,
        Some(state) if state.unenrolling => {
            log::info("unenrolment in progress; nothing to run");
            return Ok(0);
        }
        _ => {
            return Err("this server is not enrolled; run `jafari-team-agent enroll` first".into());
        }
    };
    let source = LogSource::parse(log_source, paths)?;
    let (spool, damaged) = Spool::open(paths.spool_file(), max_events)
        .map_err(|e| format!("cannot open the event queue: {e}"))?;
    let follower_error = Arc::new(Mutex::new(String::new()));
    if damaged {
        log::warn("the event queue file was damaged and has been set aside; starting empty");
    }
    let spool = Arc::new(Mutex::new(spool));
    let procs = Arc::new(ProcFs::new(paths.at("/proc")));
    let mut daemon = Daemon::new(
        paths.clone(),
        sys.clone(),
        state,
        spool.clone(),
        follower_error.clone(),
        procs.clone(),
        options,
    )
    .map_err(|e| e.to_string())?;
    if once {
        daemon.tick();
        let state = daemon.state();
        return Ok(i32::from(
            daemon.failures() > 0 || !state.last_error.is_empty(),
        ));
    }
    log::info(&format!(
        "jafari-team-agent {AGENT_VERSION} for server {}; sshd log: {}",
        daemon.state().server_id,
        match &source {
            LogSource::Journald => "journald".to_owned(),
            LogSource::File(path) => path.display().to_string(),
            LogSource::None => "none found, logins are not reported".to_owned(),
        }
    ));
    if !options.terminate.enabled {
        log::warn(
            "--no-terminate: live sessions with a revoked certificate are reported, not ended",
        );
    }
    if let LogSource::File(path) = &source {
        log::warn(&format!(
            "following {}: local users can write to a syslog file, so logins are checked \
             against the process table (best effort); journald is the source to prefer",
            path.display()
        ));
    }
    let (wake_tx, wake_rx) = mpsc::sync_channel(1);
    if source == LogSource::None {
        if let Ok(mut error) = follower_error.lock() {
            *error = "no sshd log found (no journald, no /var/log/auth.log or /var/log/secure): \
                      logins are not reported"
                .into();
        }
    } else {
        let follower = Follower {
            paths: paths.clone(),
            source,
            sys,
            spool,
            procs,
            wake: wake_tx.clone(),
            error: follower_error,
        };
        std::thread::Builder::new()
            .name("sshd-log".into())
            .spawn(move || follower.run())
            .map_err(|e| format!("cannot start the log follower: {e}"))?;
    }
    daemon.run(&wake_rx);
    drop(wake_tx);
    Ok(0)
}

fn time_text(at: Option<i64>, now: i64) -> String {
    match at {
        None => "never".into(),
        Some(at) => format!("{} ({} s ago)", timeutil::format_utc(at), (now - at).max(0)),
    }
}

fn status(
    paths: &Paths,
    out: &mut dyn Write,
    json: bool,
    max_poll_age_secs: i64,
) -> Result<i32, String> {
    let Some(state) = State::load(paths).map_err(|e| e.to_string())? else {
        let _ = writeln!(out, "Not enrolled.");
        return Ok(1);
    };
    if !state.is_enrolled() {
        let _ = writeln!(
            out,
            "Not enrolled (unenrolment of {} did not finish: run `jafari-team-agent unenroll` again).",
            state.server_url
        );
        return Ok(1);
    }
    let (queued, dropped) = Spool::counts(&paths.spool_file());
    let live_sessions = Spool::session_count(&paths.spool_file());
    let now = timeutil::now();
    // T10: a server that has not heard from the Team Server keeps a
    // revocation list nobody vouches for any more.
    let poll_age = state.last_poll_at.map(|at| now.saturating_sub(at));
    let stale = poll_age.is_none_or(|age| age > max_poll_age_secs);
    let enforcement = enforce::describe(&state);
    // Enforcement that is wanted and not in effect is a problem;
    // exceptions to enforcement that is in effect are shown, not failed on.
    let enforcement_ok = !state.enforce_wanted || state.enforcing;
    let healthy = state.sshd_ok
        && state.last_error.is_empty()
        && state.last_server_error.is_empty()
        && !stale
        && enforcement_ok;
    if json {
        let value = serde_json::json!({
            "enrolled": true,
            "serverUrl": state.server_url,
            "serverId": state.server_id,
            "configVersion": state.config_version,
            "krlVersion": state.krl_version,
            "sshdOk": state.sshd_ok,
            "sshdVersion": state.sshd_version,
            "agentVersion": AGENT_VERSION,
            "reloadPending": state.reload_pending,
            "lastContactAt": state.last_contact_at,
            "lastAppliedAt": state.last_applied_at,
            "lastPollAt": state.last_poll_at,
            "pollAgeSecs": poll_age,
            "maxPollAgeSecs": max_poll_age_secs,
            "stale": stale,
            "krlAppliedAt": state.krl_applied_at,
            "certificatesOnly": {
                "wanted": state.enforce_wanted,
                "inEffect": state.enforcing,
                "state": enforcement,
            },
            "liveSessions": live_sessions,
            "revokedSessionsPending": state.terminations.len(),
            "lastError": state.last_error,
            "lastServerError": state.last_server_error,
            "queuedEvents": queued,
            "droppedEvents": dropped,
            "healthy": healthy,
        });
        let _ = writeln!(out, "{value:#}");
    } else {
        let or_none = |s: &str| {
            if s.is_empty() {
                "none".to_owned()
            } else {
                s.to_owned()
            }
        };
        let yes_no = |b: bool| if b { "yes" } else { "no" };
        let lines = [
            ("Team Server", state.server_url.clone()),
            ("Server id", state.server_id.clone()),
            ("Configuration version", state.config_version.to_string()),
            ("Revocation list version", state.krl_version.to_string()),
            ("sshd configuration valid", yes_no(state.sshd_ok).into()),
            ("sshd reload pending", yes_no(state.reload_pending).into()),
            ("sshd version", or_none(&state.sshd_version)),
            ("Agent version", AGENT_VERSION.into()),
            ("Last contact", time_text(state.last_contact_at, now)),
            (
                "Last successful poll",
                format!(
                    "{}{}",
                    time_text(state.last_poll_at, now),
                    if stale {
                        format!(" — STALE (older than {max_poll_age_secs} s)")
                    } else {
                        String::new()
                    }
                ),
            ),
            (
                "Revocation list applied",
                time_text(state.krl_applied_at, now),
            ),
            ("Last change applied", time_text(state.last_applied_at, now)),
            ("Certificates only", enforcement),
            (
                "Live sessions",
                format!(
                    "{live_sessions} (revoked, being handled: {})",
                    state.terminations.len()
                ),
            ),
            ("Last error", or_none(&state.last_error)),
            ("Last Team Server error", or_none(&state.last_server_error)),
            (
                "Queued sshd events",
                format!("{queued} (dropped: {dropped})"),
            ),
        ];
        for (name, value) in lines {
            let _ = writeln!(out, "{:<26}{value}", format!("{name}:"));
        }
    }
    Ok(if healthy { 0 } else { 2 })
}

fn unenroll(
    paths: &Paths,
    sys: &dyn System,
    out: &mut dyn Write,
    force: bool,
) -> Result<i32, String> {
    let state = State::load(paths).map_err(|e| e.to_string())?;
    let managed = state.as_ref().is_some_and(|s| s.host_cert_managed);
    // First, so that a running service stops writing (it checks every round).
    if let Some(mut state) = state {
        state.unenrolling = true;
        state.save(paths).map_err(|e| e.to_string())?;
    }
    apply::remove_team_config(paths, sys, managed, force).map_err(|e| e.to_string())?;
    for file in [
        paths.state_file(),
        paths.spool_file(),
        paths.server_ca_file(),
    ] {
        fsutil::remove_opt(&file).map_err(|e| format!("cannot remove {}: {e}", file.display()))?;
    }
    let _ = std::fs::remove_dir(paths.state_dir());
    let _ = writeln!(
        out,
        "Unenrolled: the team settings are removed from sshd and sshd was reloaded.\n\
         Remove this server in the Team Server's admin as well."
    );
    Ok(0)
}

/// Runs one command line; returns the process exit code. Results go to
/// `out`, problems to stderr.
pub fn main_with(args: &[String], sys: Arc<dyn System>, out: &mut dyn Write) -> i32 {
    main_io(args, sys, out, &mut io::empty())
}

/// [`main_with`], with the standard input `enroll --token-stdin` reads.
pub fn main_io(
    args: &[String],
    sys: Arc<dyn System>,
    out: &mut dyn Write,
    input: &mut dyn Read,
) -> i32 {
    let (root, command) = match parse(args) {
        Ok(parsed) => parsed,
        Err(e) => {
            log::error(&e);
            eprintln!("\n{USAGE}");
            return 64;
        }
    };
    let paths = match Paths::new(root) {
        Ok(paths) => paths,
        Err(e) => {
            log::error(&e);
            return 64;
        }
    };
    let result = match command {
        Command::Help => writeln!(out, "{USAGE}")
            .map(|()| 0)
            .map_err(|e| e.to_string()),
        Command::Version => writeln!(out, "jafari-team-agent {AGENT_VERSION}")
            .map(|()| 0)
            .map_err(|e| e.to_string()),
        Command::Enroll {
            server,
            token,
            token_stdin,
            token_file,
            ca_file,
            insecure_http,
            force,
        } => enroll(
            &paths,
            sys.as_ref(),
            out,
            &server,
            TokenSource {
                token,
                stdin: token_stdin,
                file: token_file,
                input,
            },
            ca_file,
            insecure_http,
            force,
        ),
        Command::Run {
            log_source,
            once,
            max_events,
            options,
        } => run(&paths, sys, &log_source, once, max_events, options),
        Command::Status {
            json,
            max_poll_age_secs,
        } => status(&paths, out, json, max_poll_age_secs),
        Command::Unenroll { force } => unenroll(&paths, sys.as_ref(), out, force),
    };
    match result {
        Ok(code) => code,
        Err(e) => {
            log::error(&e);
            1
        }
    }
}

/// Entry point of the binary.
pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    main_io(
        &args,
        Arc::new(system::RealSystem),
        &mut io::stdout(),
        &mut io::stdin(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn parses_every_command() {
        let (root, command) = parse(&args(
            "--root /tmp/x enroll --server https://team.example --token=abc --ca-file /ca.pem --force",
        ))
        .unwrap();
        assert_eq!(root, PathBuf::from("/tmp/x"));
        assert_eq!(
            command,
            Command::Enroll {
                server: "https://team.example".into(),
                token: Some("abc".into()),
                token_stdin: false,
                token_file: None,
                ca_file: Some("/ca.pem".into()),
                insecure_http: false,
                force: true,
            }
        );
        assert_eq!(
            parse(&args("run")).unwrap(),
            (
                PathBuf::from("/"),
                Command::Run {
                    log_source: "auto".into(),
                    once: false,
                    max_events: spool::DEFAULT_MAX_EVENTS,
                    options: daemon::Options::default(),
                }
            )
        );
        assert_eq!(
            parse(&args(
                "run --once --log-source file:/var/log/secure --max-queued-events 50"
            ))
            .unwrap()
            .1,
            Command::Run {
                log_source: "file:/var/log/secure".into(),
                once: true,
                max_events: 50,
                options: daemon::Options::default(),
            }
        );
        assert_eq!(
            parse(&args("status --json")).unwrap().1,
            Command::Status {
                json: true,
                max_poll_age_secs: 300
            }
        );
        assert_eq!(
            parse(&args("unenroll")).unwrap().1,
            Command::Unenroll { force: false }
        );
        assert_eq!(parse(&args("--version")).unwrap().1, Command::Version);
        assert_eq!(parse(&[]).unwrap().1, Command::Help);
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        for bad in [
            "enroll",
            "enroll --server",
            "run --server https://x",
            "status --force",
            "run --max-queued-events 0",
            "run --max-queued-events many",
            "frobnicate",
            "run extra",
            "--root",
            "status --exec rm",
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad}");
        }
    }
}
