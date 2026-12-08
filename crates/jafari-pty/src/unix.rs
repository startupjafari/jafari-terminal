//! Unix backend: async I/O on a non-blocking duplicate of the PTY master.

use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::sync::{Arc, RwLock};

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use rustix::io::Errno;
use rustix::process::{Pid, Signal};
use tokio::io::unix::AsyncFd;
use tokio::sync::watch;

use crate::{ExitInfo, PtyError, PtyResult, SpawnOptions, home_dir, terminal_env};

/// Our duplicate of the master, shared by the control, read and write
/// halves. `release` empties the slot: as soon as no read or write is in
/// flight the fd closes, and together with the master that is a real tty
/// hangup — exactly what closing a terminal window does.
#[derive(Clone)]
struct FdSlot(Arc<RwLock<Option<Arc<AsyncFd<OwnedFd>>>>>);

impl FdSlot {
    fn get(&self) -> Option<Arc<AsyncFd<OwnedFd>>> {
        self.0.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn clear(&self) {
        self.0.write().unwrap_or_else(|p| p.into_inner()).take();
    }
}

pub(crate) struct PtyImpl {
    master: Option<Box<dyn MasterPty + Send>>,
    fd: FdSlot,
    pid: Option<Pid>,
    exit: watch::Receiver<Option<ExitInfo>>,
}

pub(crate) struct ReaderImpl {
    fd: FdSlot,
}

#[derive(Clone)]
pub(crate) struct WriterImpl {
    fd: FdSlot,
}

type Spawned = (PtyImpl, ReaderImpl, WriterImpl, Option<u32>);

pub(crate) fn spawn(
    opts: &SpawnOptions,
    exit_tx: watch::Sender<Option<ExitInfo>>,
) -> PtyResult<Spawned> {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: opts.rows,
            cols: opts.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| PtyError::Open(e.to_string()))?;

    let mut cmd = CommandBuilder::new(&opts.shell.program);
    cmd.args(&opts.shell.args);
    for (k, v) in terminal_env().into_iter().chain(opts.env.iter().cloned()) {
        cmd.env(k, v);
    }
    if let Some(dir) = opts.cwd.clone().or_else(home_dir) {
        cmd.cwd(dir);
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| PtyError::Spawn {
        program: opts.shell.program.display().to_string(),
        reason: e.to_string(),
    })?;
    // Our copy of the slave must go, or the master never sees the hangup.
    drop(pair.slave);
    let pid = child.process_id();

    let raw = pair
        .master
        .as_raw_fd()
        .ok_or_else(|| PtyError::Open("pty master has no file descriptor".into()))?;
    // SAFETY: `raw` belongs to `pair.master`, which is alive for the whole
    // duration of the borrow; we only use it to create our own duplicate.
    #[allow(unsafe_code)]
    let borrowed = unsafe { BorrowedFd::borrow_raw(raw) };
    let dup = rustix::io::fcntl_dupfd_cloexec(borrowed, 0).map_err(io::Error::from)?;
    // O_NONBLOCK lives on the open file description, shared with the master
    // fd; that is fine because portable-pty's own reader/writer are never used.
    let flags = rustix::fs::fcntl_getfl(&dup).map_err(io::Error::from)?;
    rustix::fs::fcntl_setfl(&dup, flags | rustix::fs::OFlags::NONBLOCK).map_err(io::Error::from)?;
    // SAFETY: `dup` is an `OwnedFd` moved into the `AsyncFd`: it stays open
    // and refers to the same file description until the `AsyncFd` drops it.
    #[allow(unsafe_code)]
    let afd = unsafe { AsyncFd::register(dup) }.map_err(io::Error::from)?;
    let fd = FdSlot(Arc::new(RwLock::new(Some(Arc::new(afd)))));

    let exit_rx = exit_tx.subscribe();
    // Blocking waitpid on its own small thread; it ends when the shell exits.
    std::thread::Builder::new()
        .name(format!("pty-wait-{}", pid.unwrap_or(0)))
        .stack_size(64 * 1024)
        .spawn(move || {
            let info = match child.wait() {
                Ok(status) => ExitInfo {
                    code: status.exit_code(),
                    signal: status.signal().map(str::to_owned),
                },
                Err(e) => {
                    tracing::warn!(error = %e, "waiting for the shell failed");
                    ExitInfo {
                        code: 1,
                        signal: None,
                    }
                }
            };
            let _ = exit_tx.send(Some(info));
        })
        .map_err(PtyError::Io)?;

