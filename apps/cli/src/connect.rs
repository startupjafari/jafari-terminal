//! `jafari connect <profile>`: an SSH session of the shared core in the
//! current terminal. Raw mode when stdin is a terminal; resize follows the
//! terminal; `~.` at the start of a line disconnects. The exit code is the
//! remote shell's (like `ssh`), or one of [`crate::exit`].

use std::io::{IsTerminal, Read, Write};
use std::sync::{Arc, OnceLock};

use jafari_core::flow::FrameSink;
use jafari_core::security::SecretString;
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::SshProfile;
use jafari_core::{Core, CoreEvent, SessionInfo, SessionState};
use tokio::sync::{broadcast, mpsc};

use crate::auth::{AuthOptions, AuthState, on_failure};
use crate::escape::{Escape, Filtered};
use crate::exit::{CONNECTION, CliError, FAILURE, INTERRUPTED, OK};
use crate::prompt;

#[derive(Debug, Default)]
pub struct ConnectOptions {
    pub password_stdin: bool,
    pub save_password: bool,
    pub auth: AuthOptions,
}

/// Output frames go to a writer thread (stdout may block; the core must not).
struct Sink(std::sync::mpsc::Sender<Vec<u8>>);
impl FrameSink for Sink {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0.send(frame).map_err(|_| "stdout closed".to_owned())
    }
}

/// Restores the terminal however the session ends.
struct RawMode(bool);
impl RawMode {
    fn enable(tty: bool) -> Self {
        Self(tty && crossterm::terminal::enable_raw_mode().is_ok())
    }
}
impl Drop for RawMode {
    fn drop(&mut self) {
        if self.0 {
            let _ = crossterm::terminal::disable_raw_mode();
        }
    }
}

fn terminal_size() -> (u16, u16) {
    crossterm::terminal::size()
        .ok()
        .filter(|(c, r)| *c > 0 && *r > 0)
        .unwrap_or((80, 24))
}

enum Input {
    Data(Vec<u8>),
    Disconnect,
}

/// What `run` connects to.
pub enum Target {
    /// A saved personal profile (and its jump host).
    Profile {
        profile: Box<SshProfile>,
        jump: Option<Box<SshProfile>>,
    },
    /// A server of the team catalog: the team certificate, no questions.
    Team {
        server_id: String,
        os_user: String,
        via: jafari_core::team::TeamVia,
    },
}

pub async fn run(core: Arc<Core>, target: Target, opts: ConnectOptions) -> Result<u8, CliError> {
    let tty = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let mut creds = SshCredentials {
        save_password: opts.save_password,
        ..Default::default()
    };
    if opts.password_stdin {
        creds.password = Some(SecretString::new(prompt::stdin_line()?));
    }

    // Writer thread: stdout, then acknowledge so the core keeps reading.
    let session_id: Arc<OnceLock<String>> = Arc::default();
    let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let writer = {
        let core = core.clone();
        let session_id = session_id.clone();
        std::thread::spawn(move || {
            let mut stdout = std::io::stdout().lock();
            let mut pending = 0u64;
            for frame in out_rx {
                if stdout
                    .write_all(&frame)
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    break;
                }
                pending += frame.len() as u64;
                if let Some(id) = session_id.get() {
                    core.ack(id, pending);
                    pending = 0;
                }
            }
        })
    };

    let mut events = core.events().subscribe();
    let (cols, rows) = terminal_size();
    let info = match &target {
        Target::Profile { profile, .. } => {
            core.sessions()
                .open_ssh(
                    SshSpawn {
                        profile_id: profile.id.clone(),
                        cols,
                        rows,
                        creds: creds.clone(),
                    },
                    Box::new(Sink(out_tx)),
                )
                .await?
        }
        Target::Team {
            server_id,
            os_user,
            via,
        } => {
            core.team_connect_via(
                server_id.clone(),
                os_user.clone(),
                *via,
                cols,
                rows,
                Box::new(Sink(out_tx)),
            )
            .await?
        }
    };
    let id = info.id.clone();
    let _ = session_id.set(id.clone());

    let result = async {
        // Phase 1: connect, answering questions in cooked mode.
        let mut state = AuthState::default();
        loop {
            let s = next_state(&mut events, &id).await?;
            match s.state {
                SessionState::Connected => break,
                SessionState::Error => {
                    let err = s.error.unwrap_or_else(|| jafari_core::ErrorPayload {
                        code: "internal".into(),
                        message: "connection failed".into(),
                        details: None,
                    });
                    let Target::Profile { profile, jump } = &target else {
                        // A team server has nothing to ask: no password, and
                        // a host that cannot prove itself is never trusted
                        // by hand.
                        return Err(CliError::payload(&err));
                    };
                    on_failure(
                        &core,
                        profile,
                        jump.as_deref(),
                        &err,
                        &mut creds,
                        &mut state,
                        &opts.auth,
                    )
                    .await?;
                    core.sessions().reconnect(&id, creds.clone()).await?;
                }
                SessionState::Disconnected => {
                    return Err(CliError::new(CONNECTION, "the connection closed"));
                }
                _ => {}
            }
        }
        interactive(&core, &id, &mut events, tty).await
    }
    .await;

    let _ = core.sessions().close(&id).await;
    // The writer ends when the session's sink is dropped.
    let _ = tokio::task::spawn_blocking(move || writer.join()).await;
    result
}

