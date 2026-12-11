//! The SSH server side: certificate login, per-session authorisation by
//! the Team Server, and the relay of `session` channels to the target.
//!
//! Login has two steps (TD-042, ADR-0042). The user certificate is only the
//! first: when it passes the local checks the gateway answers "partial
//! success" and asks, with keyboard-interactive, for the one-time connection
//! ticket the person got from the Team Server. Only then does it ask the
//! Team Server for the session, with the ticket; the Team Server refuses a
//! session nobody asked for. The ticket is never logged.
//!
//! Only `session` channels exist here. Port forwarding in both directions,
//! UNIX socket forwarding, agent forwarding and X11 are refused, and every
//! refusal is reported (`gateway.session.denied_request`). Subsystems: only
//! `sftp`, and only on servers that allow it.
//!
//! Each channel has two tasks: *up* (client → target) and *down* (target →
//! client). Requests that want a reply are answered to the client only
//! after the target answered, so `pty-req`, `shell`, `exec`, `env` and
//! `subsystem` succeed or fail exactly as on the target. Flow control is
//! end to end: the down task waits for the client's SSH window, the up
//! task for the target's; a session whose up queue stays full for
//! [`STALL`] is ended (`stalled`) rather than buffered without bound.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use bytes::Bytes;
use jafari_team_proto::gateway::{
    GatewaySessionEnd, GatewaySessionRequest, GatewaySettings, MAX_TICKET_LEN, TICKET_PROMPT_NAME,
};
use russh::keys::ssh_key::Fingerprint;
use russh::keys::ssh_key::certificate::CertType;
use russh::keys::{Certificate, HashAlg, PublicKey};
use russh::server::{self, Auth, ChannelOpenHandle, Msg, Session};
use russh::{
    Channel, ChannelId, ChannelMsg, ChannelOpenFailure, ChannelWriteHalf, MethodKind, MethodSet,
    Pty, Sig,
};
use tokio::sync::{mpsc, oneshot};

use crate::api::Api;
use crate::config::Config;
use crate::record::{self, ApiSink, Event, Recorder};
use crate::session::{self, Live, Registry};
use crate::target::{self, TargetHandle};
use crate::username;

/// How long a client→target message may wait for room.
pub const STALL: Duration = Duration::from_secs(60);
/// How long a request waits for the target's answer.
const REPLY_TIMEOUT: Duration = Duration::from_secs(20);
/// `session` channels per connection.
const MAX_CHANNELS: usize = 10;
/// Messages waiting to go up one channel.
const UP_QUEUE: usize = 64;
/// Login attempts with a certificate per connection.
const MAX_CERT_ATTEMPTS: u32 = 3;
/// Answers to the ticket prompt per certificate (a mistyped paste).
const MAX_TICKET_ATTEMPTS: u32 = 3;

/// The prompt a person using plain `ssh` sees (Terminal answers it itself).
pub fn ticket_prompt(user: &str) -> String {
    let user: String = user.chars().filter(|c| !c.is_control()).take(100).collect();
    format!("Connection ticket for {user}: ")
}

/// What the person typed at the ticket prompt; `None` for nothing usable.
pub fn ticket_answer(raw: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(raw).ok()?.trim();
    (!text.is_empty() && text.len() <= MAX_TICKET_LEN).then(|| text.to_owned())
}

/// A certificate that passed the local checks, waiting for its ticket.
struct Pending {
    user: String,
    cert: Certificate,
    tries: u32,
}
/// Environment variables passed to the target; others are refused.
pub fn env_allowed(name: &str) -> bool {
    name == "LANG"
        || name == "LANGUAGE"
        || (name.starts_with("LC_")
            && name.len() <= 32
            && name.chars().all(|c| c.is_ascii_uppercase() || c == '_'))
}

/// What the gateway currently knows from the Team Server.
#[derive(Debug)]
pub struct View {
    pub user_cas: Vec<Fingerprint>,
    pub host_cas: Arc<Vec<PublicKey>>,
    pub settings: GatewaySettings,
    pub max_chunk: usize,
    pub ssh: Arc<server::Config>,
}

/// Shared by every connection.
#[derive(Debug)]
pub struct Shared {
    pub api: Api,
    pub config: Config,
    pub registry: Arc<Registry>,
    view: RwLock<Arc<View>>,
}

impl Shared {
    pub fn new(api: Api, config: Config, registry: Arc<Registry>, view: View) -> Self {
        Self {
            api,
            config,
            registry,
            view: RwLock::new(Arc::new(view)),
        }
    }

