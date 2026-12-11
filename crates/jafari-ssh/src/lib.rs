//! SSH engine of Jafari Terminal Connect on `russh` (ADR-0002).
//!
//! * Host keys are **always** verified by a [`HostKeyVerifier`] supplied by
//!   the core (ADR-0003); there is no "accept anything" mode.
//! * Authentication: password (with keyboard-interactive fallback), private
//!   key file (passphrase on demand), ssh-agent, and — for servers of a team
//!   space — a short-lived OpenSSH certificate on the device key
//!   ([`Auth::TeamCertificate`]).
//! * A team target is trusted by host certificate only (signed by a host CA
//!   of the space, docs/teams/ARCHITECTURE.md §3.2): a plain host key or a
//!   certificate from anyone else is refused, with no "trust it?" question.
//! * One interactive PTY shell per connection; optional single jump host,
//!   whose key is verified independently.
//! * Every failure maps to a stable code ([`SshError::code`]).

#![forbid(unsafe_code)]

use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_security::SecretString;
use russh::client::{self, Handle, Msg};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Disconnect};
use serde::Serialize;
use tokio::net::TcpStream;
use ts_rs::TS;

pub mod known_hosts;
pub mod probe;
#[cfg(feature = "test-server")]
pub mod testing;

/// A host key presented by a server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServerKey {
    pub algorithm: String,
    /// `<type> <base64>` (OpenSSH public key, no comment).
    pub public_key: String,
    /// `SHA256:<base64>`, as printed by `ssh-keygen -lf`.
    pub fingerprint: String,
}

impl ServerKey {
    pub fn from_public_key(key: &PublicKey) -> Self {
        let mut key = key.clone();
        key.set_comment("");
        Self {
            algorithm: key.algorithm().as_str().to_owned(),
            public_key: key.to_openssh().unwrap_or_default().trim().to_owned(),
            fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
        }
    }
}

// ── st5: authorized_keys fingerprints ──
/// `SHA256:<base64>` of an OpenSSH public key given as its base64 blob (the
/// second field of an `authorized_keys` line), as `ssh-keygen -lf` prints
/// it; `None` when the blob is not a public key.
pub fn public_key_fingerprint(b64: &str) -> Option<String> {
    russh::keys::parse_public_key_base64(b64)
        .ok()
        .map(|k| k.fingerprint(HashAlg::Sha256).to_string())
}
// ── end st5 ──

/// Whether an OpenSSH certificate line was signed by one of `ca_lines`
/// (OpenSSH public key lines); `None` when the certificate does not parse.
/// A team client asks for a new certificate when the authority of the one
/// in hand is no longer trusted (rotated out, or retired after a leak).
pub fn certificate_signed_by_any(certificate: &str, ca_lines: &[String]) -> Option<bool> {
    let cert = russh::keys::Certificate::from_openssh(certificate.trim()).ok()?;
    Some(ca_lines.iter().any(|line| {
        PublicKey::from_openssh(line.trim()).is_ok_and(|ca| ca.key_data() == cert.signature_key())
    }))
}

/// The core's decision about a presented key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "verdict", rename_all = "camelCase")]
#[ts(export)]
pub enum Verification {
    Trusted,
    Unknown,
    #[serde(rename_all = "camelCase")]
    UnknownAlgorithm {
        known_fingerprints: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Changed {
        expected_fingerprint: String,
    },
}

/// Supplied by the core: looks the key up in the known-hosts store.
pub trait HostKeyVerifier: Send + Sync {
    fn verify(&self, host: &str, port: u16, key: &ServerKey) -> Verification;
}

/// Details of a rejected host key, for the trust dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HostKeyProblem {
    pub host: String,
    pub port: u16,
    pub key: ServerKey,
    pub verification: Verification,
    /// The rejected host is the jump host, not the final target.
    pub via_jump: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("cannot resolve host {0}")]
    Dns(String),
    #[error("connection refused by {0}")]
    Refused(String),
    #[error("{0} is unreachable")]
    Unreachable(String),
    #[error("timed out after {0:?}")]
    Timeout(Duration),
    #[error("host key of {}:{} is not trusted", .0.host, .0.port)]
    HostKey(Box<HostKeyProblem>),
    #[error("authentication failed for {user}")]
    AuthFailed {
        user: String,
        remaining: Vec<String>,
    },
    #[error("a password is required")]
    PasswordRequired,
    #[error("the private key is encrypted: a passphrase is required")]
    PassphraseRequired,
    #[error("wrong passphrase or damaged private key")]
    WrongPassphrase,
    #[error("cannot read private key {path}: {reason}")]
    KeyUnreadable { path: String, reason: String },
    #[error("ssh-agent is not available: {0}")]
    AgentUnavailable(String),
    #[error("SSH channel refused: {0}")]
    Channel(String),
    #[error("connection lost")]
    Disconnected,
    #[error("SSH protocol error: {0}")]
    Protocol(String),
    /// A server of a team space did not prove itself with a host certificate
    /// of the space (threat T9). Never answered with a trust prompt.
    #[error("{host}:{port} is not trusted as a team server: {reason}")]
    TeamHost {
        host: String,
        port: u16,
        reason: TeamHostReason,
    },
    /// The device key or the user certificate handed to the engine is unusable.
    #[error("team credentials are unusable: {0}")]
    TeamCredential(String),
    /// The team gateway accepted the certificate but not the one-time
    /// connection ticket (or none was there to give it).
    #[error("the team gateway did not accept the connection ticket: {0}")]
    GatewayTicket(String),
    /// The failure happened on the jump host, not the target.
    #[error("jump host: {0}")]
    Jump(Box<SshError>),
}

