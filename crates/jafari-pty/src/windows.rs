//! Windows backend: ConPTY through portable-pty. Its pipes are blocking, so
//! one reader and one writer thread per terminal feed bounded channels.

use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::sync::{Arc, Mutex};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::{mpsc, watch};

use crate::{ExitInfo, PtyError, PtyResult, READ_CHUNK, SpawnOptions, home_dir, terminal_env};

/// Chunks queued between the reader thread and the consumer. Small on
/// purpose: when the consumer stops (flow control), the thread blocks and
/// ConPTY stops reading from the shell.
const READ_QUEUE: usize = 4;

pub(crate) struct PtyImpl {
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exit: watch::Receiver<Option<ExitInfo>>,
    /// The job holding the shell and everything it starts (ADR-0034): when
    /// the terminal is released or killed, its descendants end with it.
    /// `None` if the job could not be set up (the shell still runs).
    job: Mutex<Option<OwnedHandle>>,
}

pub(crate) struct ReaderImpl {
    rx: mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
    offset: usize,
}

#[derive(Clone)]
pub(crate) struct WriterImpl {
    tx: mpsc::Sender<Vec<u8>>,
}

type Spawned = (PtyImpl, ReaderImpl, WriterImpl, Option<u32>);

/// Puts the shell into a new job that kills its processes when the job's
/// last handle closes. Done right after the spawn, before the shell gets any
/// input, so every process it starts later inherits the job. A program that
/// asks to leave the job (`CREATE_BREAKAWAY_FROM_JOB`) may.
#[allow(unsafe_code)]
fn shell_job(process: RawHandle) -> io::Result<OwnedHandle> {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    // SAFETY: null attributes and name create an unnamed job with default security.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh, non-null handle owned by nobody else.
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    let size = u32::try_from(std::mem::size_of_val(&limits)).unwrap_or(u32::MAX);
    // SAFETY: both handles are live; the buffer matches the information class.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size,
        ) != 0
            && AssignProcessToJobObject(job.as_raw_handle(), process) != 0
    };
    if ok {
        Ok(job)
    } else {
        Err(io::Error::last_os_error())
    }
}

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
    drop(pair.slave);
    let pid = child.process_id();
    // Without a job the terminal still works; only the cleanup of what the
    // shell left running is weaker (as before ADR-0034).
    let job = match child.as_raw_handle().map(shell_job) {
        Some(Ok(job)) => Some(job),
        Some(Err(e)) => {
            tracing::warn!(?pid, error = %e, "shell not put into a job object");
            None
        }
        None => None,
    };
    let killer = child.clone_killer();

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| PtyError::Open(e.to_string()))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| PtyError::Open(e.to_string()))?;

    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(READ_QUEUE);
    std::thread::Builder::new()
        .name(format!("pty-read-{}", pid.unwrap_or(0)))
        .spawn(move || {
            let mut buf = vec![0u8; READ_CHUNK];
            let mut consumer_alive = true;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        // After the consumer is gone keep draining: ConPTY can
                        // block ClosePseudoConsole until its output is read.
                        if consumer_alive && out_tx.blocking_send(buf[..n].to_vec()).is_err() {
                            consumer_alive = false;
                        }
                    }
                }
            }
        })
        .map_err(PtyError::Io)?;

    let (in_tx, mut in_rx) = mpsc::channel::<Vec<u8>>(64);
    std::thread::Builder::new()
        .name(format!("pty-write-{}", pid.unwrap_or(0)))
        .spawn(move || {
            while let Some(data) = in_rx.blocking_recv() {
                if writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })
        .map_err(PtyError::Io)?;

    let exit_rx = exit_tx.subscribe();
    std::thread::Builder::new()
        .name(format!("pty-wait-{}", pid.unwrap_or(0)))
        .spawn(move || {
            let info = match child.wait() {
                Ok(status) => ExitInfo {
                    code: status.exit_code(),
                    signal: None,
                },
                Err(_) => ExitInfo {
                    code: 1,
                    signal: None,
                },
            };
            let _ = exit_tx.send(Some(info));
        })
        .map_err(PtyError::Io)?;

    Ok((
        PtyImpl {
            master: Arc::new(Mutex::new(Some(pair.master))),
            killer: Mutex::new(killer),
            exit: exit_rx,
            job: Mutex::new(job),
        },
        ReaderImpl {
            rx: out_rx,
            pending: Vec::new(),
            offset: 0,
        },
        WriterImpl { tx: in_tx },
        pid,
    ))
}

impl PtyImpl {
    pub(crate) fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        let guard = self.master.lock().unwrap_or_else(|p| p.into_inner());
        let master = guard.as_ref().ok_or(PtyError::Closed)?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Io(io::Error::other(e.to_string())))
    }

    /// Windows has no SIGHUP: closing the pseudo console is the hangup
    /// (attached processes receive CTRL_CLOSE_EVENT).
    pub(crate) fn hangup(&self) {
        self.close_console();
    }

    /// Unix-only safety net; on Windows the job object ends the tree.
    pub(crate) fn hangup_session_leftovers(&self) {}

    pub(crate) fn kill(&self) {
        if self.exit.borrow().is_none() {
            let mut killer = self.killer.lock().unwrap_or_else(|p| p.into_inner());
            let _ = killer.kill();
        }
        self.close_console();
        // The whole tree, as the Unix backend kills the process group.
        self.close_job();
    }

    pub(crate) fn release(&mut self) {
        self.close_console();
    }

    /// Closes the job: what the shell started and is still running ends.
    fn close_job(&self) {
        drop(self.job.lock().unwrap_or_else(|p| p.into_inner()).take());
    }

    fn close_console(&self) {
        let master = self.master.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(master) = master {
            // ClosePseudoConsole may wait for conhost to flush; never block the caller.
            let _ = std::thread::Builder::new()
                .name("pty-close".into())
                .spawn(move || drop(master));
        }
    }
}

impl ReaderImpl {
    pub(crate) async fn read(&mut self, buf: &mut [u8]) -> PtyResult<usize> {
        if self.offset >= self.pending.len() {
            match self.rx.recv().await {
                Some(chunk) => {
                    self.pending = chunk;
                    self.offset = 0;
                }
                None => return Ok(0),
            }
        }
        let n = buf.len().min(self.pending.len() - self.offset);
        buf[..n].copy_from_slice(&self.pending[self.offset..self.offset + n]);
        self.offset += n;
        Ok(n)
    }
}

impl WriterImpl {
    pub(crate) async fn write_all(&self, data: &[u8]) -> PtyResult<()> {
        self.tx
            .send(data.to_vec())
            .await
            .map_err(|_| PtyError::Closed)
    }
}
