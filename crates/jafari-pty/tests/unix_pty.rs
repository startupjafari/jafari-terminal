//! Real shells on real PTYs (Unix). Every lifecycle test checks that nothing
//! is left behind: shell, background jobs and threads.

#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use jafari_pty::{
    CloseMethod, ExitInfo, Pty, PtyReader, PtyWriter, READ_CHUNK, ShellSpec, SpawnOptions,
    discover_shells,
};

fn bash() -> ShellSpec {
    ShellSpec {
        id: "bash".into(),
        name: "Bash".into(),
        program: PathBuf::from("/bin/bash"),
        // `+H`: macOS bash 3.2 expands history even in `$!:pid` (`!:p`).
        args: vec!["--noprofile".into(), "--norc".into(), "+H".into()],
    }
}

fn spawn(shell: ShellSpec) -> (Pty, Term) {
    let (pty, reader, writer) = Pty::spawn(SpawnOptions {
        shell,
        cols: 80,
        rows: 24,
        cwd: None,
        env: vec![
            ("PS1".into(), "$ ".into()),
            ("LANG".into(), "C.UTF-8".into()),
        ],
    })
    .expect("spawn");
    (
        pty,
        Term {
            reader,
            writer,
            out: Vec::new(),
            total: 0,
            tail: Vec::new(),
        },
    )
}

struct Term {
    reader: PtyReader,
    writer: PtyWriter,
    out: Vec<u8>,
    total: usize,
    /// The last bytes read, for a query split across two reads.
    tail: Vec<u8>,
}

/// The cursor position query and the answer the tests give.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_AT_HOME: &str = "\x1b[1;1R";

impl Term {
    /// Answers the cursor position queries in `data`, as a terminal does.
    /// PSReadLine (pwsh) asks at its prompt and after every key typed, and
    /// reads nothing more until it is answered: unanswered, `exit` typed into
    /// pwsh is never run (the shell test used to fail or wait for minutes).
    async fn answer_queries(&mut self, data: &[u8]) {
        let mut seen = std::mem::take(&mut self.tail);
        seen.extend_from_slice(data);
        let queries = seen
            .windows(CURSOR_QUERY.len())
            .filter(|w| *w == CURSOR_QUERY)
            .count();
        // Keep only an unfinished query (`ESC[`, `ESC[6`) for the next read.
        let keep = (1..CURSOR_QUERY.len())
            .rev()
            .find(|&k| seen.ends_with(&CURSOR_QUERY[..k]))
            .unwrap_or(0);
        self.tail = seen[seen.len() - keep..].to_vec();
        for _ in 0..queries {
            self.send(CURSOR_AT_HOME).await;
        }
    }

    async fn send(&self, s: &str) {
        self.writer.write_all(s.as_bytes()).await.expect("write");
    }

    /// Reads until `needle` shows up; keeps only a bounded tail in memory.
    async fn expect(&mut self, needle: &str, limit: Duration) -> String {
        let deadline = tokio::time::Instant::now() + limit;
        let mut buf = vec![0u8; READ_CHUNK];
        loop {
            if let Some(pos) = find(&self.out, needle.as_bytes()) {
                let text = String::from_utf8_lossy(&self.out[..pos + needle.len()]).into_owned();
                self.out.drain(..pos + needle.len());
                return text;
            }
            let n = tokio::time::timeout_at(deadline, self.reader.read(&mut buf))
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "timeout waiting for {needle:?}; tail: {:?}",
                        String::from_utf8_lossy(&self.out[self.out.len().saturating_sub(300)..])
                    )
                })
                .expect("read");
            assert!(n > 0, "pty closed while waiting for {needle:?}");
            self.total += n;
            self.out.extend_from_slice(&buf[..n]);
            self.answer_queries(&buf[..n]).await;
            if self.out.len() > 1 << 20 {
                let cut = self.out.len() - (64 << 10);
                self.out.drain(..cut);
            }
        }
    }
}