/// Why a team server's host identity was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamHostReason {
    /// The server presented a plain host key, not a certificate.
    NoCertificate,
    /// The certificate is not of type "host".
    NotHostCertificate,
    /// Signed by an authority that is not a host CA of the space.
    UnknownAuthority,
    /// Not valid yet or already expired.
    Expired,
    /// Issued for other host names than the one dialled.
    WrongHost,
    /// The signature does not verify.
    BadSignature,
}

impl std::fmt::Display for TeamHostReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::NoCertificate => "it presented a plain host key instead of a host certificate",
            Self::NotHostCertificate => "its certificate is not a host certificate",
            Self::UnknownAuthority => {
                "its host certificate is not signed by a host authority of the team"
            }
            Self::Expired => "its host certificate is expired or not valid yet",
            Self::WrongHost => "its host certificate was issued for another host name",
            Self::BadSignature => "the signature of its host certificate does not verify",
        })
    }
}

impl SshError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Dns(_) => "ssh.dns",
            Self::Refused(_) => "ssh.refused",
            Self::Unreachable(_) => "ssh.unreachable",
            Self::Timeout(_) => "ssh.timeout",
            Self::HostKey(p) => match p.verification {
                Verification::Changed { .. } => "ssh.hostkey_changed",
                _ => "ssh.hostkey_unknown",
            },
            Self::AuthFailed { .. } => "ssh.auth_failed",
            Self::PasswordRequired => "ssh.password_required",
            Self::PassphraseRequired => "ssh.passphrase_required",
            Self::WrongPassphrase => "ssh.wrong_passphrase",
            Self::KeyUnreadable { .. } => "ssh.key_unreadable",
            Self::AgentUnavailable(_) => "ssh.agent_unavailable",
            Self::Channel(_) => "ssh.channel_failed",
            Self::Disconnected => "ssh.disconnected",
            Self::Protocol(_) => "ssh.protocol",
            Self::TeamHost { .. } => "ssh.team_host_untrusted",
            Self::TeamCredential(_) => "ssh.team_credential_invalid",
            Self::GatewayTicket(_) => "ssh.gateway_ticket_refused",
            Self::Jump(inner) => inner.code(),
        }
    }

    /// The error comes from the jump host hop.
    pub fn via_jump(&self) -> bool {
        match self {
            Self::Jump(_) => true,
            Self::HostKey(p) => p.via_jump,
            _ => false,
        }
    }

    /// The error itself, without the jump-host wrapper.
    pub fn root(&self) -> &SshError {
        match self {
            Self::Jump(inner) => inner.root(),
            other => other,
        }
    }

    fn jump(e: SshError) -> SshError {
        match e {
            // Already tagged with via_jump.
            Self::HostKey(_) | Self::Jump(_) => e,
            other => Self::Jump(Box::new(other)),
        }
    }

    /// Worth retrying automatically (network trouble), as opposed to a
    /// decision the user must make (credentials, host key).
    pub fn is_transient(&self) -> bool {
        matches!(
            self.root(),
            Self::Refused(_)
                | Self::Unreachable(_)
                | Self::Timeout(_)
                | Self::Disconnected
                | Self::Dns(_)
        )
    }
}

pub type SshResult<T> = Result<T, SshError>;

#[derive(Clone, Debug)]
pub enum Auth {
    Password(Option<SecretString>),
    Key {
        path: PathBuf,
        passphrase: Option<SecretString>,
    },
    Agent,
    /// A server of a team space: the device key with the user certificate
    /// the Team Server issued for it. The host is verified against
    /// `host_cas` by certificate — the known-hosts store is not consulted.
    TeamCertificate {
        /// OpenSSH private key of the device (from the OS keychain).
        device_key: SecretString,
        /// OpenSSH certificate line (`ssh-ed25519-cert-v01@openssh.com …`).
        certificate: String,
        /// OpenSSH public key lines of the space's host CAs.
        host_cas: Vec<String>,
        /// Through a team gateway (TD-042): the one-time connection ticket
        /// the Team Server issued for this connection. Sent only as the
        /// answer to the gateway's own prompt ([`GATEWAY_TICKET_PROMPT`])
        /// after the certificate was accepted as the first step.
        gateway_ticket: Option<SecretString>,
    },
}

/// `name` of a team gateway's keyboard-interactive request for the
/// connection ticket (`jafari_team_proto::gateway::TICKET_PROMPT_NAME`).
pub const GATEWAY_TICKET_PROMPT: &str = "jafari-gateway-ticket";

impl Auth {
    /// Host CAs of a team target; `None` for a personal target.
    fn team_host_cas(&self) -> Option<SshResult<Vec<PublicKey>>> {
        let Self::TeamCertificate { host_cas, .. } = self else {
            return None;
        };
        Some(
            host_cas
                .iter()
                .map(|line| {
                    PublicKey::from_openssh(line.trim())
                        .map_err(|e| SshError::TeamCredential(format!("host authority key: {e}")))
                })
                .collect(),
        )
    }
}

#[derive(Clone, Debug)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: Auth,
}

#[derive(Clone, Debug)]
pub struct Options {
    /// Bounds DNS + TCP connect, and separately the SSH handshake + auth.
    pub connect_timeout: Duration,
    pub keepalive_interval: Option<Duration>,
    pub keepalive_max: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(15),
            keepalive_interval: Some(Duration::from_secs(30)),
            keepalive_max: 3,
        }
    }
}

#[derive(Clone, Debug)]
pub struct PtyRequest {
    pub term: String,
    pub cols: u16,
    pub rows: u16,
}

