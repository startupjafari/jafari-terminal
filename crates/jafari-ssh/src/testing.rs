//! In-process SSH server for tests on every OS (no Docker on Windows/macOS
//! CI runners). It is a toy: password auth, a PTY "shell" that echoes input
//! line by line and understands `size` and `exit <n>`. Compiled only with the
//! `test-server` feature.
//!
//! [`TestServer::start_team`] makes it a server of a team space: it presents
//! a host certificate and accepts user certificates of one CA, checking
//! principals per OS user like sshd's `AuthorizedPrincipalsFile`.
//! [`TeamPki`] issues the certificates.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::PrivateKey;
use russh::server::{Auth, Msg, Session};
use russh::{Channel, ChannelId};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::ServerKey;

/// Throwaway ed25519 host keys generated for these tests only.
pub const HOST_KEY_1: &str = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\nQyNTUxOQAAACDQPDS/DvKbKWoC4Nb//NkLnNeaySfjwvTSOOQIFxJw4gAAAJgb8myrG/Js\nqwAAAAtzc2gtZWQyNTUxOQAAACDQPDS/DvKbKWoC4Nb//NkLnNeaySfjwvTSOOQIFxJw4g\nAAAEALwXwxFVICtsbITEA+iWFJtVlRCMj1O4ASnew1o9IU5tA8NL8O8pspagLg1v/82Quc\n15rJJ+PC9NI45AgXEnDiAAAAEW5leHVzLXRlc3QtaG9zdC0xAQIDBA==\n-----END OPENSSH PRIVATE KEY-----";
pub const HOST_KEY_2: &str = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\nQyNTUxOQAAACDhB9lx7Kr4cpVWhsAnYcRGGYassn6v8Muvt00NfdZL1wAAAJgU8zcaFPM3\nGgAAAAtzc2gtZWQyNTUxOQAAACDhB9lx7Kr4cpVWhsAnYcRGGYassn6v8Muvt00NfdZL1w\nAAAEDmbcXiM5ugsToJ1Y2z9/iuAuDQyJML5i1/4Hv90/obSuEH2XHsqvhylVaGwCdhxEYZ\nhqyyfq/wy6+3TQ191kvXAAAAEW5leHVzLXRlc3QtaG9zdC0yAQIDBA==\n-----END OPENSSH PRIVATE KEY-----";

/// How a test server behaves as a server of a team space.
#[derive(Clone, Debug, Default)]
pub struct TeamSetup {
    /// OpenSSH host certificate line presented next to the host key.
    pub host_certificate: Option<String>,
    /// OpenSSH public key line of the user CA whose certificates are accepted.
    pub user_ca: Option<String>,
    /// `AuthorizedPrincipalsFile`: OS user → principals that may log in as it.
    pub principals: Vec<(String, Vec<String>)>,
    /// Behave as a team gateway (TD-042): an accepted certificate is only a
    /// partial success, then keyboard-interactive asks for this ticket.
    pub gateway_ticket: Option<String>,
    /// `name` of that request (default: [`crate::GATEWAY_TICKET_PROMPT`]).
    pub gateway_prompt_name: Option<String>,
}

/// Parsed [`TeamSetup`], shared by the connections of one server.
struct TeamAuth {
    user_ca: Option<russh::keys::PublicKey>,
    principals: Vec<(String, Vec<String>)>,
    /// Key ids of the certificates that logged in.
    logins: Mutex<Vec<String>>,
    gateway_ticket: Option<String>,
    gateway_prompt_name: String,
    /// What clients answered to the ticket prompt.
    ticket_answers: Mutex<Vec<String>>,
}

pub struct TestServer {
    pub addr: SocketAddr,
    pub key: ServerKey,
    team: Arc<TeamAuth>,
    accept: JoinHandle<()>,
    /// Per-connection TCP proxies: aborting one cuts that connection.
    conns: Arc<Mutex<Vec<JoinHandle<()>>>>,
    frozen: tokio::sync::watch::Sender<bool>,
}

impl std::fmt::Debug for TestServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TestServer")
            .field("addr", &self.addr)
            .finish()
    }
}

/// Listener tasks of active `tcpip-forward` requests, by port.
type Forwards = Arc<Mutex<Vec<(u32, JoinHandle<()>)>>>;