    pub fn view(&self) -> Arc<View> {
        self.view.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub fn set_view(&self, view: View) {
        *self.view.write().unwrap_or_else(|p| p.into_inner()) = Arc::new(view);
    }
}

/// The user certificate as the gateway checks it before asking the Team
/// Server: a user certificate, signed by a user CA of the space, valid now.
/// Everything else (member, device, revocation, `source-address`, policy)
/// the Team Server decides.
pub fn check_certificate(
    cert: &Certificate,
    user_cas: &[Fingerprint],
    now: u64,
) -> Result<(), &'static str> {
    if cert.cert_type() != CertType::User {
        return Err("not a user certificate");
    }
    cert.validate_at(now, user_cas.iter())
        .map_err(|_| "not signed by the team's user CA, or not valid now")
}

pub fn fingerprints(lines: &[String]) -> Vec<Fingerprint> {
    lines
        .iter()
        .filter_map(|l| PublicKey::from_openssh(l.trim()).ok())
        .map(|k| k.fingerprint(HashAlg::Sha256))
        .collect()
}

enum Request {
    Pty {
        term: String,
        cols: u32,
        rows: u32,
        pix_width: u32,
        pix_height: u32,
        modes: Vec<(Pty, u32)>,
    },
    Shell,
    Exec(Vec<u8>),
    Env(String, String),
    Subsystem(String),
    WindowChange {
        cols: u32,
        rows: u32,
        pix_width: u32,
        pix_height: u32,
    },
    Signal(Sig),
}

enum Up {
    Data(Bytes),
    Ext(u32, Bytes),
    Eof,
    Close,
    Request(Request, Option<oneshot::Sender<bool>>),
}

type Replies = Arc<Mutex<VecDeque<oneshot::Sender<bool>>>>;

fn reply(replies: &Replies, ok: bool) {
    let next = replies
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .pop_front();
    if let Some(tx) = next {
        let _ = tx.send(ok);
    }
}

struct Chan {
    up: mpsc::Sender<Up>,
    sftp: Arc<AtomicBool>,
}

/// One client connection.
pub struct Relay {
    shared: Arc<Shared>,
    peer: SocketAddr,
    attempts: u32,
    pending: Option<Pending>,
    live: Option<Arc<Live>>,
    target: Option<Arc<TargetHandle>>,
    target_gone: Option<oneshot::Receiver<()>>,
    channels: HashMap<ChannelId, Chan>,
    authenticated: Arc<AtomicBool>,
    /// Dropped with the connection: tells the supervisor the client left.
    _client_gone: Option<oneshot::Sender<()>>,
}

impl std::fmt::Debug for Relay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Relay")
            .field("peer", &self.peer)
            .field("session", &self.live.as_ref().map(|l| l.id.clone()))
            .finish_non_exhaustive()
    }
}

impl Relay {
    pub fn new(shared: Arc<Shared>, peer: SocketAddr, authenticated: Arc<AtomicBool>) -> Self {
        Self {
            shared,
            peer,
            attempts: 0,
            pending: None,
            live: None,
            target: None,
            target_gone: None,
            channels: HashMap::new(),
            authenticated,
            _client_gone: None,
        }
    }

    fn deny(&self, kind: &str, detail: &str) {
        match &self.live {
            Some(live) => live.deny(kind, detail),
            None => tracing::info!(peer = %self.peer, kind, detail, "request refused before login"),
        }
    }

    /// A login refused before the Team Server was asked: the local log and
    /// the next heartbeat (the Team Server audits it, rate-capped).
    fn refused(&self, user: &str, reason: &str, fingerprint: &str, key_id: &str) {
        tracing::info!(peer = %self.peer, user, reason, key_id, "login refused at the gateway");
        self.shared.registry.refusals.note(
            &self.peer.ip().to_canonical().to_string(),
            user,
            reason,
            fingerprint,
            key_id,
        );
    }