/// Host-key algorithms we accept: russh defaults without `ssh-rsa`
/// (SHA-1 signatures), per ADR-0002. Compression is never negotiated
/// (threat model T15): russh's default list would accept zlib.
fn preferred(team: bool) -> russh::Preferred {
    russh::Preferred {
        // Host certificates are asked for only from servers of a team space;
        // a personal target never negotiates one (ADR-0003).
        host_key_certificates: if team {
            Cow::Borrowed(&[Algorithm::Ed25519])
        } else {
            Cow::Borrowed(&[])
        },
        key: Cow::Borrowed(&[
            Algorithm::Ed25519,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP384,
            },
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP521,
            },
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha512),
            },
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha256),
            },
        ]),
        compression: Cow::Borrowed(&[russh::compression::NONE]),
        ..russh::Preferred::DEFAULT
    }
}

fn config(opts: &Options, team: bool) -> Arc<client::Config> {
    Arc::new(client::Config {
        keepalive_interval: opts.keepalive_interval,
        keepalive_max: opts.keepalive_max,
        preferred: preferred(team),
        // Bounded per-channel queue: when the UI stops acknowledging output,
        // the session task stops reading the socket → TCP backpressure.
        channel_buffer_size: 64,
        nodelay: true,
        ..Default::default()
    })
}

/// A connection the server opened back to us for a remote forward.
pub struct ForwardedChannel {
    pub stream: russh::ChannelStream<Msg>,
    pub connected_address: String,
    pub connected_port: u32,
    pub originator: String,
}

impl std::fmt::Debug for ForwardedChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForwardedChannel")
            .field("connected_port", &self.connected_port)
            .finish_non_exhaustive()
    }
}

pub type ForwardedRx = tokio::sync::mpsc::UnboundedReceiver<ForwardedChannel>;
type ForwardedTx = tokio::sync::mpsc::UnboundedSender<ForwardedChannel>;

/// russh handler: delegates the host key decision to the core.
struct Client {
    host: String,
    port: u16,
    via_jump: bool,
    verifier: Arc<dyn HostKeyVerifier>,
    rejected: Arc<Mutex<Option<HostKeyProblem>>>,
    /// Host CAs of the team space when this is a team target.
    team_cas: Option<Vec<PublicKey>>,
    team_rejected: Arc<Mutex<Option<TeamHostReason>>>,
    /// Only set when the caller asked for remote forwarding.
    forwarded: Option<ForwardedTx>,
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Decides about the host identity of a team server. The verdict is
/// [`jafari_team_ca::host_certificate_trusted`]; the rest only names the
/// reason for the error message.
fn team_host_verdict(
    key: &russh::keys::PublicKeyOrCertificate,
    cas: &[PublicKey],
    host: &str,
    now: u64,
) -> Result<(), TeamHostReason> {
    use russh::keys::ssh_key::certificate::CertType;
    let russh::keys::PublicKeyOrCertificate::Certificate(cert) = key else {
        return Err(TeamHostReason::NoCertificate);
    };
    if jafari_team_ca::host_certificate_trusted(cert, cas, host, now) {
        return Ok(());
    }
    if cert.cert_type() != CertType::Host {
        return Err(TeamHostReason::NotHostCertificate);
    }
    let fps: Vec<_> = cas.iter().map(|k| k.fingerprint(HashAlg::Sha256)).collect();
    let signer = cert.signature_key().fingerprint(HashAlg::Sha256);
    if !fps.contains(&signer) {
        return Err(TeamHostReason::UnknownAuthority);
    }
    if now < cert.valid_after() || now >= cert.valid_before() {
        return Err(TeamHostReason::Expired);
    }
    if cert.validate_at(now, fps.iter()).is_err() {
        return Err(TeamHostReason::BadSignature);
    }
    Err(TeamHostReason::WrongHost)
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // A team target: the host certificate decides, nothing else. No
        // known-hosts lookup, nothing parked for a trust dialog (T9).
        if let Some(cas) = &self.team_cas {
            return Ok(match team_host_verdict(key, cas, &self.host, unix_now()) {
                Ok(()) => true,
                Err(reason) => {
                    tracing::warn!(host = %self.host, port = self.port, ?reason, "team host refused");
                    *self.team_rejected.lock().unwrap_or_else(|p| p.into_inner()) = Some(reason);
                    false
                }
            });
        }
        // Personal targets never trust a host certificate (ADR-0003); they
        // do not ask for one either (`preferred`).
        let russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        let presented = ServerKey::from_public_key(key);
        let verification = self.verifier.verify(&self.host, self.port, &presented);
        if verification == Verification::Trusted {
            return Ok(true);
        }
        tracing::warn!(host = %self.host, port = self.port, fp = %presented.fingerprint, ?verification, "host key rejected");
        *self.rejected.lock().unwrap_or_else(|p| p.into_inner()) = Some(HostKeyProblem {
            host: self.host.clone(),
            port: self.port,
            key: presented,
            verification,
            via_jump: self.via_jump,
        });
        Ok(false)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        originator_address: &str,
        originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Accept only when we requested a forward; otherwise refuse.
        match &self.forwarded {
            Some(tx) if !tx.is_closed() => {
                reply.accept().await;
                let _ = tx.send(ForwardedChannel {
                    stream: channel.into_stream(),
                    connected_address: connected_address.to_owned(),
                    connected_port,
                    originator: format!("{originator_address}:{originator_port}"),
                });
            }
            _ => {
                reply
                    .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                    .await
            }
        }
        Ok(())
    }
}

/// An authenticated connection (optionally through a jump host).
pub struct Connection {
    handle: Handle<Client>,
    /// Keeps the jump connection alive for as long as the target lives.
    jump: Option<Handle<Client>>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("via_jump", &self.jump.is_some())
            .finish()
    }
}