#[derive(Clone)]
struct Handler {
    password: String,
    size: (u32, u32),
    line: Vec<u8>,
    /// Listeners opened by `tcpip-forward`, by port.
    forwards: Forwards,
    /// Channels running the toy shell; forwarded channels are not echoed.
    shells: std::collections::HashSet<ChannelId>,
    team: Arc<TeamAuth>,
    /// Gateway mode: (user, key id) of the certificate that passed.
    pending: Option<(String, String)>,
}

impl TestServer {
    /// Starts on a free localhost port.
    pub async fn start(host_key_pem: &str, password: &str) -> Self {
        Self::start_on("127.0.0.1:0".parse().expect("addr"), host_key_pem, password).await
    }

    /// Starts on a given address (to "restart" a server on the same port).
    pub async fn start_on(addr: SocketAddr, host_key_pem: &str, password: &str) -> Self {
        Self::start_inner(addr, host_key_pem, password, TeamSetup::default()).await
    }

    /// Starts a server of a team space on a free localhost port.
    pub async fn start_team(host_key_pem: &str, password: &str, team: TeamSetup) -> Self {
        Self::start_inner(
            "127.0.0.1:0".parse().expect("addr"),
            host_key_pem,
            password,
            team,
        )
        .await
    }

    /// Key ids of the user certificates that logged in, in order.
    pub fn certificate_logins(&self) -> Vec<String> {
        self.team.logins.lock().unwrap().clone()
    }

    /// Answers to the gateway ticket prompt, in order.
    pub fn ticket_answers(&self) -> Vec<String> {
        self.team.ticket_answers.lock().unwrap().clone()
    }

    async fn start_inner(
        addr: SocketAddr,
        host_key_pem: &str,
        password: &str,
        team: TeamSetup,
    ) -> Self {
        let key: PrivateKey = russh::keys::decode_secret_key(host_key_pem, None).expect("host key");
        let server_key = ServerKey::from_public_key(key.public_key());
        let certificates = team
            .host_certificate
            .iter()
            .map(|c| russh::keys::Certificate::from_openssh(c).expect("host certificate"))
            .collect();
        let methods: &[russh::MethodKind] = if team.user_ca.is_some() {
            &[russh::MethodKind::Password, russh::MethodKind::PublicKey]
        } else {
            &[russh::MethodKind::Password]
        };
        let team = Arc::new(TeamAuth {
            user_ca: team
                .user_ca
                .as_deref()
                .map(|k| russh::keys::PublicKey::from_openssh(k).expect("user CA")),
            principals: team.principals,
            logins: Mutex::default(),
            gateway_ticket: team.gateway_ticket,
            gateway_prompt_name: team
                .gateway_prompt_name
                .unwrap_or_else(|| crate::GATEWAY_TICKET_PROMPT.to_owned()),
            ticket_answers: Mutex::default(),
        });
        let config = Arc::new(russh::server::Config {
            keys: vec![key],
            certificates,
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::ZERO),
            methods: russh::MethodSet::from(methods),
            ..Default::default()
        });
        let listener = TcpListener::bind(addr).await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let conns: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::default();
        let (frozen, frozen_rx) = tokio::sync::watch::channel(false);
        let password = password.to_owned();
        let accept = tokio::spawn({
            let conns = conns.clone();
            let team = team.clone();
            async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let handler = Handler {
                        password: password.clone(),
                        size: (80, 24),
                        line: Vec::new(),
                        forwards: Arc::default(),
                        shells: Default::default(),
                        team: team.clone(),
                        pending: None,
                    };
                    let config = config.clone();
                    // russh runs the session on its own task; a proxy in front
                    // of it lets tests cut or freeze the network path.
                    let (mut near, far) = tokio::io::duplex(256 * 1024);
                    tokio::spawn(async move {
                        if let Ok(session) = russh::server::run_stream(config, far, handler).await {
                            let _ = session.await;
                        }
                    });
                    let mut frozen = frozen_rx.clone();
                    let task = tokio::spawn(async move {
                        let freeze = tokio::select! {
                            _ = tokio::io::copy_bidirectional(&mut socket, &mut near) => false,
                            _ = frozen.wait_for(|f| *f) => true,
                        };
                        if freeze {
                            // Keep the socket open but silent, like a hung server.
                            std::future::pending::<()>().await;
                        }
                    });
                    conns.lock().unwrap().push(task);
                }
            }
        });
        Self {
            addr,
            key: server_key,
            team,
            accept,
            conns,
            frozen,
        }
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Stops forwarding traffic but keeps sockets open: a frozen server or a
    /// silently dropped network path (only keep-alives can detect it).
    pub fn freeze(&self) {
        let _ = self.frozen.send(true);
    }

    /// Stops listening and drops every connection (simulates a dead server).
    pub fn stop(self) {
        self.accept.abort();
        for c in self.conns.lock().unwrap().drain(..) {
            c.abort();
        }
    }
}

