//! The few programs the agent starts, behind a trait so tests replace them.
//!
//! Programs are looked up in fixed system directories, never through `PATH`,
//! and never through a shell.

use std::io::{self, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CmdOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

impl CmdOutput {
    pub fn ok(stdout: &str) -> Self {
        Self {
            success: true,
            stdout: stdout.into(),
            stderr: String::new(),
        }
    }

    pub fn failed(stderr: &str) -> Self {
        Self {
            success: false,
            stdout: String::new(),
            stderr: stderr.into(),
        }
    }

    /// What the program said, for an error message: stderr, else stdout.
    pub fn message(&self) -> String {
        let text = if self.stderr.trim().is_empty() {
            self.stdout.trim()
        } else {
            self.stderr.trim()
        };
        let mut out: String = text.chars().take(600).collect();
        if out.is_empty() {
            out.push_str("no output");
        }
        out
    }
}

pub trait System: Send + Sync {
    /// Runs `program` (a bare name such as `sshd`) and waits for it.
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CmdOutput>;
}

const SEARCH: [&str; 6] = [
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
    "/usr/local/sbin",
    "/usr/local/bin",
];
const TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_MAX: u64 = 1024 * 1024;

/// Full path of a system program, or `None` when it is not installed.
pub fn find_program(program: &str) -> Option<PathBuf> {
    if program.contains('/') {
        return None;
    }
    SEARCH
        .iter()
        .map(|dir| PathBuf::from(dir).join(program))
        .find(|p| p.is_file())
}

/// Starts real programs.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealSystem;

impl System for RealSystem {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CmdOutput> {
        let path = find_program(program).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("{program} is not installed"),
            )
        })?;
        let mut child = Command::new(path)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        // Both pipes are drained on their own threads: a program that fills
        // one while we wait on the other would never exit.
        let drain = |pipe: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut text = Vec::new();
                if let Some(pipe) = pipe {
                    let _ = pipe.take(OUTPUT_MAX).read_to_end(&mut text);
                }
                String::from_utf8_lossy(&text).into_owned()
            })
        };
        let out = drain(
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let err = drain(
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let started = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if started.elapsed() > TIMEOUT {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("{program} did not finish in {} s", TIMEOUT.as_secs()),
                ));
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        Ok(CmdOutput {
            success: status.success(),
            stdout: out.join().unwrap_or_default(),
            stderr: err.join().unwrap_or_default(),
        })
    }
}

type Handler = dyn Fn(&str, &[&str]) -> io::Result<CmdOutput> + Send + Sync;

/// Test double: answers from a closure and records every call as
/// `program arg arg …`. Used by this crate's tests instead of real `sshd`
/// and `systemctl`; it starts nothing.
pub struct ScriptedSystem {
    handler: Box<Handler>,
    calls: Mutex<Vec<String>>,
}

impl std::fmt::Debug for ScriptedSystem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScriptedSystem").finish_non_exhaustive()
    }
}

impl ScriptedSystem {
    pub fn new(
        handler: impl Fn(&str, &[&str]) -> io::Result<CmdOutput> + Send + Sync + 'static,
    ) -> Self {
        Self {
            handler: Box::new(handler),
            calls: Mutex::new(Vec::new()),
        }
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().map(|c| c.clone()).unwrap_or_default()
    }

    /// Calls whose command line starts with `prefix`.
    pub fn count(&self, prefix: &str) -> usize {
        self.calls()
            .iter()
            .filter(|c| c.starts_with(prefix))
            .count()
    }
}

impl System for ScriptedSystem {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CmdOutput> {
        let mut line = program.to_owned();
        for a in args {
            line.push(' ');
            line.push_str(a);
        }
        if let Ok(mut calls) = self.calls.lock() {
            calls.push(line);
        }
        (self.handler)(program, args)
    }
}

/// First `OpenSSH_…` token of `sshd -V`. Before OpenSSH 9.2 `-V` is an
/// unknown option and the version is in the usage text; both land here.
pub fn parse_sshd_version(output: &CmdOutput) -> Option<String> {
    let text = format!("{}\n{}", output.stderr, output.stdout);
    let start = text.find("OpenSSH_")?;
    let version: String = text[start..]
        .chars()
        .take_while(|c| !matches!(c, ',' | '\n' | '\r'))
        .take(80)
        .collect();
    Some(version.trim().to_owned())
}

/// `sshd -V`, or an empty string when sshd cannot be asked.
pub fn sshd_version(sys: &dyn System) -> String {
    sys.run("sshd", &["-V"])
        .ok()
        .and_then(|o| parse_sshd_version(&o))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sshd_version_from_new_and_old_sshd() {
        let new = CmdOutput {
            success: true,
            stdout: String::new(),
            stderr: "OpenSSH_9.7p1, OpenSSL 3.3.1 4 Jun 2024\n".into(),
        };
        assert_eq!(parse_sshd_version(&new).as_deref(), Some("OpenSSH_9.7p1"));
        let old = CmdOutput {
            success: false,
            stdout: String::new(),
            stderr: "unknown option -- V\nOpenSSH_8.9p1 Ubuntu-3ubuntu0.10, OpenSSL 3.0.2 15 Mar 2022\nusage: sshd [-46DdeiqTt]\n".into(),
        };
        assert_eq!(
            parse_sshd_version(&old).as_deref(),
            Some("OpenSSH_8.9p1 Ubuntu-3ubuntu0.10")
        );
        assert_eq!(parse_sshd_version(&CmdOutput::failed("nope")), None);
    }

    #[test]
    fn real_system_runs_a_program_and_reports_failure() {
        let out = RealSystem.run("true", &[]).unwrap();
        assert!(out.success);
        let out = RealSystem.run("false", &[]).unwrap();
        assert!(!out.success);
        assert!(RealSystem.run("no-such-program-jta", &[]).is_err());
        assert!(RealSystem.run("../bin/true", &[]).is_err());
    }
}