fn classify_io(addr: &str, e: &std::io::Error) -> SshError {
    use std::io::ErrorKind as K;
    match e.kind() {
        K::ConnectionRefused => SshError::Refused(addr.into()),
        K::HostUnreachable | K::NetworkUnreachable | K::AddrNotAvailable => {
            SshError::Unreachable(addr.into())
        }
        K::TimedOut => SshError::Timeout(Duration::ZERO),
        // The peer (or a firewall in between) cut an established connection:
        // a drop, not an unreachable host.
        K::ConnectionReset | K::ConnectionAborted | K::BrokenPipe | K::UnexpectedEof => {
            SshError::Disconnected
        }
        _ => {
            let msg = e.to_string();
            if msg.contains("lookup")
                || msg.contains("resolve")
                || msg.contains("resolution")
                || msg.contains("No such host")
                || msg.contains("Name or service not known")
                || msg.contains("nodename nor servname")
            {
                SshError::Dns(addr.into())
            } else {
                SshError::Unreachable(format!("{addr} ({msg})"))
            }
        }
    }
}

fn map_russh(e: russh::Error) -> SshError {
    match e {
        russh::Error::Disconnect
        | russh::Error::HUP
        | russh::Error::KeepaliveTimeout
        | russh::Error::SendError => SshError::Disconnected,
        russh::Error::ConnectionTimeout | russh::Error::InactivityTimeout => {
            SshError::Timeout(Duration::ZERO)
        }
        russh::Error::IO(io) => classify_io("server", &io),
        other => SshError::Protocol(other.to_string()),
    }
}

/// The jump host could not open the hop to the target: say which way it failed.
fn jump_hop_error(host: &str, port: u16, e: russh::Error) -> SshError {
    use russh::ChannelOpenFailure as F;
    match e {
        // The bastion is up but cannot connect onwards: like an unreachable
        // target (worth retrying), not a jump-host problem.
        russh::Error::ChannelOpenFailure(F::ConnectFailed) => {
            SshError::Unreachable(format!("{host}:{port} (via the jump host)"))
        }
        russh::Error::ChannelOpenFailure(F::AdministrativelyProhibited) => {
            SshError::Channel(format!(
                "the jump host does not allow forwarding to {host}:{port} (AllowTcpForwarding)"
            ))
        }
        russh::Error::ChannelOpenFailure(other) => SshError::Channel(format!(
            "the jump host cannot reach {host}:{port}: {other:?}"
        )),
        other => SshError::jump(map_russh(other)),
    }
}

#[allow(clippy::too_many_arguments)]
async fn handshake<S>(
    stream: S,
    host: &str,
    port: u16,
    via_jump: bool,
    opts: &Options,
    verifier: Arc<dyn HostKeyVerifier>,
    forwarded: Option<ForwardedTx>,
    auth: &Auth,
) -> SshResult<Handle<Client>>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let team_cas = auth.team_host_cas().transpose()?;
    if team_cas.as_ref().is_some_and(Vec::is_empty) {
        return Err(SshError::TeamCredential(
            "the team space has no host authority".into(),
        ));
    }
    let team = team_cas.is_some();
    let rejected = Arc::new(Mutex::new(None));
    let team_rejected = Arc::new(Mutex::new(None));
    let handler = Client {
        host: host.into(),
        port,
        via_jump,
        verifier,
        rejected: rejected.clone(),
        team_cas,
        team_rejected: team_rejected.clone(),
        forwarded,
    };
    let result = tokio::time::timeout(
        opts.connect_timeout,
        client::connect_stream(config(opts, team), stream, handler),
    )
    .await;
    let rejected = rejected.lock().unwrap_or_else(|p| p.into_inner()).take();
    let team_rejected = team_rejected
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
    match result {
        Err(_) => Err(SshError::Timeout(opts.connect_timeout)),
        Ok(Ok(h)) => Ok(h),
        Ok(Err(e)) => match (rejected, team_rejected) {
            (Some(problem), _) => Err(SshError::HostKey(Box::new(problem))),
            (None, Some(reason)) => Err(SshError::TeamHost {
                host: host.into(),
                port,
                reason,
            }),
            (None, None) => Err(map_russh(e)),
        },
    }
}

async fn tcp(host: &str, port: u16, timeout: Duration) -> SshResult<TcpStream> {
    let addr = format!("{host}:{port}");
    let target = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        addr.clone()
    };
    match tokio::time::timeout(timeout, TcpStream::connect(target)).await {
        Err(_) => Err(SshError::Timeout(timeout)),
        Ok(Err(e)) => Err(match classify_io(&addr, &e) {
            SshError::Timeout(_) => SshError::Timeout(timeout),
            other => other,
        }),
        Ok(Ok(s)) => {
            let _ = s.set_nodelay(true);
            Ok(s)
        }
    }
}