impl russh::server::Handler for Handler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if password == self.password {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    /// What sshd does with `TrustedUserCAKeys` + `AuthorizedPrincipalsFile`:
    /// a user certificate of the team's CA, in date, carrying a principal
    /// allowed for this OS user. (russh has already verified that the client
    /// holds the certified key.)
    async fn auth_openssh_certificate(
        &mut self,
        user: &str,
        certificate: &russh::keys::Certificate,
    ) -> Result<Auth, Self::Error> {
        use russh::keys::ssh_key::certificate::CertType;
        let Some(ca) = &self.team.user_ca else {
            return Ok(Auth::reject());
        };
        let fp = ca.fingerprint(russh::keys::HashAlg::Sha256);
        let allowed = self
            .team
            .principals
            .iter()
            .find(|(u, _)| u == user)
            .map(|(_, p)| p.as_slice())
            .unwrap_or_default();
        let ok = certificate.cert_type() == CertType::User
            && certificate.validate([&fp]).is_ok()
            && certificate
                .valid_principals()
                .iter()
                .any(|p| allowed.contains(p));
        if ok && self.team.gateway_ticket.is_some() {
            self.pending = Some((user.to_owned(), certificate.key_id().to_owned()));
            return Ok(Auth::Reject {
                proceed_with_methods: Some(russh::MethodSet::from(
                    &[russh::MethodKind::KeyboardInteractive][..],
                )),
                partial_success: true,
            });
        }
        if ok {
            self.team
                .logins
                .lock()
                .unwrap()
                .push(certificate.key_id().to_owned());
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    /// Gateway mode only: the ticket after the certificate.
    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        let Some((cert_user, key_id)) = self.pending.clone().filter(|(u, _)| u == user) else {
            return Ok(Auth::reject());
        };
        let Some(mut response) = response else {
            return Ok(Auth::Partial {
                name: self.team.gateway_prompt_name.clone().into(),
                instructions: "".into(),
                prompts: vec![(format!("Connection ticket for {cert_user}: ").into(), false)]
                    .into(),
            });
        };
        let answer = response
            .next()
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        self.team
            .ticket_answers
            .lock()
            .unwrap()
            .push(answer.clone());
        if self.team.gateway_ticket.as_deref() == Some(answer.as_str()) {
            self.team.logins.lock().unwrap().push(key_id);
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.size = (cols, rows);
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.shells.insert(channel);
        session.channel_success(channel)?;
        session.data(channel, b"jafari-terminal-test-shell\r\n$ ".to_vec())?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.size = (cols, rows);
        session.channel_success(channel)?;
        Ok(())
    }

    /// Local forwards / SOCKS: connect where the client asked and pipe.
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _orig: &str,
        _orig_port: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        match tokio::net::TcpStream::connect(format!("{host}:{port}")).await {
            Ok(mut tcp) => {
                reply.accept().await;
                tokio::spawn(async move {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
                });
            }
            Err(_) => reply.reject(russh::ChannelOpenFailure::ConnectFailed).await,
        }
        Ok(())
    }

    /// Remote forwards: listen and open forwarded-tcpip channels back.
    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Ok(listener) = tokio::net::TcpListener::bind(format!("{address}:{port}")).await else {
            return Ok(false);
        };
        let bound = listener
            .local_addr()
            .map(|a| u32::from(a.port()))
            .unwrap_or(*port);
        *port = bound;
        let handle = session.handle();
        let address = address.to_owned();
        let task = tokio::spawn(async move {
            while let Ok((mut tcp, peer)) = listener.accept().await {
                let handle = handle.clone();
                let address = address.clone();
                tokio::spawn(async move {
                    if let Ok(ch) = handle
                        .channel_open_forwarded_tcpip(
                            address,
                            bound,
                            peer.ip().to_string(),
                            u32::from(peer.port()),
                        )
                        .await
                    {
                        let mut stream = ch.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
                    }
                });
            }
        });
        self.forwards.lock().unwrap().push((bound, task));
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.forwards.lock().unwrap().retain(|(p, t)| {
            if *p == port {
                t.abort();
                false
            } else {
                true
            }
        });
        Ok(true)
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if !self.shells.contains(&channel) {
            return Ok(());
        }
        // Echo like a tty in canonical mode, then act on complete lines.
        session.data(channel, data.to_vec())?;
        for &b in data {
            if b != b'\r' && b != b'\n' {
                self.line.push(b);
                continue;
            }
            let line = String::from_utf8_lossy(&std::mem::take(&mut self.line)).into_owned();
            let line = line.trim();
            if line == "size" {
                session.data(
                    channel,
                    format!("\r\nSIZE:{}x{}\r\n$ ", self.size.0, self.size.1).into_bytes(),
                )?;
            } else if let Some(code) = line.strip_prefix("exit") {
                let code = code.trim().parse().unwrap_or(0);
                session.exit_status_request(channel, code)?;
                session.eof(channel)?;
                session.close(channel)?;
            } else if !line.is_empty() {
                session.data(channel, format!("\r\nOUT:{line}\r\n$ ").into_bytes())?;
            }
        }
        Ok(())
    }
}