    /// What the gateway decides alone, before asking the Team Server.
    fn local_refusal(&self, user: &str, cert: &Certificate) -> Option<&'static str> {
        if username::parse(user).is_none() {
            return Some("user name is not <os-user>%<server>");
        }
        if self.shared.registry.disabled.load(Ordering::Relaxed) {
            return Some("gateway disabled");
        }
        if self.shared.registry.len() >= self.shared.config.max_sessions {
            return Some("gateway full");
        }
        let now = u64::try_from(crate::unix_now()).unwrap_or(0);
        check_certificate(cert, &self.shared.view().user_cas, now).err()
    }

    /// Authorises the session with the Team Server and logs in on the
    /// target; `Err` is the reason for the local log.
    async fn open_session(
        &mut self,
        user: &str,
        cert: &Certificate,
        ticket: Option<String>,
    ) -> Result<(), String> {
        let target = username::parse(user)
            .ok_or_else(|| format!("user name {user:?} is not <os-user>%<server>"))?;
        if self.shared.registry.disabled.load(Ordering::Relaxed) {
            return Err("the Team Server no longer accepts this gateway".into());
        }
        if self.shared.registry.len() >= self.shared.config.max_sessions {
            return Err("the gateway is at max_sessions".into());
        }
        let view = self.shared.view();
        let now = u64::try_from(crate::unix_now()).unwrap_or(0);
        check_certificate(cert, &view.user_cas, now)?;
        let line = cert.to_openssh().map_err(|e| e.to_string())?;
        let key = jafari_team_ca::generate_ed25519("jafari-team-gateway session")
            .map_err(|e| e.to_string())?;
        let request = GatewaySessionRequest {
            certificate: line,
            os_user: target.os_user.clone(),
            target: target.server.clone(),
            client_address: self.peer.ip().to_canonical().to_string(),
            session_public_key: key.public_key().to_openssh().map_err(|e| e.to_string())?,
            ticket,
        };
        let api = &self.shared.api;
        let grant = api.authorize(&request).await.map_err(|e| {
            if e.is_unauthorized() {
                self.shared.registry.disabled.store(true, Ordering::Relaxed);
            }
            format!("the Team Server refused: {e}")
        })?;
        let fail = |reason: &str| {
            let api = api.clone();
            let id = grant.session_id.clone();
            let end = GatewaySessionEnd {
                reason: reason.to_owned(),
                terminated: false,
                chunks: 0,
                bytes: 0,
                chain: String::new(),
                sha256: String::new(),
            };
            tokio::spawn(async move { session::report_end(&api, &id, &end).await });
        };
        let session_cert = match Certificate::from_openssh(grant.certificate.trim()) {
            Ok(c) => c,
            Err(e) => {
                fail("bad_session_certificate");
                return Err(format!("the session certificate does not parse: {e}"));
            }
        };
        let (handle, gone) = match target::connect(
            &grant.target,
            &target.os_user,
            key,
            session_cert,
            view.host_cas.clone(),
            self.shared.config.connect_timeout,
        )
        .await
        {
            Ok(x) => x,
            Err(why) => {
                fail("target_unavailable");
                return Err(why);
            }
        };
        let recorder = grant.record.then(|| {
            let shared = self.shared.clone();
            let id = grant.session_id.clone();
            Recorder::spawn(
                ApiSink {
                    api: api.clone(),
                    session_id: grant.session_id.clone(),
                },
                record::Settings {
                    session_id: grant.session_id.clone(),
                    title: format!(
                        "{} → {}@{}",
                        grant.member_login, target.os_user, grant.target.name
                    ),
                    timestamp: crate::unix_now(),
                    grace: Duration::from_secs(u64::from(view.settings.unreachable_grace_secs)),
                    max_chunk: view.max_chunk,
                },
                Arc::new(move |reason: &str| {
                    if let Some(live) = shared.registry.get(&id) {
                        live.kill(reason);
                    }
                }),
            )
        });
        tracing::info!(
            session = %grant.session_id,
            member = %grant.member_login,
            device = %grant.device_name,
            server = %grant.target.name,
            os_user = %target.os_user,
            recorded = grant.record,
            "session started"
        );
        let live = Arc::new(Live::new(api.clone(), grant, &target.os_user, recorder));
        self.shared.registry.insert(live.clone());
        self.live = Some(live);
        self.target = Some(Arc::new(handle));
        self.target_gone = Some(gone);
        Ok(())
    }

    /// Sends one message up a channel; a channel stuck for [`STALL`] ends
    /// the session.
    async fn up(&self, channel: ChannelId, msg: Up) -> bool {
        let Some(chan) = self.channels.get(&channel) else {
            return false;
        };
        match tokio::time::timeout(STALL, chan.up.send(msg)).await {
            Ok(Ok(())) => true,
            Ok(Err(_)) => false,
            Err(_) => {
                if let Some(live) = &self.live {
                    live.kill("stalled");
                }
                false
            }
        }
    }

    /// A request that wants an answer: the client gets the target's.
    async fn forward(
        &mut self,
        channel: ChannelId,
        request: Request,
        session: &mut Session,
    ) -> Result<(), russh::Error> {
        if let Some(live) = &self.live {
            live.touch();
        }
        let (tx, rx) = oneshot::channel();
        let ok = self.up(channel, Up::Request(request, Some(tx))).await
            && matches!(tokio::time::timeout(REPLY_TIMEOUT, rx).await, Ok(Ok(true)));
        if ok {
            session.channel_success(channel)
        } else {
            session.channel_failure(channel)
        }
    }

    async fn record(&self, event: Event) {
        if let Some(live) = &self.live {
            live.record(event).await;
        }
    }
}