async fn authenticate(handle: &mut Handle<Client>, target: &Target) -> SshResult<()> {
    let user = target.username.clone();
    let failed = |remaining: &russh::MethodSet| SshError::AuthFailed {
        user: user.clone(),
        remaining: remaining
            .iter()
            .map(|m| String::from(<&str>::from(m)))
            .collect(),
    };
    match &target.auth {
        Auth::Password(None) => Err(SshError::PasswordRequired),
        Auth::Password(Some(password)) => {
            let r = handle
                .authenticate_password(&user, password.expose())
                .await
                .map_err(map_russh)?;
            match r {
                russh::client::AuthResult::Success => Ok(()),
                russh::client::AuthResult::Failure {
                    remaining_methods, ..
                } => {
                    if remaining_methods.contains(&russh::MethodKind::KeyboardInteractive) {
                        keyboard_interactive(handle, &user, password).await?;
                        return Ok(());
                    }
                    Err(failed(&remaining_methods))
                }
            }
        }
        Auth::Key { path, passphrase } => {
            let key = match russh::keys::load_secret_key(
                path,
                passphrase.as_ref().map(SecretString::expose),
            ) {
                Ok(k) => k,
                Err(russh::keys::Error::KeyIsEncrypted) => {
                    return Err(SshError::PassphraseRequired);
                }
                Err(russh::keys::Error::IO(e)) => {
                    return Err(SshError::KeyUnreadable {
                        path: path.display().to_string(),
                        reason: e.to_string(),
                    });
                }
                Err(e) if passphrase.is_some() => {
                    tracing::debug!(error = %e, "private key did not decrypt");
                    return Err(SshError::WrongPassphrase);
                }
                Err(e) => {
                    return Err(SshError::KeyUnreadable {
                        path: path.display().to_string(),
                        reason: e.to_string(),
                    });
                }
            };
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(map_russh)?
                .flatten();
            let r = handle
                .authenticate_publickey(&user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(map_russh)?;
            match r {
                russh::client::AuthResult::Success => Ok(()),
                russh::client::AuthResult::Failure {
                    remaining_methods, ..
                } => Err(failed(&remaining_methods)),
            }
        }
        Auth::Agent => {
            let mut agent = connect_agent().await?;
            let ids = agent
                .request_identities()
                .await
                .map_err(|e| SshError::AgentUnavailable(e.to_string()))?;
            if ids.is_empty() {
                return Err(SshError::AgentUnavailable("the agent holds no keys".into()));
            }
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(map_russh)?
                .flatten();
            let mut remaining = russh::MethodSet::empty();
            for id in ids {
                let key = id.public_key().into_owned();
                match handle
                    .authenticate_publickey_with(&user, key, hash, &mut agent)
                    .await
                    .map_err(|e| SshError::AgentUnavailable(e.to_string()))?
                {
                    russh::client::AuthResult::Success => return Ok(()),
                    russh::client::AuthResult::Failure {
                        remaining_methods, ..
                    } => remaining = remaining_methods,
                }
            }
            Err(failed(&remaining))
        }
        Auth::TeamCertificate {
            device_key,
            certificate,
            gateway_ticket,
            ..
        } => {
            let key = russh::keys::PrivateKey::from_openssh(device_key.expose())
                .map_err(|e| SshError::TeamCredential(format!("device key: {e}")))?;
            let cert = russh::keys::Certificate::from_openssh(certificate.trim())
                .map_err(|e| SshError::TeamCredential(format!("certificate: {e}")))?;
            if cert.public_key() != key.public_key().key_data() {
                return Err(SshError::TeamCredential(
                    "the certificate was issued for another device key".into(),
                ));
            }
            let r = handle
                .authenticate_openssh_cert(&user, Arc::new(key), cert)
                .await
                .map_err(map_russh)?;
            match (r, gateway_ticket) {
                (russh::client::AuthResult::Success, _) => Ok(()),
                // A team gateway: the certificate was the first step, the
                // ticket is the second (TD-042).
                (
                    russh::client::AuthResult::Failure {
                        remaining_methods,
                        partial_success: true,
                    },
                    Some(ticket),
                ) if remaining_methods.contains(&russh::MethodKind::KeyboardInteractive) => {
                    gateway_ticket_answer(handle, &user, ticket).await
                }
                (
                    russh::client::AuthResult::Failure {
                        remaining_methods, ..
                    },
                    _,
                ) => Err(failed(&remaining_methods)),
            }
        }
    }
}

/// Answers a team gateway's ticket prompt with the ticket — and nothing
/// else: a request under another name, or with other than one prompt, gets
/// no answer (the ticket goes to the gateway's own question only).
async fn gateway_ticket_answer(
    handle: &mut Handle<Client>,
    user: &str,
    ticket: &SecretString,
) -> SshResult<()> {
    use russh::client::KeyboardInteractiveAuthResponse as R;
    let resp = handle
        .authenticate_keyboard_interactive_start(user, None)
        .await
        .map_err(map_russh)?;
    let refused = |why: &str| SshError::GatewayTicket(why.to_owned());
    let resp = match resp {
        R::Success => return Ok(()),
        R::Failure { .. } => return Err(refused("the gateway did not ask for the ticket")),
        R::InfoRequest { name, prompts, .. } => {
            if name != GATEWAY_TICKET_PROMPT || prompts.len() != 1 {
                return Err(refused(
                    "the gateway asked something other than the connection ticket",
                ));
            }
            handle
                .authenticate_keyboard_interactive_respond(vec![ticket.expose().to_owned()])
                .await
                .map_err(map_russh)?
        }
    };
    match resp {
        R::Success => Ok(()),
        _ => Err(refused(
            "refused by the Team Server (expired, already used or not for this connection)",
        )),
    }
}

/// Servers that only offer keyboard-interactive (PAM) still ask for the
/// password: answer non-echo prompts with it, at most a few rounds.
async fn keyboard_interactive(
    handle: &mut Handle<Client>,
    user: &str,
    password: &SecretString,
) -> SshResult<()> {
    use russh::client::KeyboardInteractiveAuthResponse as R;
    let mut resp = handle
        .authenticate_keyboard_interactive_start(user, None)
        .await
        .map_err(map_russh)?;
    for _ in 0..4 {
        match resp {
            R::Success => return Ok(()),
            R::Failure {
                remaining_methods, ..
            } => {
                return Err(SshError::AuthFailed {
                    user: user.into(),
                    remaining: remaining_methods
                        .iter()
                        .map(|m| String::from(<&str>::from(m)))
                        .collect(),
                });
            }
            R::InfoRequest { prompts, .. } => {
                let answers = prompts
                    .iter()
                    .map(|p| {
                        if p.echo {
                            String::new()
                        } else {
                            password.expose().to_owned()
                        }
                    })
                    .collect();
                resp = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(map_russh)?;
            }
        }
    }
    Err(SshError::AuthFailed {
        user: user.into(),
        remaining: vec![],
    })
}

#[cfg(unix)]
async fn connect_agent()
-> SshResult<russh::keys::agent::client::AgentClient<tokio::net::UnixStream>> {
    russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| SshError::AgentUnavailable(format!("SSH_AUTH_SOCK: {e}")))
}