/// A team space's two authorities (TD-004) for tests: issues the host and
/// user certificates a Team Server would.
pub struct TeamPki {
    pub user_ca: jafari_team_ca::FileSigner,
    pub host_ca: jafari_team_ca::FileSigner,
}

impl std::fmt::Debug for TeamPki {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TeamPki")
    }
}

impl Default for TeamPki {
    fn default() -> Self {
        Self::new()
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl TeamPki {
    pub fn new() -> Self {
        Self {
            user_ca: jafari_team_ca::FileSigner::generate("test user CA").expect("user CA"),
            host_ca: jafari_team_ca::FileSigner::generate("test host CA").expect("host CA"),
        }
    }

    /// OpenSSH public key line of the host CA (what `Trust::host_cas` holds).
    pub fn host_ca_line(&self) -> String {
        use jafari_team_ca::CaSigner;
        self.host_ca.public_key().to_openssh().expect("host CA key")
    }

    pub fn user_ca_line(&self) -> String {
        use jafari_team_ca::CaSigner;
        self.user_ca.public_key().to_openssh().expect("user CA key")
    }

    /// Host certificate for `host_key_pem`, valid from `now` for `ttl_secs`.
    pub fn host_certificate_at(
        &self,
        host_key_pem: &str,
        hostnames: &[&str],
        now: u64,
        ttl_secs: u64,
    ) -> String {
        let key: PrivateKey = russh::keys::decode_secret_key(host_key_pem, None).expect("host key");
        let names: Vec<String> = hostnames.iter().map(|h| (*h).to_owned()).collect();
        jafari_team_ca::issue_host_certificate(
            &self.host_ca,
            key.public_key(),
            1,
            &names,
            now,
            ttl_secs,
        )
        .expect("host certificate")
        .to_openssh()
        .expect("host certificate text")
    }

    /// Host certificate valid now, for a day.
    pub fn host_certificate(&self, host_key_pem: &str, hostnames: &[&str]) -> String {
        self.host_certificate_at(host_key_pem, hostnames, unix_now(), 86_400)
    }

    /// User certificate for a device public key (OpenSSH line), issued at
    /// `now` for `ttl_secs` (15 min ..= 12 h, as the CA enforces).
    pub fn user_certificate_at(
        &self,
        device_public_key: &str,
        serial: u64,
        principals: &[&str],
        now: u64,
        ttl_secs: u64,
    ) -> String {
        let key = russh::keys::PublicKey::from_openssh(device_public_key).expect("device key");
        jafari_team_ca::issue_user_certificate(
            &self.user_ca,
            &key,
            &jafari_team_ca::UserCertRequest {
                serial,
                key_id: jafari_team_ca::key_id("alice", "acme", "laptop-1", serial),
                principals: principals.iter().map(|p| (*p).to_owned()).collect(),
                now,
                ttl_secs,
                permit_pty: true,
                permit_port_forwarding: true,
                permit_agent_forwarding: false,
                source_addresses: vec![],
            },
        )
        .expect("user certificate")
        .to_openssh()
        .expect("user certificate text")
    }

    /// User certificate valid now, for an hour.
    pub fn user_certificate(
        &self,
        device_public_key: &str,
        serial: u64,
        principals: &[&str],
    ) -> String {
        self.user_certificate_at(device_public_key, serial, principals, unix_now(), 3600)
    }
}

/// A fresh device key: (OpenSSH private key, OpenSSH public key line).
pub fn device_key() -> (String, String) {
    let key = jafari_team_ca::generate_ed25519("test device").expect("device key");
    (
        key.to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .expect("device key text")
            .to_string(),
        key.public_key().to_openssh().expect("device public key"),
    )
}
