//! The gateway's SSH client to the target.
//!
//! The target is accepted only with a host certificate of the team's host
//! CA naming the address the Team Server gave (`GatewayTarget.host`) — the
//! same rule as Terminal (TD-008), without trust on first use and without
//! any known-hosts file. The target cannot open channels back to the
//! gateway: forwarded ports, agent and X11 channels are all refused.

use std::borrow::Cow;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_team_proto::gateway::GatewayTarget;
use russh::client::{self, ChannelOpenHandle, Msg, Session};
use russh::keys::{Algorithm, Certificate, PrivateKey, PublicKey, PublicKeyOrCertificate};
use russh::{Channel, ChannelOpenFailure};
use tokio::sync::oneshot;

/// The target's SSH connection; dropping the last handle ends it.
pub type TargetHandle = client::Handle<TargetClient>;

#[derive(Debug)]
pub struct TargetClient {
    host: String,
    host_cas: Arc<Vec<PublicKey>>,
    verdict: Arc<Mutex<Option<String>>>,
    /// Dropped with the connection: tells the session the target is gone.
    _gone: oneshot::Sender<()>,
}

async fn refuse(reply: ChannelOpenHandle) -> Result<(), russh::Error> {
    reply
        .reject(ChannelOpenFailure::AdministrativelyProhibited)
        .await;
    Ok(())
}

impl client::Handler for TargetClient {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let now = u64::try_from(crate::unix_now()).unwrap_or(0);
        let ok = match key {
            PublicKeyOrCertificate::Certificate(cert) => {
                jafari_team_ca::host_certificate_trusted(cert, &self.host_cas, &self.host, now)
            }
            PublicKeyOrCertificate::PublicKey { .. } => false,
        };
        if !ok {
            let what = match key {
                PublicKeyOrCertificate::Certificate(_) => {
                    "a host certificate not trusted for this address"
                }
                PublicKeyOrCertificate::PublicKey { .. } => "no host certificate",
            };
            *self.verdict.lock().unwrap_or_else(|p| p.into_inner()) = Some(what.to_owned());
        }
        Ok(ok)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        _connected_address: &str,
        _connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_forwarded_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_direct_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        _host_to_connect: &str,
        _port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_direct_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_x11(
        &mut self,
        _channel: Channel<Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }
}

fn client_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        preferred: russh::Preferred {
            // Ask the target for its host certificate (OpenSSH sends one only
            // when the client lists the certificate algorithm).
            host_key_certificates: Cow::Borrowed(&[Algorithm::Ed25519]),
            ..russh::Preferred::DEFAULT
        },
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        // Bounded: a client that stops reading stops the target, too.
        channel_buffer_size: 64,
        nodelay: true,
        ..Default::default()
    })
}

/// Connects and logs in as `os_user` with the session certificate. The
/// receiver resolves when the connection ends.
pub async fn connect(
    target: &GatewayTarget,
    os_user: &str,
    key: PrivateKey,
    cert: Certificate,
    host_cas: Arc<Vec<PublicKey>>,
    timeout: Duration,
) -> Result<(TargetHandle, oneshot::Receiver<()>), String> {
    let (gone_tx, gone_rx) = oneshot::channel();
    let verdict = Arc::new(Mutex::new(None));
    let handler = TargetClient {
        host: target.host.clone(),
        host_cas,
        verdict: verdict.clone(),
        _gone: gone_tx,
    };
    let address = (target.host.as_str(), target.port);
    let tcp = tokio::time::timeout(timeout, tokio::net::TcpStream::connect(address))
        .await
        .map_err(|_| "the target did not answer in time".to_owned())?
        .map_err(|e| format!("cannot connect to the target: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let connected = tokio::time::timeout(
        timeout,
        client::connect_stream(client_config(), tcp, handler),
    )
    .await;
    let mut handle = match connected {
        Err(_) => return Err("the target's SSH handshake timed out".into()),
        Ok(Err(e)) => {
            let why = verdict.lock().unwrap_or_else(|p| p.into_inner()).take();
            return Err(match why {
                Some(why) => format!("target host key refused: {why}"),
                None => format!("SSH to the target failed: {e}"),
            });
        }
        Ok(Ok(handle)) => handle,
    };
    let auth = tokio::time::timeout(
        timeout,
        handle.authenticate_openssh_cert(os_user, Arc::new(key), cert),
    )
    .await
    .map_err(|_| "login on the target timed out".to_owned())?
    .map_err(|e| format!("login on the target failed: {e}"))?;
    if !auth.success() {
        return Err(
            "the target refused the session certificate (is the gateway principal in its \
             AuthorizedPrincipalsFile and the egress address right?)"
                .into(),
        );
    }
    Ok((handle, gone_rx))
}