#[cfg(windows)]
async fn connect_agent() -> SshResult<
    russh::keys::agent::client::AgentClient<tokio::net::windows::named_pipe::NamedPipeClient>,
> {
    russh::keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
        .await
        .map_err(|e| SshError::AgentUnavailable(format!("OpenSSH agent pipe: {e}")))
}

impl Connection {
    /// TCP → handshake (host key verified) → auth, optionally via `jump`.
    pub async fn open(
        target: &Target,
        jump: Option<&Target>,
        opts: &Options,
        verifier: Arc<dyn HostKeyVerifier>,
    ) -> SshResult<Self> {
        Self::open_inner(target, jump, opts, verifier, None).await
    }

    /// Like [`Connection::open`], and accepts channels for remote forwards.
    pub async fn open_with_forwarding(
        target: &Target,
        jump: Option<&Target>,
        opts: &Options,
        verifier: Arc<dyn HostKeyVerifier>,
    ) -> SshResult<(Self, ForwardedRx)> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        Ok((
            Self::open_inner(target, jump, opts, verifier, Some(tx)).await?,
            rx,
        ))
    }

    async fn open_inner(
        target: &Target,
        jump: Option<&Target>,
        opts: &Options,
        verifier: Arc<dyn HostKeyVerifier>,
        forwarded: Option<ForwardedTx>,
    ) -> SshResult<Self> {
        match jump {
            None => {
                let stream = tcp(&target.host, target.port, opts.connect_timeout).await?;
                let mut handle = handshake(
                    stream,
                    &target.host,
                    target.port,
                    false,
                    opts,
                    verifier,
                    forwarded,
                    &target.auth,
                )
                .await?;
                tokio::time::timeout(opts.connect_timeout, authenticate(&mut handle, target))
                    .await
                    .map_err(|_| SshError::Timeout(opts.connect_timeout))??;
                Ok(Self { handle, jump: None })
            }
            Some(j) => {
                let stream = tcp(&j.host, j.port, opts.connect_timeout)
                    .await
                    .map_err(SshError::jump)?;
                let mut jh = handshake(
                    stream,
                    &j.host,
                    j.port,
                    true,
                    opts,
                    verifier.clone(),
                    None,
                    &j.auth,
                )
                .await
                .map_err(SshError::jump)?;
                tokio::time::timeout(opts.connect_timeout, authenticate(&mut jh, j))
                    .await
                    .map_err(|_| SshError::Timeout(opts.connect_timeout))
                    .and_then(|r| r)
                    .map_err(SshError::jump)?;
                let channel = jh
                    .channel_open_direct_tcpip(
                        target.host.clone(),
                        u32::from(target.port),
                        "127.0.0.1",
                        0,
                    )
                    .await
                    .map_err(|e| jump_hop_error(&target.host, target.port, e))?;
                // The target's key is verified on its own: trusting the
                // bastion says nothing about what sits behind it.
                let mut handle = handshake(
                    channel.into_stream(),
                    &target.host,
                    target.port,
                    false,
                    opts,
                    verifier,
                    forwarded,
                    &target.auth,
                )
                .await?;
                tokio::time::timeout(opts.connect_timeout, authenticate(&mut handle, target))
                    .await
                    .map_err(|_| SshError::Timeout(opts.connect_timeout))??;
                Ok(Self {
                    handle,
                    jump: Some(jh),
                })
            }
        }
    }

    /// Opens an interactive shell on a PTY.
    pub async fn shell(&self, pty: &PtyRequest) -> SshResult<Shell> {
        let ch = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        ch.request_pty(
            true,
            &pty.term,
            u32::from(pty.cols),
            u32::from(pty.rows),
            0,
            0,
            &[],
        )
        .await
        .map_err(|e| SshError::Channel(e.to_string()))?;
        ch.request_shell(true)
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        let (read, write) = ch.split();
        Ok(Shell {
            read,
            write: Arc::new(write),
        })
    }

    /// Opens a `direct-tcpip` channel (local forward / SOCKS): the server
    /// connects to `host:port` on our behalf.
    pub async fn direct_tcpip(
        &self,
        host: &str,
        port: u16,
        originator: std::net::SocketAddr,
    ) -> SshResult<russh::ChannelStream<Msg>> {
        let ch = self
            .handle
            .channel_open_direct_tcpip(
                host.to_owned(),
                u32::from(port),
                originator.ip().to_string(),
                u32::from(originator.port()),
            )
            .await
            .map_err(|e| SshError::Channel(format!("server cannot reach {host}:{port}: {e}")))?;
        Ok(ch.into_stream())
    }

    /// Asks the server to listen on `address:port` (0 = any free port) and
    /// forward connections back to us. Returns the port actually bound.
    pub async fn tcpip_forward(&self, address: &str, port: u16) -> SshResult<u16> {
        let bound = self
            .handle
            .tcpip_forward(address.to_owned(), u32::from(port))
            .await
            .map_err(|e| {
                SshError::Channel(format!("server refused to listen on {address}:{port}: {e}"))
            })?;
        Ok(if bound == 0 { port } else { bound as u16 })
    }

    pub async fn cancel_tcpip_forward(&self, address: &str, port: u16) -> SshResult<()> {
        self.handle
            .cancel_tcpip_forward(address.to_owned(), u32::from(port))
            .await
            .map_err(|e| SshError::Channel(e.to_string()))
    }

    /// Resolves when the connection is gone.
    pub async fn closed(&self) {
        while !self.is_closed() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }

    /// Opens the `sftp` subsystem on a new channel of this connection.
    pub async fn sftp_stream(&self) -> SshResult<russh::ChannelStream<Msg>> {
        let ch = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        ch.request_subsystem(true, "sftp")
            .await
            .map_err(|e| SshError::Channel(format!("sftp subsystem refused: {e}")))?;
        Ok(ch.into_stream())
    }

    pub fn is_closed(&self) -> bool {
        self.handle.is_closed() || self.jump.as_ref().is_some_and(|j| j.is_closed())
    }

    /// Runs a command and returns (output, exit status). Used by diagnostics/tests.
    pub async fn exec(&self, command: &str) -> SshResult<(String, Option<u32>)> {
        self.exec_start(command).await?.output(usize::MAX).await
    }

    /// Starts a command on a new channel of this connection (the interactive
    /// shell is not touched) and returns as soon as the server accepted it;
    /// [`Exec::output`] collects what it prints. Quick: callers may await it
    /// inline and collect the output elsewhere.
    pub async fn exec_start(&self, command: &str) -> SshResult<Exec> {
        let started = std::time::Instant::now();
        let ch = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        // Opening a channel is one round trip to the server and back.
        let round_trip = started.elapsed();
        ch.exec(true, command)
            .await
            .map_err(|e| SshError::Channel(e.to_string()))?;
        Ok(Exec { ch, round_trip })
    }

    /// Polite disconnect (best effort, bounded).
    pub async fn close(self) {
        let bye = async {
            let _ = self
                .handle
                .disconnect(Disconnect::ByApplication, "", "en")
                .await;
            if let Some(j) = &self.jump {
                let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), bye).await;
    }
}