    Ok((
        PtyImpl {
            master: Some(pair.master),
            fd: fd.clone(),
            pid: pid.and_then(|p| Pid::from_raw(p as i32)),
            exit: exit_rx,
        },
        ReaderImpl { fd: fd.clone() },
        WriterImpl { fd },
        pid,
    ))
}

impl PtyImpl {
    pub(crate) fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        let master = self.master.as_ref().ok_or(PtyError::Closed)?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Io(io::Error::other(e.to_string())))
    }

    fn alive_pid(&self) -> Option<Pid> {
        // Never signal a pid we already saw exit: it may have been reused.
        if self.exit.borrow().is_some() {
            None
        } else {
            self.pid
        }
    }

    pub(crate) fn hangup(&self) {
        if let Some(pid) = self.alive_pid() {
            let _ = rustix::process::kill_process(pid, Signal::HUP);
        }
    }

    pub(crate) fn kill(&self) {
        if let Some(pid) = self.alive_pid() {
            // The shell is a session leader (setsid in the child), so its
            // process group id equals its pid: kill the whole group.
            let _ = rustix::process::kill_process_group(pid, Signal::KILL);
            let _ = rustix::process::kill_process(pid, Signal::KILL);
        }
    }

    /// What bash does on SIGHUP, for when it did not: SIGHUP (and SIGCONT,
    /// for a stopped job) to every process still in the exited shell's
    /// session. The kernel wakes the shell's read *before* it sends the
    /// hangup signal, so now and then bash reads end-of-file first and exits
    /// 0, or dies of the signal, without hanging up its jobs (~1 of 100
    /// closes, CI and locally). Processes the user detached with `setsid`
    /// are in another session; `nohup` ignores the signal; a `disown`ed job
    /// is hung up too. Linux only (`/proc`).
    pub(crate) fn hangup_session_leftovers(&self) {
        #[cfg(target_os = "linux")]
        if let Some(sid) = self.pid {
            for pid in session_members(sid) {
                let _ = rustix::process::kill_process(pid, Signal::HUP);
                let _ = rustix::process::kill_process(pid, Signal::CONT);
            }
        }
    }

    /// Closes our side of the PTY: the kernel then hangs up the terminal
    /// (SIGHUP to the shell and its foreground job, EIO/POLLHUP on the slave).
    pub(crate) fn release(&mut self) {
        self.fd.clear();
        self.master = None;
    }
}

/// Processes of session `sid` other than its (exited) leader.
#[cfg(target_os = "linux")]
fn session_members(sid: Pid) -> Vec<Pid> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    dir.filter_map(|e| {
        let raw: i32 = e.ok()?.file_name().to_str()?.parse().ok()?;
        let pid = Pid::from_raw(raw)?;
        let stat = std::fs::read_to_string(format!("/proc/{raw}/stat")).ok()?;
        // `pid (comm) state ppid pgrp session …`; comm may hold spaces and ')'.
        let after = &stat[stat.rfind(')')? + 1..];
        let session: i32 = after.split_whitespace().nth(3)?.parse().ok()?;
        (session == sid.as_raw_nonzero().get() && pid != sid).then_some(pid)
    })
    .collect()
}

fn is_hangup(e: &io::Error) -> bool {
    // Linux reports EIO on the master once every slave fd is closed.
    e.raw_os_error() == Some(Errno::IO.raw_os_error())
}

impl ReaderImpl {
    pub(crate) async fn read(&mut self, buf: &mut [u8]) -> PtyResult<usize> {
        let Some(fd) = self.fd.get() else {
            return Ok(0);
        };
        loop {
            let mut guard = fd.readable().await?;
            match guard.try_io(|inner| {
                rustix::io::read(inner.get_ref().as_fd(), &mut *buf).map_err(io::Error::from)
            }) {
                Ok(Ok(n)) => return Ok(n),
                Ok(Err(e)) if is_hangup(&e) => return Ok(0),
                Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
                Ok(Err(e)) => return Err(e.into()),
                Err(_would_block) => continue,
            }
        }
    }
}

impl WriterImpl {
    pub(crate) async fn write_all(&self, mut data: &[u8]) -> PtyResult<()> {
        let fd = self.fd.get().ok_or(PtyError::Closed)?;
        while !data.is_empty() {
            let mut guard = fd.writable().await?;
            match guard.try_io(|inner| {
                rustix::io::write(inner.get_ref().as_fd(), data).map_err(io::Error::from)
            }) {
                Ok(Ok(n)) => data = &data[n..],
                Ok(Err(e)) if is_hangup(&e) => return Err(PtyError::Closed),
                Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
                Ok(Err(e)) => return Err(e.into()),
                Err(_would_block) => continue,
            }
        }
        Ok(())
    }
}