/// client → target
async fn run_up(
    mut rx: mpsc::Receiver<Up>,
    write: ChannelWriteHalf<russh::client::Msg>,
    replies: Replies,
    live: Arc<Live>,
    sftp: Arc<AtomicBool>,
    channel: u32,
) {
    while let Some(msg) = rx.recv().await {
        let sent = match msg {
            Up::Data(data) => {
                if live.grant.record_input && !sftp.load(Ordering::Relaxed) {
                    live.record(Event::Input {
                        channel,
                        data: data.clone(),
                    })
                    .await;
                }
                write.data_bytes(data).await
            }
            Up::Ext(ext, data) => write.extended_data_bytes(ext, data).await,
            Up::Eof => write.eof().await,
            Up::Close => {
                let _ = write.close().await;
                break;
            }
            Up::Request(request, answer) => {
                let want_reply = answer.is_some();
                if let Some(answer) = answer {
                    replies
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push_back(answer);
                }
                let sent = match request {
                    Request::Pty {
                        term,
                        cols,
                        rows,
                        pix_width,
                        pix_height,
                        modes,
                    } => {
                        write
                            .request_pty(
                                want_reply, &term, cols, rows, pix_width, pix_height, &modes,
                            )
                            .await
                    }
                    Request::Shell => write.request_shell(want_reply).await,
                    Request::Exec(command) => write.exec(want_reply, command).await,
                    Request::Env(name, value) => write.set_env(want_reply, name, value).await,
                    Request::Subsystem(name) => write.request_subsystem(want_reply, name).await,
                    Request::WindowChange {
                        cols,
                        rows,
                        pix_width,
                        pix_height,
                    } => write.window_change(cols, rows, pix_width, pix_height).await,
                    Request::Signal(sig) => write.signal(sig).await,
                };
                if sent.is_err() && want_reply {
                    reply(&replies, false);
                }
                sent
            }
        };
        if sent.is_err() {
            break;
        }
    }
}

/// target → client
#[allow(clippy::too_many_arguments)]
async fn run_down(
    mut read: russh::ChannelReadHalf,
    write: ChannelWriteHalf<Msg>,
    client: server::Handle,
    id: ChannelId,
    replies: Replies,
    live: Arc<Live>,
    sftp: Arc<AtomicBool>,
    sftp_bytes: Arc<AtomicU64>,
) {
    let channel = u32::from(id);
    while let Some(msg) = read.wait().await {
        let sent = match msg {
            ChannelMsg::Data { data } => {
                if sftp.load(Ordering::Relaxed) {
                    sftp_bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
                } else {
                    live.record(Event::Output {
                        channel,
                        data: data.clone(),
                    })
                    .await;
                }
                write.data_bytes(data).await
            }
            ChannelMsg::ExtendedData { data, ext } => {
                if !sftp.load(Ordering::Relaxed) {
                    live.record(Event::Output {
                        channel,
                        data: data.clone(),
                    })
                    .await;
                }
                write.extended_data_bytes(ext, data).await
            }
            ChannelMsg::Eof => write.eof().await,
            ChannelMsg::ExitStatus { exit_status } => write.exit_status(exit_status).await,
            ChannelMsg::ExitSignal {
                signal_name,
                core_dumped,
                error_message,
                lang_tag,
            } => client
                .exit_signal_request(id, signal_name, core_dumped, error_message, lang_tag)
                .await
                .map_err(|()| russh::Error::SendError),
            ChannelMsg::Success => {
                reply(&replies, true);
                Ok(())
            }
            ChannelMsg::Failure => {
                reply(&replies, false);
                Ok(())
            }
            ChannelMsg::Close => break,
            _ => Ok(()),
        };
        if sent.is_err() {
            break;
        }
    }
    if sftp.load(Ordering::Relaxed) {
        live.record(Event::Marker(format!(
            "sftp ended: {} bytes from the target",
            sftp_bytes.load(Ordering::Relaxed)
        )))
        .await;
    }
    let _ = write.close().await;
    let pending: Vec<_> = replies
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .drain(..)
        .collect();
    for tx in pending {
        let _ = tx.send(false);
    }
}

