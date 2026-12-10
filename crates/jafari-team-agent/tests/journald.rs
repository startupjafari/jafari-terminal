//! Optional check of the journald follower against the real `journalctl`
//! of the machine the test runs on. Read-only: it writes nothing to the
//! journal and runs without root.
//!
//! ```text
//! JAFARI_TEAM_AGENT_JOURNALD=1 cargo test -p jafari-team-agent --test journald -- --nocapture
//! ```
//!
//! It runs `journalctl` with exactly the arguments the follower uses
//! (matches included), once for history and once following, and puts every
//! line it prints through the follower's decoder. On a machine where the
//! invoking user may not read the system journal (not root, not in the
//! `systemd-journal` or `adm` group) `journalctl` prints nothing for these
//! matches: the test then proves only that the arguments are accepted and
//! that following starts, and says so.
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use jafari_team_agent::follow::{Cursor, decode_journal, journalctl_args};
use jafari_team_agent::system::find_program;

fn enabled() -> Option<std::path::PathBuf> {
    if std::env::var("JAFARI_TEAM_AGENT_JOURNALD").as_deref() != Ok("1") {
        eprintln!(
            "skipped: set JAFARI_TEAM_AGENT_JOURNALD=1 to run against this machine's journalctl"
        );
        return None;
    }
    let program = find_program("journalctl");
    if program.is_none() || !std::path::Path::new("/run/systemd/journal").is_dir() {
        eprintln!("skipped: no journald on this machine");
    }
    program.filter(|_| std::path::Path::new("/run/systemd/journal").is_dir())
}

#[test]
fn the_followers_journalctl_arguments_work_on_a_real_journal() {
    let Some(journalctl) = enabled() else {
        return;
    };

    // History: the follower's arguments, without following, last 200 records.
    let mut args = journalctl_args(&Cursor::None);
    assert_eq!(args.remove(0), "-f");
    let tail = args.len() - 1;
    assert_eq!((args[tail - 1].as_str(), args[tail].as_str()), ("-n", "0"));
    args[tail] = "200".into();
    let out = Command::new(&journalctl).args(&args).output().unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "journalctl refused the follower's arguments: {stderr}"
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stdout.lines().filter(|l| !l.is_empty()).collect();
    let mut trusted = 0;
    let mut last_cursor = None;
    for line in &lines {
        let entry = decode_journal(line).unwrap_or_else(|| panic!("undecodable record: {line}"));
        assert!(entry.at > 1_500_000_000, "{line}");
        // journalctl was asked for root's records only.
        assert!(
            entry.from_sshd,
            "a record that is not sshd's by root: {line}"
        );
        trusted += usize::from(entry.from_sshd);
        last_cursor = Some(entry.cursor);
    }
    eprintln!(
        "journalctl history: {} records decoded, {trusted} from sshd as root{}",
        lines.len(),
        if lines.is_empty() {
            " (none readable: either no sshd logins here or this user may not read the system journal)"
        } else {
            ""
        }
    );

    // The decoder against real records of any kind (whatever this user
    // may read): the format journalctl really prints. None of them may
    // pass as sshd's unless it is root's and tagged sshd.
    let out = Command::new(&journalctl)
        .args(["-q", "--no-pager", "-o", "json", "-n", "50"])
        .output()
        .unwrap();
    let any = String::from_utf8_lossy(&out.stdout).into_owned();
    let mut decoded = 0;
    for line in any.lines().filter(|l| !l.is_empty()) {
        let entry = decode_journal(line).unwrap_or_else(|| panic!("undecodable record: {line}"));
        assert!(!entry.cursor.is_empty() && entry.at > 1_500_000_000);
        let value: serde_json::Value = serde_json::from_str(line).unwrap();
        let root_sshd = value["_UID"] == "0"
            && matches!(
                value["SYSLOG_IDENTIFIER"].as_str(),
                Some("sshd" | "sshd-session" | "sshd-auth")
            );
        assert!(
            !entry.from_sshd || root_sshd,
            "trusted without cause: {line}"
        );
        decoded += 1;
        last_cursor.get_or_insert(entry.cursor);
    }
    eprintln!("journalctl, unfiltered: {decoded} real records decoded");

    // Resuming: journalctl accepts the cursor the follower would have saved.
    if let Some(cursor) = last_cursor {
        let mut args = journalctl_args(&Cursor::Journal { cursor });
        assert_eq!(args.remove(0), "-f");
        let out = Command::new(&journalctl).args(&args).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        eprintln!("journalctl accepted --after-cursor with a real cursor");
    }

    // Following: the process starts, stays up and prints only records.
    let mut child = Command::new(&journalctl)
        .args(journalctl_args(&Cursor::None))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let started = Instant::now();
    let mut followed = 0;
    while started.elapsed() < Duration::from_secs(3) {
        if let Ok(line) = rx.recv_timeout(Duration::from_millis(200)) {
            assert!(
                decode_journal(&line).is_some(),
                "undecodable record: {line}"
            );
            followed += 1;
        }
    }
    let still_running = child.try_wait().unwrap().is_none();
    let _ = child.kill();
    let _ = child.wait();
    assert!(still_running, "journalctl -f exited at once");
    eprintln!("journalctl -f stayed up for 3 s and printed {followed} records");
}