/// A session to a saved profile without a terminal on it, for commands that
/// work through server tools (`team prepare`). Questions (password, host
/// key) are asked as `connect` asks them. Returns the session id once
/// connected; the caller closes it.
pub async fn open_quiet(
    core: &Arc<Core>,
    profile: &SshProfile,
    jump: Option<&SshProfile>,
    opts: &ConnectOptions,
) -> Result<String, CliError> {
    let mut creds = SshCredentials {
        save_password: opts.save_password,
        ..Default::default()
    };
    // The shell's output (a banner, the prompt) is dropped, but acknowledged
    // so that the core keeps reading the connection.
    let session_id: Arc<OnceLock<String>> = Arc::default();
    let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    {
        let core = core.clone();
        let session_id = session_id.clone();
        std::thread::spawn(move || {
            let mut pending = 0u64;
            for frame in out_rx {
                pending += frame.len() as u64;
                if let Some(id) = session_id.get() {
                    core.ack(id, pending);
                    pending = 0;
                }
            }
        });
    }
    let mut events = core.events().subscribe();
    let info = core
        .sessions()
        .open_ssh(
            SshSpawn {
                profile_id: profile.id.clone(),
                cols: 80,
                rows: 24,
                creds: creds.clone(),
            },
            Box::new(Sink(out_tx)),
        )
        .await?;
    let id = info.id.clone();
    let _ = session_id.set(id.clone());
    let connected = async {
        let mut state = AuthState::default();
        loop {
            let s = next_state(&mut events, &id).await?;
            match s.state {
                SessionState::Connected => return Ok(()),
                SessionState::Error => {
                    let err = s.error.unwrap_or_else(|| jafari_core::ErrorPayload {
                        code: "internal".into(),
                        message: "connection failed".into(),
                        details: None,
                    });
                    on_failure(
                        core, profile, jump, &err, &mut creds, &mut state, &opts.auth,
                    )
                    .await?;
                    core.sessions().reconnect(&id, creds.clone()).await?;
                }
                SessionState::Disconnected => {
                    return Err(CliError::new(CONNECTION, "the connection closed"));
                }
                _ => {}
            }
        }
    }
    .await;
    match connected {
        Ok(()) => Ok(id),
        Err(e) => {
            let _ = core.sessions().close(&id).await;
            Err(e)
        }
    }
}

async fn next_state(
    events: &mut broadcast::Receiver<CoreEvent>,
    id: &str,
) -> Result<SessionInfo, CliError> {
    loop {
        match events.recv().await {
            Ok(CoreEvent::SessionChanged { session }) if session.id == id => return Ok(*session),
            Ok(CoreEvent::SessionClosed { id: closed }) if closed == id => {
                return Err(CliError::new(CONNECTION, "the session was closed"));
            }
            Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
            Err(broadcast::error::RecvError::Closed) => {
                return Err(CliError::new(FAILURE, "core stopped"));
            }
        }
    }
}