/// A command running on its own channel ([`Connection::exec_start`]).
pub struct Exec {
    ch: russh::Channel<Msg>,
    round_trip: Duration,
}

impl std::fmt::Debug for Exec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Exec")
            .field("round_trip", &self.round_trip)
            .finish_non_exhaustive()
    }
}

impl Exec {
    /// How long opening the channel took: one network round trip.
    pub fn round_trip(&self) -> Duration {
        self.round_trip
    }

    /// Waits for the command to end; returns what it printed (stdout and
    /// stderr, at most `limit` bytes — the rest is read and dropped) and its
    /// exit status.
    pub async fn output(mut self, limit: usize) -> SshResult<(String, Option<u32>)> {
        let mut out = Vec::new();
        let mut code = None;
        while let Some(msg) = self.ch.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    let room = limit.saturating_sub(out.len());
                    out.extend_from_slice(&data[..data.len().min(room)]);
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                _ => {}
            }
        }
        Ok((String::from_utf8_lossy(&out).into_owned(), code))
    }

    /// Like [`Exec::output`], for the remote execution engine: optional
    /// `stdin` (sent, then EOF — a sudo password never appears on the
    /// command line), stdout and stderr kept apart, each bounded by `limit`
    /// bytes, and `cancel`: when it completes first the command gets SIGTERM
    /// and the channel is closed (OpenSSH delivers the signal from 8.1 on;
    /// older servers still close the pipes).
    pub async fn run<C>(
        mut self,
        stdin: Option<&[u8]>,
        limit: usize,
        cancel: C,
    ) -> SshResult<ExecOutput>
    where
        C: std::future::Future<Output = ()>,
    {
        if let Some(bytes) = stdin {
            self.ch
                .data(bytes)
                .await
                .map_err(|e| SshError::Channel(e.to_string()))?;
        }
        // No more input: commands that read stdin (sudo -S, cat) do not wait.
        let _ = self.ch.eof().await;
        let mut out = ExecOutput::default();
        let keep = |buf: &mut Vec<u8>, data: &[u8], truncated: &mut bool| {
            let room = limit.saturating_sub(buf.len());
            if data.len() > room {
                *truncated = true;
            }
            buf.extend_from_slice(&data[..data.len().min(room)]);
        };
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        tokio::pin!(cancel);
        loop {
            tokio::select! {
                msg = self.ch.wait() => match msg {
                    None | Some(ChannelMsg::Close) => break,
                    Some(ChannelMsg::Data { data }) => keep(&mut stdout, &data, &mut out.truncated),
                    Some(ChannelMsg::ExtendedData { data, .. }) => keep(&mut stderr, &data, &mut out.truncated),
                    Some(ChannelMsg::ExitStatus { exit_status }) => out.exit_code = Some(exit_status),
                    Some(ChannelMsg::ExitSignal { signal_name, .. }) => out.signal = Some(format!("{signal_name:?}")),
                    Some(_) => {}
                },
                () = &mut cancel => {
                    out.cancelled = true;
                    let _ = self.ch.signal(russh::Sig::TERM).await;
                    let _ = self.ch.close().await;
                    break;
                }
            }
        }
        out.stdout = String::from_utf8_lossy(&stdout).into_owned();
        out.stderr = String::from_utf8_lossy(&stderr).into_owned();
        Ok(out)
    }

    // ── st3a: streaming exec (follow/tail) ──

    /// Sends `bytes` to the command's stdin and then EOF (a sudo password
    /// for a streamed command; never on the command line).
    pub async fn send_stdin(&mut self, bytes: Option<&[u8]>) -> SshResult<()> {
        if let Some(bytes) = bytes {
            self.ch
                .data(bytes)
                .await
                .map_err(|e| SshError::Channel(e.to_string()))?;
        }
        let _ = self.ch.eof().await;
        Ok(())
    }

    /// The next piece of a long-running command's output (`tail -F`,
    /// `docker logs -f`), or `None` once the channel is closed (the command
    /// ended or the connection dropped). The caller must keep calling it
    /// promptly: russh hands channel data over a bounded queue, and a reader
    /// that stalls would stall the whole connection, shell included.
    pub async fn next_event(&mut self) -> Option<ExecEvent> {
        loop {
            match self.ch.wait().await? {
                ChannelMsg::Data { data } => return Some(ExecEvent::Stdout(data.to_vec())),
                ChannelMsg::ExtendedData { data, .. } => {
                    return Some(ExecEvent::Stderr(data.to_vec()));
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    return Some(ExecEvent::Exit(exit_status));
                }
                ChannelMsg::Close => return None,
                _ => {}
            }
        }
    }

    /// Stops the command: SIGTERM (OpenSSH ≥ 8.1 delivers it), then the
    /// channel is closed so older servers hang the pipes up.
    pub async fn stop(&mut self) {
        let _ = self.ch.signal(russh::Sig::TERM).await;
        let _ = self.ch.close().await;
    }
}