impl server::Handler for Relay {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::reject())
    }

    async fn auth_password(&mut self, user: &str, _password: &str) -> Result<Auth, Self::Error> {
        self.refused(user, "password", "", "");
        Ok(Auth::reject())
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        // Only the second step after a certificate, for the same user name.
        let Some(pending) = self.pending.take().filter(|p| p.user == user) else {
            self.refused(user, "keyboard-interactive", "", "");
            return Ok(Auth::reject());
        };
        let Some(mut response) = response else {
            let prompt = ticket_prompt(user);
            self.pending = Some(pending);
            return Ok(Auth::Partial {
                name: TICKET_PROMPT_NAME.into(),
                instructions: "This gateway lets you in with a one-time connection ticket from \
                               your Team Server. Jafari Terminal answers this by itself; with \
                               plain ssh, paste the ticket here."
                    .into(),
                prompts: vec![(prompt.into(), false)].into(),
            });
        };
        let ticket = response.next().as_deref().and_then(ticket_answer);
        let Pending {
            user: pending_user,
            cert,
            tries,
        } = pending;
        let tries = tries + 1;
        match self.open_session(user, &cert, ticket).await {
            Ok(()) => Ok(Auth::Accept),
            Err(why) => {
                tracing::info!(peer = %self.peer, user, key_id = cert.key_id(), reason = %why, "login refused");
                if tries < MAX_TICKET_ATTEMPTS {
                    self.pending = Some(Pending {
                        user: pending_user,
                        cert,
                        tries,
                    });
                    Ok(Auth::Reject {
                        proceed_with_methods: Some(MethodSet::from(
                            &[MethodKind::KeyboardInteractive][..],
                        )),
                        partial_success: false,
                    })
                } else {
                    Ok(Auth::Reject {
                        proceed_with_methods: Some(MethodSet::empty()),
                        partial_success: false,
                    })
                }
            }
        }
    }

    async fn auth_publickey_offered(
        &mut self,
        user: &str,
        _offer: server::PublicKeyOffer<'_>,
    ) -> Result<Auth, Self::Error> {
        // Whether the key is a certificate is known only after the
        // signature; plain keys are refused in `auth_publickey`.
        Ok(if username::parse(user).is_some() {
            Auth::Accept
        } else {
            self.refused(user, "user name is not <os-user>%<server>", "", "");
            Auth::reject()
        })
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        let fingerprint = key.public_key.fingerprint(HashAlg::Sha256).to_string();
        self.refused(user, "plain key", &fingerprint, "");
        Ok(Auth::reject())
    }

    async fn auth_openssh_certificate(
        &mut self,
        user: &str,
        certificate: &Certificate,
    ) -> Result<Auth, Self::Error> {
        // russh has checked the signature over the session and the
        // certificate's own signature and validity; the CA and the rest
        // are checked here and by the Team Server.
        let fingerprint = || {
            certificate
                .public_key()
                .fingerprint(HashAlg::Sha256)
                .to_string()
        };
        if self.live.is_some() || self.attempts >= MAX_CERT_ATTEMPTS {
            self.refused(
                user,
                "too many attempts",
                &fingerprint(),
                certificate.key_id(),
            );
            return Ok(Auth::reject());
        }
        self.attempts += 1;
        if let Some(reason) = self.local_refusal(user, certificate) {
            self.pending = None;
            self.refused(user, reason, &fingerprint(), certificate.key_id());
            return Ok(Auth::reject());
        }
        // The first step only: the ticket follows (keyboard-interactive).
        self.pending = Some(Pending {
            user: user.to_owned(),
            cert: certificate.clone(),
            tries: 0,
        });
        Ok(Auth::Reject {
            proceed_with_methods: Some(MethodSet::from(&[MethodKind::KeyboardInteractive][..])),
            partial_success: true,
        })
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        let (Some(live), Some(target), Some(target_gone)) = (
            self.live.clone(),
            self.target.clone(),
            self.target_gone.take(),
        ) else {
            return Err(russh::Error::Inconsistent);
        };
        self.authenticated.store(true, Ordering::Relaxed);
        let (gone_tx, gone_rx) = oneshot::channel();
        self._client_gone = Some(gone_tx);
        tokio::spawn(session::supervise(
            live,
            self.shared.registry.clone(),
            self.shared.api.clone(),
            session.handle(),
            target,
            gone_rx,
            target_gone,
        ));
        Ok(())
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let (Some(live), Some(target)) = (self.live.clone(), self.target.clone()) else {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        if self.channels.len() >= MAX_CHANNELS {
            live.deny(
                "channel-limit",
                &format!("more than {MAX_CHANNELS} channels"),
            );
            reply.reject(ChannelOpenFailure::ResourceShortage).await;
            return Ok(());
        }
        let upstream = match target.channel_open_session().await {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(session = %live.id, error = %e, "the target refused a channel");
                reply.reject(ChannelOpenFailure::ConnectFailed).await;
                return Ok(());
            }
        };
        let id = channel.id();
        // Requests from the client are handled through the callbacks
        // below; the read half of the client's channel is not needed.
        let (client_read, client_write) = channel.split();
        drop(client_read);
        let (target_read, target_write) = upstream.split();
        reply.accept().await;
        let replies: Replies = Arc::default();
        let sftp = Arc::new(AtomicBool::new(false));
        let (up_tx, up_rx) = mpsc::channel(UP_QUEUE);
        tokio::spawn(run_up(
            up_rx,
            target_write,
            replies.clone(),
            live.clone(),
            sftp.clone(),
            u32::from(id),
        ));
        tokio::spawn(run_down(
            target_read,
            client_write,
            session.handle(),
            id,
            replies,
            live,
            sftp.clone(),
            Arc::default(),
        ));
        self.channels.insert(id, Chan { up: up_tx, sftp });
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.deny(
            "direct-tcpip",
            &format!("{host_to_connect}:{port_to_connect}"),
        );
        reply
            .reject(ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn channel_open_direct_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.deny("direct-streamlocal", socket_path);
        reply
            .reject(ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn channel_open_x11(
        &mut self,
        _channel: Channel<Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.deny("x11", "channel");
        reply
            .reject(ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn channel_open_forwarded_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.deny(
            "forwarded-tcpip",
            &format!("{host_to_connect}:{port_to_connect}"),
        );
        reply
            .reject(ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.deny("tcpip-forward", &format!("{address}:{port}"));
        Ok(false)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        _port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(false)
    }

    async fn streamlocal_forward(
        &mut self,
        socket_path: &str,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.deny("streamlocal-forward", socket_path);
        Ok(false)
    }

    async fn cancel_streamlocal_forward(
        &mut self,
        _socket_path: &str,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(false)
    }

    async fn agent_request(
        &mut self,
        _channel: ChannelId,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.deny("agent", "auth-agent-req@openssh.com");
        Ok(false)
    }

    async fn x11_request(
        &mut self,
        channel: ChannelId,
        _single_connection: bool,
        x11_auth_protocol: &str,
        _x11_auth_cookie: &str,
        _x11_screen_number: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.deny("x11", x11_auth_protocol);
        session.channel_failure(channel)
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        col_width: u32,
        row_height: u32,
        pix_width: u32,
        pix_height: u32,
        modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.live.as_ref().is_some_and(|l| l.grant.permit_pty) {
            self.deny("pty", term);
            return session.channel_failure(channel);
        }
        self.record(Event::Size {
            cols: col_width,
            rows: row_height,
            term: term.to_owned(),
        })
        .await;
        let request = Request::Pty {
            term: term.to_owned(),
            cols: col_width,
            rows: row_height,
            pix_width,
            pix_height,
            modes: modes.to_vec(),
        };
        self.forward(channel, request, session).await
    }

    async fn env_request(
        &mut self,
        channel: ChannelId,
        variable_name: &str,
        variable_value: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !env_allowed(variable_name) || variable_value.len() > 256 {
            self.deny("env", variable_name);
            return session.channel_failure(channel);
        }
        let request = Request::Env(variable_name.to_owned(), variable_value.to_owned());
        self.forward(channel, request, session).await
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.forward(channel, Request::Shell, session).await
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.record(Event::Marker(format!(
            "exec: {}",
            String::from_utf8_lossy(data)
        )))
        .await;
        self.forward(channel, Request::Exec(data.to_vec()), session)
            .await
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let allowed = name == "sftp" && self.live.as_ref().is_some_and(|l| l.grant.allow_sftp);
        let Some(chan) = self.channels.get(&channel).filter(|_| allowed) else {
            self.deny("subsystem", name);
            return session.channel_failure(channel);
        };
        // The content of an SFTP session is not recorded: only that it ran
        // and how many bytes it moved.
        chan.sftp.store(true, Ordering::Relaxed);
        self.record(Event::Marker("sftp started".into())).await;
        self.forward(channel, Request::Subsystem(name.to_owned()), session)
            .await
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        col_width: u32,
        row_height: u32,
        pix_width: u32,
        pix_height: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.record(Event::Resize {
            cols: col_width,
            rows: row_height,
        })
        .await;
        let request = Request::WindowChange {
            cols: col_width,
            rows: row_height,
            pix_width,
            pix_height,
        };
        self.up(channel, Up::Request(request, None)).await;
        Ok(())
    }

    async fn signal(
        &mut self,
        channel: ChannelId,
        signal: Sig,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.up(channel, Up::Request(Request::Signal(signal), None))
            .await;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(live) = &self.live {
            live.touch();
        }
        self.up(channel, Up::Data(Bytes::copy_from_slice(data)))
            .await;
        Ok(())
    }

    async fn extended_data(
        &mut self,
        channel: ChannelId,
        code: u32,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.up(channel, Up::Ext(code, Bytes::copy_from_slice(data)))
            .await;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.up(channel, Up::Eof).await;
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.up(channel, Up::Close).await;
        self.channels.remove(&channel);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn environment_allow_list() {
        for ok in ["LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE"] {
            assert!(env_allowed(ok), "{ok}");
        }
        for bad in [
            "LD_PRELOAD",
            "PATH",
            "BASH_ENV",
            "TERM",
            "lang",
            "LC_X_THAT_IS_FAR_TOO_LONG_FOR_ANY_LOCALE",
        ] {
            assert!(!env_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn only_user_certificates_of_the_team_ca() {
        let ca = jafari_team_ca::FileSigner::generate("ca").unwrap();
        let other = jafari_team_ca::FileSigner::generate("other").unwrap();
        let key = jafari_team_ca::generate_ed25519("k").unwrap();
        let now = u64::try_from(crate::unix_now()).unwrap();
        let request = jafari_team_ca::UserCertRequest {
            serial: 7,
            key_id: "alice".into(),
            principals: vec!["env-test".into()],
            now,
            ttl_secs: 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        };
        let cert = jafari_team_ca::issue_user_certificate(&ca, key.public_key(), &request).unwrap();
        let trusted = fingerprints(&[jafari_team_ca::CaSigner::public_key(&ca)
            .to_openssh()
            .unwrap()]);
        assert!(check_certificate(&cert, &trusted, now).is_ok());
        assert!(
            check_certificate(&cert, &trusted, now + 7200).is_err(),
            "expired"
        );
        let foreign = fingerprints(&[jafari_team_ca::CaSigner::public_key(&other)
            .to_openssh()
            .unwrap()]);
        assert!(check_certificate(&cert, &foreign, now).is_err());
        assert!(check_certificate(&cert, &[], now).is_err());
        let host = jafari_team_ca::issue_host_certificate(
            &ca,
            key.public_key(),
            8,
            &["web".to_owned()],
            now,
            3600,
        )
        .unwrap();
        assert_eq!(
            check_certificate(&host, &trusted, now),
            Err("not a user certificate")
        );
    }

    #[test]
    fn ticket_answers_are_trimmed_and_bounded() {
        assert_eq!(ticket_answer(b"  jgt_abc\n").as_deref(), Some("jgt_abc"));
        assert_eq!(ticket_answer(b""), None);
        assert_eq!(ticket_answer(b"   "), None);
        assert_eq!(ticket_answer(&[0xff, 0xfe]), None);
        assert_eq!(
            ticket_answer("x".repeat(MAX_TICKET_LEN + 1).as_bytes()),
            None
        );
        assert_eq!(
            ticket_prompt("deploy%web\u{1b}[2J"),
            "Connection ticket for deploy%web[2J: "
        );
    }

    /// A Team Server that refuses every session and keeps what it was sent.
    async fn fake_team_server() -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let keep = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let keep = keep.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        let n = socket.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        let Some(end) = text.find("\r\n\r\n") else {
                            continue;
                        };
                        let length = text[..end]
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())?
                            })
                            .unwrap_or(0);
                        if buf.len() < end + 4 + length {
                            continue;
                        }
                        let body = &buf[end + 4..end + 4 + length];
                        keep.lock()
                            .unwrap()
                            .push(serde_json::from_slice(body).unwrap_or_default());
                        let answer = r#"{"code":"no_access","message":"refused in the test"}"#;
                        let reply = format!(
                            "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n\
                             content-length: {}\r\nconnection: close\r\n\r\n{answer}",
                            answer.len()
                        );
                        let _ = socket.write_all(reply.as_bytes()).await;
                        return;
                    }
                });
            }
        });
        (url, seen)
    }

    struct AnyHost;

    impl russh::client::Handler for AnyHost {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _key: &russh::keys::PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    /// A gateway on a loopback port in front of `team_server`; returns its
    /// address, the shared state and the user CA.
    async fn gateway(team_server: &str) -> (SocketAddr, Arc<Shared>, jafari_team_ca::FileSigner) {
        let ca = jafari_team_ca::FileSigner::generate("ca").unwrap();
        let host_key = jafari_team_ca::generate_ed25519("gw").unwrap();
        let ssh = server::Config {
            methods: MethodSet::from(&[MethodKind::PublicKey][..]),
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::ZERO),
            keys: vec![host_key],
            ..server::Config::default()
        };
        let view = View {
            user_cas: fingerprints(&[jafari_team_ca::CaSigner::public_key(&ca)
                .to_openssh()
                .unwrap()]),
            host_cas: Arc::new(vec![]),
            settings: GatewaySettings::default(),
            max_chunk: 4096,
            ssh: Arc::new(ssh),
        };
        let api = Api::new(team_server, None, true)
            .unwrap()
            .with_token("jtg_test");
        let config = Config {
            server: Some(team_server.to_owned()),
            listen: "127.0.0.1:0".parse().unwrap(),
            state_dir: std::env::temp_dir(),
            ca_file: None,
            insecure_http: true,
            max_sessions: 10,
            connect_timeout: Duration::from_secs(2),
        };
        let shared = Arc::new(Shared::new(
            api,
            config,
            Arc::new(Registry::default()),
            view,
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let serving = shared.clone();
        tokio::spawn(async move {
            while let Ok((socket, peer)) = listener.accept().await {
                let relay = Relay::new(serving.clone(), peer, Arc::new(AtomicBool::new(false)));
                let ssh = serving.view().ssh.clone();
                tokio::spawn(async move {
                    if let Ok(running) = server::run_stream(ssh, socket, relay).await {
                        let _ = running.await;
                    }
                });
            }
        });
        (address, shared, ca)
    }

    fn user_certificate(ca: &jafari_team_ca::FileSigner) -> (russh::keys::PrivateKey, Certificate) {
        let key = jafari_team_ca::generate_ed25519("alice").unwrap();
        let request = jafari_team_ca::UserCertRequest {
            serial: 7,
            key_id: "alice@laptop".into(),
            principals: vec!["env-test".into()],
            now: u64::try_from(crate::unix_now()).unwrap(),
            ttl_secs: 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        };
        let cert = jafari_team_ca::issue_user_certificate(ca, key.public_key(), &request).unwrap();
        (key, cert)
    }

    async fn client(address: SocketAddr) -> russh::client::Handle<AnyHost> {
        let config = Arc::new(russh::client::Config::default());
        russh::client::connect(config, address, AnyHost)
            .await
            .unwrap()
    }

    /// The certificate is the first step; the ticket the second, handed to
    /// the Team Server as the person typed it.
    #[tokio::test]
    async fn a_certificate_alone_is_a_partial_success_and_the_ticket_goes_to_the_team_server() {
        use russh::client::{AuthResult, KeyboardInteractiveAuthResponse as Kbd};
        let (team_server, seen) = fake_team_server().await;
        let (address, _, ca) = gateway(&team_server).await;
        let (key, cert) = user_certificate(&ca);
        let mut c = client(address).await;
        let first = c
            .authenticate_openssh_cert("deploy%web", Arc::new(key), cert.clone())
            .await
            .unwrap();
        let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = first
        else {
            panic!("a certificate alone must not open a session");
        };
        assert!(partial_success);
        assert!(remaining_methods.contains(&MethodKind::KeyboardInteractive));
        assert!(seen.lock().unwrap().is_empty(), "nothing asked yet");

        let Kbd::InfoRequest { name, prompts, .. } = c
            .authenticate_keyboard_interactive_start("deploy%web", None)
            .await
            .unwrap()
        else {
            panic!("the gateway asks for the ticket");
        };
        assert_eq!(name, TICKET_PROMPT_NAME);
        assert_eq!(prompts.len(), 1);
        assert!(!prompts[0].echo, "a ticket is typed like a password");
        assert!(prompts[0].prompt.contains("deploy%web"));
        let ticket = format!("jgt_{}", "x".repeat(43));
        let refused = c
            .authenticate_keyboard_interactive_respond(vec![format!(" {ticket}\n")])
            .await
            .unwrap();
        // The Team Server said no: another try is allowed (a mistyped paste).
        let Kbd::Failure {
            remaining_methods, ..
        } = refused
        else {
            panic!("refused by the Team Server");
        };
        assert!(remaining_methods.contains(&MethodKind::KeyboardInteractive));
        let sent = seen.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["ticket"], serde_json::json!(ticket));
        assert_eq!(sent[0]["osUser"], serde_json::json!("deploy"));
        assert_eq!(sent[0]["target"], serde_json::json!("web"));
        assert_eq!(
            sent[0]["certificate"],
            serde_json::json!(cert.to_openssh().unwrap())
        );

        // An empty answer still reaches the Team Server (it audits it), as
        // a request without a ticket; after three tries the login is over.
        let Kbd::InfoRequest { .. } = c
            .authenticate_keyboard_interactive_start("deploy%web", None)
            .await
            .unwrap()
        else {
            panic!("asked again");
        };
        c.authenticate_keyboard_interactive_respond(vec![String::new()])
            .await
            .unwrap();
        assert!(seen.lock().unwrap()[1].get("ticket").is_none());
        let Kbd::InfoRequest { .. } = c
            .authenticate_keyboard_interactive_start("deploy%web", None)
            .await
            .unwrap()
        else {
            panic!("asked a third time");
        };
        let last = c
            .authenticate_keyboard_interactive_respond(vec![ticket.clone()])
            .await
            .unwrap();
        let Kbd::Failure {
            remaining_methods, ..
        } = last
        else {
            panic!("refused");
        };
        assert!(remaining_methods.is_empty(), "no more tries");
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    /// keyboard-interactive is only the second step: alone it is a refusal,
    /// and the certificate step does not carry over to another user name.
    #[tokio::test]
    async fn keyboard_interactive_without_a_certificate_is_refused() {
        use russh::client::{AuthResult, KeyboardInteractiveAuthResponse as Kbd};
        let (team_server, seen) = fake_team_server().await;
        let (address, shared, ca) = gateway(&team_server).await;
        let mut c = client(address).await;
        let answer = c
            .authenticate_keyboard_interactive_start("deploy%web", None)
            .await
            .unwrap();
        assert!(matches!(answer, Kbd::Failure { .. }), "{answer:?}");
        let refusals = shared.registry.refusals.take();
        assert_eq!(refusals[0].reason, "keyboard-interactive");

        let (key, cert) = user_certificate(&ca);
        let mut c = client(address).await;
        let first = c
            .authenticate_openssh_cert("deploy%web", Arc::new(key), cert)
            .await
            .unwrap();
        assert!(matches!(
            first,
            AuthResult::Failure {
                partial_success: true,
                ..
            }
        ));
        let other = c
            .authenticate_keyboard_interactive_start("root%db", None)
            .await
            .unwrap();
        assert!(matches!(other, Kbd::Failure { .. }), "{other:?}");
        assert!(seen.lock().unwrap().is_empty());
    }
}