/// Waits for the shell to exit while reading its output, as the app does:
/// on macOS (BSD tty) an exiting shell blocks closing its terminal until
/// the unread output is drained, so a test that only waits never sees it.
async fn wait_exit_reading(pty: &mut Pty, t: &mut Term, limit: Duration) -> Option<ExitInfo> {
    let deadline = tokio::time::Instant::now() + limit;
    let mut buf = vec![0u8; READ_CHUNK];
    let mut open = true;
    let wait = pty.wait_exit();
    tokio::pin!(wait);
    loop {
        tokio::select! {
            exit = &mut wait => return Some(exit),
            read = t.reader.read(&mut buf), if open => match read {
                Ok(n) if n > 0 => {
                    t.out.extend_from_slice(&buf[..n]);
                    t.answer_queries(&buf[..n]).await;
                }
                _ => open = false,
            },
            () = tokio::time::sleep_until(deadline) => return None,
        }
    }
}

/// Types `exit` and waits for the shell to end, typing it again every
/// 10 s: a shell that went quiet may still be loading (PowerShell on a cold
/// CI runner) and drop what was typed meanwhile. A second `exit` after the
/// first one worked is never read.
async fn type_exit(pty: &mut Pty, t: &mut Term, limit: Duration) -> Option<ExitInfo> {
    let deadline = Instant::now() + limit;
    loop {
        t.send("exit\r").await;
        let left = deadline.saturating_duration_since(Instant::now());
        let exit = wait_exit_reading(pty, t, left.min(Duration::from_secs(10))).await;
        if exit.is_some() || Instant::now() >= deadline {
            return exit;
        }
    }
}

