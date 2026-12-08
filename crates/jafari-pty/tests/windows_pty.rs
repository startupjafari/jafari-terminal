//! ConPTY with CMD and PowerShell (runs on the Windows CI runner).

#![cfg(windows)]

use std::time::{Duration, Instant};

use jafari_pty::{Pty, PtyReader, PtyWriter, READ_CHUNK, ShellSpec, SpawnOptions, discover_shells};

fn shell(id: &str) -> ShellSpec {
    discover_shells()
        .into_iter()
        .find(|s| s.id == id)
        .unwrap_or_else(|| panic!("{id} not discovered"))
}

fn spawn(spec: ShellSpec) -> (Pty, PtyReader, PtyWriter) {
    Pty::spawn(SpawnOptions {
        shell: spec,
        cols: 120,
        rows: 30,
        cwd: None,
        env: vec![],
    })
    .expect("spawn")
}

/// ConPTY (and PSReadLine) ask the terminal where the cursor is
/// (`ESC[6n`) and wait for the answer before going on. xterm.js answers in
/// the app; here the test plays the terminal.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";

async fn expect(
    reader: &mut PtyReader,
    writer: &PtyWriter,
    out: &mut Vec<u8>,
    needle: &str,
    limit: Duration,
) {
    let deadline = tokio::time::Instant::now() + limit;
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        while let Some(pos) = out
            .windows(CURSOR_QUERY.len())
            .position(|w| w == CURSOR_QUERY)
        {
            out.drain(pos..pos + CURSOR_QUERY.len());
            writer
                .write_all(b"\x1b[1;1R")
                .await
                .expect("answer cursor query");
        }
        // ConPTY re-renders the screen: search the decoded text, ignoring escapes.
        if String::from_utf8_lossy(out).contains(needle) {
            out.clear();
            return;
        }
        let n = tokio::time::timeout_at(deadline, reader.read(&mut buf))
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "timeout waiting for {needle:?}: {:?}",
                    String::from_utf8_lossy(&out[out.len().saturating_sub(400)..])
                )
            })
            .unwrap();
        assert!(n > 0, "closed while waiting for {needle:?}");
        out.extend_from_slice(&buf[..n]);
    }
}

fn process_exists(pid: u32) -> bool {
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .expect("tasklist");
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

async fn wait_gone(pid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while process_exists(pid) {
        if Instant::now() > deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

#[tokio::test]
async fn cmd_echo_and_exit_code() {
    let (mut pty, mut r, w) = spawn(shell("cmd"));
    let mut out = Vec::new();
    w.write_all(b"echo JAFARI_TERMINAL-%COMPUTERNAME:~0,0%42\r\n")
        .await
        .unwrap();
    expect(
        &mut r,
        &w,
        &mut out,
        "JAFARI_TERMINAL-42",
        Duration::from_secs(20),
    )
    .await;
    w.write_all(b"exit 7\r\n").await.unwrap();
    let exit = tokio::time::timeout(Duration::from_secs(20), pty.wait_exit())
        .await
        .unwrap();
    assert_eq!(exit.code, 7);
    pty.close().await;
}

#[tokio::test]
async fn powershell_unicode_and_resize() {
    let (pty, mut r, w) = spawn(shell("powershell"));
    let mut out = Vec::new();
    w.write_all("Write-Output (\"PS-\" + (6*7))\r\n".as_bytes())
        .await
        .unwrap();
    expect(&mut r, &w, &mut out, "PS-42", Duration::from_secs(60)).await;
    pty.resize(100, 40).unwrap();
    w.write_all(b"Write-Output (\"SIZE-\" + $Host.UI.RawUI.WindowSize.Width)\r\n")
        .await
        .unwrap();
    expect(&mut r, &w, &mut out, "SIZE-100", Duration::from_secs(30)).await;
    let report = pty.close().await;
    assert!(report.confirmed, "{report:?}");
}

#[tokio::test]
async fn closing_cmd_with_a_child_20_times_leaves_nothing() {
    for i in 0..20 {
        let (pty, mut r, w) = spawn(shell("cmd"));
        let shell_pid = pty.pid().unwrap();
        let mut out = Vec::new();
        w.write_all(b"echo READY\r\n").await.unwrap();
        expect(&mut r, &w, &mut out, "READY", Duration::from_secs(20)).await;
        // A long-running foreground child.
        w.write_all(b"ping -t 127.0.0.1\r\n").await.unwrap();
        expect(&mut r, &w, &mut out, "127.0.0.1", Duration::from_secs(20)).await;
        drop(r);
        let report = pty.close().await;
        assert!(report.confirmed, "#{i}: {report:?}");
        assert!(
            wait_gone(shell_pid).await,
            "#{i}: cmd {shell_pid} still running"
        );
    }
    // No orphaned ping.exe from our runs (the CI runner starts none itself).
    // Closing the pseudo console ends its processes asynchronously, so the last
    // run's ping gets the same grace as the shell (`wait_gone`); a real leak
    // outlives it.
    let deadline = Instant::now() + Duration::from_secs(5);
    while ping_running() {
        assert!(Instant::now() <= deadline, "ping.exe left behind");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn ping_running() -> bool {
    let out = std::process::Command::new("tasklist")
        .args(["/FI", "IMAGENAME eq PING.EXE", "/NH"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .to_ascii_uppercase()
        .contains("PING.EXE")
}