/// A piece of a running command's output ([`Exec::next_event`]).
#[derive(Debug, PartialEq, Eq)]
pub enum ExecEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Exit(u32),
}

// ── end st3a ──

/// What a command run by [`Exec::run`] produced.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: String,
    pub stderr: String,
    /// `None` when the command was killed by a signal or cancelled.
    pub exit_code: Option<u32>,
    pub signal: Option<String>,
    /// Some output was dropped (more than the limit).
    pub truncated: bool,
    /// Stopped by the caller before it ended.
    pub cancelled: bool,
}

/// What the remote shell produced.
#[derive(Debug)]
pub enum ShellEvent {
    Data(Vec<u8>),
    /// The remote command exited (status or signal).
    Exit {
        code: u32,
        signal: Option<String>,
    },
    /// The channel or the connection closed.
    Closed,
}

/// An interactive remote shell: read half for the actor, write half shared.
pub struct Shell {
    read: ChannelReadHalf,
    write: Arc<ChannelWriteHalf<Msg>>,
}

impl std::fmt::Debug for Shell {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Shell")
    }
}

#[derive(Clone)]
pub struct ShellWriter(Arc<ChannelWriteHalf<Msg>>);

impl std::fmt::Debug for ShellWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ShellWriter")
    }
}

impl ShellWriter {
    pub async fn write_all(&self, data: &[u8]) -> SshResult<()> {
        self.0
            .data_bytes(data.to_vec())
            .await
            .map_err(|_| SshError::Disconnected)
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> SshResult<()> {
        self.0
            .window_change(u32::from(cols), u32::from(rows), 0, 0)
            .await
            .map_err(|_| SshError::Disconnected)
    }

    pub async fn close(&self) {
        let _ = self.0.eof().await;
        let _ = self.0.close().await;
    }
}

impl Shell {
    pub fn writer(&self) -> ShellWriter {
        ShellWriter(self.write.clone())
    }

    /// Next event from the remote side.
    pub async fn next(&mut self) -> ShellEvent {
        loop {
            match self.read.wait().await {
                None | Some(ChannelMsg::Close) => return ShellEvent::Closed,
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    return ShellEvent::Data(data.to_vec());
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    return ShellEvent::Exit {
                        code: exit_status,
                        signal: None,
                    };
                }
                Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                    return ShellEvent::Exit {
                        code: 255,
                        signal: Some(format!("{signal_name:?}")),
                    };
                }
                Some(_) => continue,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Error, ErrorKind};

    #[test]
    fn io_errors_map_to_stable_codes() {
        let code = |e: Error| classify_io("h:22", &e).code();
        assert_eq!(code(ErrorKind::ConnectionRefused.into()), "ssh.refused");
        assert_eq!(code(ErrorKind::TimedOut.into()), "ssh.timeout");
        assert_eq!(code(ErrorKind::HostUnreachable.into()), "ssh.unreachable");
        assert_eq!(
            code(ErrorKind::NetworkUnreachable.into()),
            "ssh.unreachable"
        );
        for reset in [
            ErrorKind::ConnectionReset,
            ErrorKind::ConnectionAborted,
            ErrorKind::BrokenPipe,
            ErrorKind::UnexpectedEof,
        ] {
            assert_eq!(code(reset.into()), "ssh.disconnected", "{reset:?}");
        }
        for dns in [
            "failed to lookup address information: Name or service not known",
            "No such host is known. (os error 11001)",
            "This is usually a temporary error during hostname resolution (os error 11002)",
            "nodename nor servname provided, or not known",
        ] {
            assert_eq!(code(Error::other(dns)), "ssh.dns", "{dns}");
        }
        assert!(classify_io("h:22", &ErrorKind::ConnectionReset.into()).is_transient());
    }
}

#[cfg(test)]
mod preferred_tests {
    #[test]
    fn compression_is_never_offered() {
        let p = super::preferred(false);
        assert!(
            p.host_key_certificates.is_empty(),
            "a personal target never asks for a host certificate"
        );
        assert_eq!(
            &*super::preferred(true).host_key_certificates,
            &[russh::keys::Algorithm::Ed25519]
        );
        assert_eq!(&*p.compression, &[russh::compression::NONE]);
        assert!(
            !p.key
                .iter()
                .any(|k| matches!(k, russh::keys::Algorithm::Rsa { hash: None })),
            "ssh-rsa (SHA-1) stays out"
        );
    }
}

#[cfg(test)]
mod jump_tests {
    use super::*;
    use russh::ChannelOpenFailure as F;

    #[test]
    fn a_failed_hop_says_which_way_it_failed() {
        let e = jump_hop_error(
            "db",
            5432,
            russh::Error::ChannelOpenFailure(F::ConnectFailed),
        );
        assert_eq!(e.code(), "ssh.unreachable");
        assert!(e.is_transient() && !e.via_jump(), "{e}");
        let e = jump_hop_error(
            "db",
            5432,
            russh::Error::ChannelOpenFailure(F::AdministrativelyProhibited),
        );
        assert_eq!(e.code(), "ssh.channel_failed");
        assert!(e.to_string().contains("AllowTcpForwarding"), "{e}");
        let e = jump_hop_error("db", 5432, russh::Error::Disconnect);
        assert_eq!(e.code(), "ssh.disconnected");
        assert!(e.via_jump(), "the bastion itself went away");
    }
}