/// Plays the terminal until the shell is quiet (ready for input), answering
/// its queries: 1.5 s without output after it printed something. PowerShell
/// on a cold CI runner needs many seconds to start and may drop input typed
/// before it is ready.
async fn wait_until_quiet(t: &mut Term) {
    let mut buf = vec![0u8; READ_CHUNK];
    let mut printed = false;
    let start = Instant::now();
    loop {
        match tokio::time::timeout(Duration::from_millis(1500), t.reader.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => {
                printed = true;
                t.answer_queries(&buf[..n]).await;
            }
            Ok(_) => break,
            Err(_) if printed || start.elapsed() > Duration::from_secs(60) => break,
            Err(_) => {}
        }
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Process exists and is not a zombie (portable: kill(pid, 0); /proc for zombies on Linux).
fn alive(pid: u32) -> bool {
    let Some(p) = rustix::process::Pid::from_raw(pid as i32) else {
        return false;
    };
    if rustix::process::test_kill_process(p).is_err() {
        return false;
    }
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !stat
            .rsplit(')')
            .next()
            .unwrap_or("")
            .trim_start()
            .starts_with('Z'),
        Err(_) => true, // no /proc (macOS): the process exists
    }
}

/// Threads of this process; `None` where /proc is unavailable (macOS).
/// Waiter threads (`pty-wait-<pid>`) of the given shells still alive. Only
/// this test's shells count: tests of the binary run in parallel, and
/// tokio's idle blocking workers linger for seconds — both made a plain
/// thread count report false leaks on CI runners.
fn waiters_alive(pids: &[u32]) -> usize {
    let names: std::collections::HashSet<String> =
        pids.iter().map(|p| format!("pty-wait-{p}")).collect();
    std::fs::read_dir("/proc/self/task")
        .map(|d| {
            d.filter_map(Result::ok)
                .filter(|t| {
                    std::fs::read_to_string(t.path().join("comm"))
                        .is_ok_and(|c| names.contains(c.trim()))
                })
                .count()
        })
        .unwrap_or(0)
}

async fn wait_dead(pid: u32, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while alive(pid) {
        if Instant::now() > deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    true
}

/// Upper-casing keeps the marker out of the echoed command line.
async fn background_job(t: &mut Term, cmd: &str) -> u32 {
    t.send(&format!("{cmd} & echo m6:$!:pid | tr a-z A-Z\n"))
        .await;
    let text = t.expect(":PID", Duration::from_secs(5)).await;
    text.rsplit("M6:")
        .next()
        .and_then(|s| s.split(':').next())
        .and_then(|s| s.trim().parse().ok())
        .expect("background pid")
}

#[tokio::test]
async fn interactive_io_utf8_resize_and_ctrl_c() {
    let (pty, mut t) = spawn(bash());
    t.send("echo M1:$((6*7))\n").await;
    t.expect("M1:42", Duration::from_secs(5)).await;

    // UTF-8: Cyrillic, accents, emoji (4-byte), CJK (double width).
    t.send("printf 'M2:%s\\n' 'мир héllo 🚀 漢字'\n").await;
    t.expect("M2:мир héllo 🚀 漢字", Duration::from_secs(5))
        .await;
    // Back at the prompt before the resize: typing ahead while the shell still
    // prints made macOS runners read the old size (CI, 2026-12-09).
    t.expect("$ ", Duration::from_secs(5)).await;

    pty.resize(132, 43).unwrap();
    // The new size must take effect; a loaded runner may show it a moment late.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        // `M$((1+2))` prints «M3» but echoes as typed: the marker matches the output only.
        t.send("echo M$((1+2)):$(stty size)\n").await;
        t.expect("M3:", Duration::from_secs(5)).await;
        let size = t.expect("\r\n", Duration::from_secs(5)).await;
        if size.trim() == "43 132" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "size never became 43x132: {size:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Ctrl+C interrupts the foreground job; the shell survives.
    t.send("sleep 30\n").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    t.send("\x03").await;
    t.send("echo M4:$((1+1))\n").await;
    t.expect("M4:2", Duration::from_secs(5)).await;

    assert!(pty.resize(0, 10).is_err(), "invalid size rejected");

    t.send("exit 3\n").await;
    let mut pty = pty;
    let exit = wait_exit_reading(&mut pty, &mut t, Duration::from_secs(5))
        .await
        .expect("the shell exits on `exit 3`");
    assert_eq!(exit.code, 3);
    let report = pty.close().await;
    assert_eq!(report.method, CloseMethod::AlreadyExited);
}

#[tokio::test]
async fn large_output_streams_without_loss() {
    let (pty, mut t) = spawn(bash());
    let started = Instant::now();
    // ~2.2 MiB of output.
    t.send("seq 1 300000; echo m7:end | tr a-z A-Z\n").await;
    let before = t.total;
    // About loss, not speed: a loaded macOS runner took over 30 s (CI, 2026-12-09).
    t.expect("M7:END", Duration::from_secs(120)).await;
    let bytes = t.total - before;
    // 300000 lines of seq output + CRLF translation: at least the raw size.
    assert!(bytes >= 2_088_895, "received only {bytes} bytes");
    let secs = started.elapsed().as_secs_f64();
    eprintln!(
        "large output: {:.1} MiB in {secs:.2}s",
        bytes as f64 / (1 << 20) as f64
    );
    pty.close().await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn unread_output_applies_backpressure_instead_of_buffering() {
    let (pty, t) = spawn(bash());
    let pid = pty.pid().unwrap();
    // Nobody reads: the shell must block on a full PTY, not run ahead.
    t.send("yes jafari-terminal-backpressure | head -c 50000000; echo M8:done\n")
        .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let children =
        std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children")).unwrap_or_default();
    assert!(
        !children.trim().is_empty(),
        "pipeline should still be running (blocked on the pty)"
    );
    let report = pty.close().await;
    assert!(report.confirmed, "{report:?}");
    drop(t);
}

/// The stress test required by ADR-0004: shell with a background job, closed
/// 100 times; nothing may survive and no thread may leak.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_with_background_job_100_times_leaves_nothing() {
    let mut shells: Vec<u32> = Vec::new();
    let mut hangups = 0;
    let mut slowest = Duration::ZERO;
    for i in 0..100 {
        let (pty, mut t) = spawn(bash());
        let shell = pty.pid().unwrap();
        shells.push(shell);
        let job = background_job(&mut t, "sleep 1000").await;
        let started = Instant::now();
        let report = pty.close().await;
        drop(t);
        slowest = slowest.max(started.elapsed());
        assert!(report.confirmed, "#{i}: {report:?}");
        if report.method == CloseMethod::Hangup {
            hangups += 1;
        }
        assert!(
            wait_dead(shell, Duration::from_secs(2)).await,
            "#{i}: shell {shell} alive"
        );
        if !wait_dead(job, Duration::from_secs(2)).await {
            let status = std::fs::read_to_string(format!("/proc/{job}/status")).unwrap_or_default();
            let stat = std::fs::read_to_string(format!("/proc/{job}/stat")).unwrap_or_default();
            let pick = |k: &str| {
                status
                    .lines()
                    .find(|l| l.starts_with(k))
                    .unwrap_or("")
                    .to_owned()
            };
            let _ = std::process::Command::new("kill")
                .args(["-9", &job.to_string()])
                .status();
            panic!(
                "#{i}: job {job} alive after {report:?}; {} {} {} {}; stat={stat}",
                pick("State"),
                pick("SigIgn"),
                pick("SigBlk"),
                pick("SigPnd")
            );
        }
    }
    // Waiter threads finish right after their shell exits.
    let deadline = Instant::now() + Duration::from_secs(15);
    while waiters_alive(&shells) > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let left = waiters_alive(&shells);
    assert_eq!(
        left, 0,
        "{left} waiter thread(s) of closed shells still alive"
    );
    eprintln!("100 closes: {hangups} by hangup, slowest {slowest:?}");
}

#[tokio::test]
async fn shell_ignoring_eof_still_exits_on_tty_hangup() {
    // bash with SIGHUP ignored still leaves: its read() gets EOF/EIO.
    let (pty, mut t) = spawn(bash());
    let pid = pty.pid().unwrap();
    t.send("trap '' HUP; echo m9:ready | tr a-z A-Z\n").await;
    t.expect("M9:READY", Duration::from_secs(5)).await;
    let report = pty.close().await;
    assert_eq!(report.method, CloseMethod::Hangup, "{report:?}");
    assert!(wait_dead(pid, Duration::from_secs(2)).await);
}

#[tokio::test]
async fn process_ignoring_hangup_is_killed() {
    // A "shell" that ignores SIGHUP and never reads the tty: only kill works.
    let (pty, mut t) = spawn(ShellSpec {
        id: "stubborn".into(),
        name: "stubborn".into(),
        program: "/bin/bash".into(),
        args: vec![
            "-c".into(),
            "trap '' HUP; echo READY; exec sleep 1000".into(),
        ],
    });
    let pid = pty.pid().unwrap();
    t.expect("READY", Duration::from_secs(5)).await;
    let report = pty.close().await;
    assert_eq!(report.method, CloseMethod::Killed, "{report:?}");
    assert!(report.confirmed);
    assert!(report.elapsed_ms < 5_000.0, "{report:?}");
    assert!(wait_dead(pid, Duration::from_secs(2)).await);
}

/// A process detached with setsid/nohup keeps the slave open. With a blocking
/// reader the close would hang forever; ours must finish and leave the
/// detached process alone (it is the user's), which we then clean up.
#[tokio::test]
async fn detached_process_does_not_block_close() {
    let (pty, mut t) = spawn(bash());
    let detached = background_job(&mut t, "setsid nohup sleep 1000 >/dev/null 2>&1").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let report = tokio::time::timeout(Duration::from_secs(6), pty.close())
        .await
        .expect("close must not hang on a detached process");
    assert!(report.confirmed, "{report:?}");
    // The read side ends once all our fds are gone, even though `sleep` holds
    // the slave: the reader is not a blocked thread.
    drop(t);
    // setsid'ed process may or may not still run (nohup ignores HUP); clean up.
    let _ = std::process::Command::new("kill")
        .args(["-9", &detached.to_string()])
        .status();
}

#[tokio::test]
async fn dropping_without_close_still_kills_the_shell() {
    let (pty, t) = spawn(bash());
    let pid = pty.pid().unwrap();
    drop(pty);
    drop(t);
    assert!(
        wait_dead(pid, Duration::from_secs(3)).await,
        "shell {pid} leaked"
    );
}

#[tokio::test]
async fn reader_reports_end_of_output_after_exit() {
    let (mut pty, mut t) = spawn(bash());
    t.send("exit 0\n").await;
    wait_exit_reading(&mut pty, &mut t, Duration::from_secs(5))
        .await
        .expect("the shell exits on `exit 0`");
    let mut buf = vec![0u8; READ_CHUNK];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let n = tokio::time::timeout_at(deadline, t.reader.read(&mut buf))
            .await
            .expect("EOF expected after the shell exited")
            .unwrap();
        if n == 0 {
            break;
        }
    }
    pty.close().await;
}

#[tokio::test]
async fn posix_sh_and_discovered_shells_start() {
    // `sh` (dash on Debian/Ubuntu) as a second, different shell.
    if Path::new("/bin/sh").exists() {
        let (pty, mut t) = spawn(ShellSpec {
            id: "sh".into(),
            name: "sh".into(),
            program: "/bin/sh".into(),
            args: vec![],
        });
        t.send("echo SH:$((40+2))\n").await;
        t.expect("SH:42", Duration::from_secs(5)).await;
        pty.close().await;
    }
    // Every discovered shell must at least start and accept `exit`. Wait for
    // its first output (prompt) — PowerShell on a cold CI runner needs many
    // seconds to start and may drop input typed before it is ready.
    for shell in discover_shells() {
        let id = shell.id.clone();
        let (mut pty, mut t) = spawn(shell);
        wait_until_quiet(&mut t).await;
        let exit = type_exit(&mut pty, &mut t, Duration::from_secs(45)).await;
        assert!(exit.is_some(), "{id} did not exit");
        pty.close().await;
    }
}

/// PowerShell with PSReadLine, as the app starts it: a command runs and
/// `exit` ends it. Installed on the GitHub runners; skipped elsewhere.
#[tokio::test]
async fn pwsh_when_available() {
    let pwsh = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join("pwsh"))
            .find(|p| p.is_file())
    });
    let Some(pwsh) = pwsh else {
        eprintln!("SKIP: pwsh is not installed on this machine");
        return;
    };
    let (mut pty, mut t) = spawn(ShellSpec {
        id: "pwsh".into(),
        name: "PowerShell".into(),
        program: pwsh,
        args: vec!["-NoLogo".into(), "-NoProfile".into()],
    });
    wait_until_quiet(&mut t).await;
    // Every key typed makes PSReadLine ask for the cursor again.
    t.send("echo \"PWSH:$(40+2)\"\r").await;
    t.expect("PWSH:42", Duration::from_secs(30)).await;
    wait_until_quiet(&mut t).await;
    let exit = type_exit(&mut pty, &mut t, Duration::from_secs(45)).await;
    assert!(exit.is_some(), "pwsh did not exit");
    pty.close().await;
}

#[tokio::test]
async fn zsh_when_available() {
    let zsh = ["/bin/zsh", "/usr/bin/zsh"]
        .into_iter()
        .find(|p| Path::new(p).exists());
    let Some(zsh) = zsh else {
        eprintln!("SKIP: zsh is not installed on this machine");
        return;
    };
    let (pty, mut t) = spawn(ShellSpec {
        id: "zsh".into(),
        name: "Zsh".into(),
        program: zsh.into(),
        args: vec!["-f".into()],
    });
    t.send("echo ZSH:$((40+2))\n").await;
    t.expect("ZSH:42", Duration::from_secs(5)).await;
    let report = pty.close().await;
    assert!(report.confirmed);
}