/// Phase 2: the session runs until the shell exits, the user types `~.`, or
/// (without a terminal) Ctrl+C arrives.
async fn interactive(
    core: &Arc<Core>,
    id: &str,
    events: &mut broadcast::Receiver<CoreEvent>,
    tty: bool,
) -> Result<u8, CliError> {
    let _raw = RawMode::enable(tty);
    let (in_tx, mut in_rx) = mpsc::channel::<Input>(64);
    // Blocking stdin reader; it lives until the process exits (a blocked
    // read cannot be cancelled portably), which is right after this returns.
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin();
        let mut esc = Escape::default();
        let mut buf = [0u8; 4096];
        loop {
            let n = match stdin.read(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            let msg = if tty {
                match esc.feed(&buf[..n]) {
                    Filtered::Send(b) => Input::Data(b),
                    Filtered::Disconnect(b) => {
                        let _ = in_tx.blocking_send(Input::Data(b));
                        let _ = in_tx.blocking_send(Input::Disconnect);
                        return;
                    }
                }
            } else {
                Input::Data(buf[..n].to_vec())
            };
            if in_tx.blocking_send(msg).is_err() {
                return;
            }
        }
    });

    let mut resize = Resize::new()?;
    let mut size = terminal_size();
    let mut stdin_open = true;
    loop {
        tokio::select! {
            input = in_rx.recv(), if stdin_open => match input {
                Some(Input::Data(d)) if !d.is_empty() => {
                    core.sessions().write(id, d).await?;
                }
                Some(Input::Data(_)) => {}
                Some(Input::Disconnect) => {
                    drop(_raw);
                    eprintln!("\r\nConnection closed by ~.");
                    return Ok(OK);
                }
                // stdin ended (a script): keep showing output until the shell exits.
                None => stdin_open = false,
            },
            s = next_state(events, id) => {
                let s = s?;
                match s.state {
                    SessionState::Disconnected => {
                        return Ok(match &s.exit {
                            Some(e) => u8::try_from(e.code).unwrap_or(u8::MAX),
                            None => {
                                drop(_raw);
                                eprintln!("\r\nConnection lost.");
                                CONNECTION
                            }
                        });
                    }
                    SessionState::Error => {
                        drop(_raw);
                        let e = s.error.map(|e| CliError::payload(&e)).unwrap_or_else(|| {
                            CliError::new(CONNECTION, "the connection failed")
                        });
                        return Err(e);
                    }
                    _ => {}
                }
            },
            () = resize.changed() => {
                let now = terminal_size();
                if now != size {
                    size = now;
                    let _ = core.sessions().resize(id, now.0, now.1).await;
                }
            },
            _ = tokio::signal::ctrl_c(), if !tty => {
                return Ok(INTERRUPTED);
            },
        }
    }
}

/// Terminal size changes: SIGWINCH on Unix, polling on Windows.
struct Resize {
    #[cfg(unix)]
    sig: tokio::signal::unix::Signal,
    #[cfg(not(unix))]
    tick: tokio::time::Interval,
}

impl Resize {
    fn new() -> Result<Self, CliError> {
        #[cfg(unix)]
        {
            let sig = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::window_change())
                .map_err(|e| CliError::new(FAILURE, format!("cannot watch resizes: {e}")))?;
            Ok(Self { sig })
        }
        #[cfg(not(unix))]
        {
            Ok(Self {
                tick: tokio::time::interval(std::time::Duration::from_millis(250)),
            })
        }
    }

    async fn changed(&mut self) {
        #[cfg(unix)]
        {
            if self.sig.recv().await.is_none() {
                std::future::pending::<()>().await;
            }
        }
        #[cfg(not(unix))]
        {
            self.tick.tick().await;
        }
    }
}
