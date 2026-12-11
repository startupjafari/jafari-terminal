//! The service: configuration from the Team Server, the SSH listener, the
//! heartbeat (revocations and admin requests end live sessions within one
//! poll interval) and a periodic configuration refresh (CA rotation, host
//! certificate renewal, settings).

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jafari_team_proto::gateway::{GatewayConfig, GatewayHeartbeat};
use russh::keys::{Certificate, PrivateKey, PublicKey};
use russh::server::{self, Config as SshConfig};
use russh::{Disconnect, MethodKind, MethodSet, SshId};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::GATEWAY_VERSION;
use crate::api::Api;
use crate::config::Config;
use crate::relay::{self, Relay, Shared, View};
use crate::session::Registry;
use crate::state::StateDir;

/// A connection has this long to log in.
const LOGIN_GRACE: Duration = Duration::from_secs(60);
/// How often the configuration is fetched again.
const REFRESH_EVERY: Duration = Duration::from_secs(300);
/// How long running sessions get to end at shutdown.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(10);

/// The SSH server configuration and what the relay checks, from the Team
/// Server's answer.
pub fn build_view(config: &GatewayConfig, host_key: &PrivateKey) -> View {
    let mut certificates = Vec::new();
    match config
        .host_certificate
        .as_deref()
        .map(|c| Certificate::from_openssh(c.trim()))
    {
        Some(Ok(cert)) if cert.public_key() == host_key.public_key().key_data() => {
            certificates.push(cert);
        }
        Some(Ok(_)) => tracing::warn!(
            "the host certificate from the Team Server is for another key; enrol again \
             (`enroll --force`) so clients can verify this gateway"
        ),
        Some(Err(e)) => tracing::warn!(error = %e, "the host certificate does not parse"),
        None => tracing::warn!("no host certificate yet; Terminal will not trust this gateway"),
    }
    let host_cas: Vec<PublicKey> = config
        .host_cas
        .iter()
        .filter_map(|l| PublicKey::from_openssh(l.trim()).ok())
        .collect();
    let ssh = SshConfig {
        server_id: SshId::Standard("SSH-2.0-JafariTeamGateway".into()),
        methods: MethodSet::from(&[MethodKind::PublicKey][..]),
        auth_rejection_time: Duration::from_secs(1),
        auth_rejection_time_initial: Some(Duration::ZERO),
        keys: vec![host_key.clone()],
        certificates,
        max_auth_attempts: 6,
        // Idle time is measured on what the person does, not on output
        // (session::wait_for_end); this only drops dead connections.
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        event_buffer_size: 64,
        channel_buffer_size: 64,
        nodelay: true,
        ..SshConfig::default()
    };
    View {
        user_cas: relay::fingerprints(&config.user_cas),
        host_cas: Arc::new(host_cas),
        settings: config.settings.clone(),
        max_chunk: config
            .max_chunk_bytes
            .clamp(4096, jafari_team_proto::gateway::MAX_CHUNK_BYTES) as usize,
        ssh: Arc::new(ssh),
    }
}

async fn connection(
    shared: Arc<Shared>,
    socket: TcpStream,
    peer: SocketAddr,
    _permit: OwnedSemaphorePermit,
) {
    let _ = socket.set_nodelay(true);
    let authenticated = Arc::new(AtomicBool::new(false));
    let view = shared.view();
    let relay = Relay::new(shared.clone(), peer, authenticated.clone());
    let running = match tokio::time::timeout(
        LOGIN_GRACE,
        server::run_stream(view.ssh.clone(), socket, relay),
    )
    .await
    {
        Ok(Ok(running)) => running,
        Ok(Err(e)) => {
            tracing::debug!(%peer, error = %e, "SSH handshake failed");
            return;
        }
        Err(_) => return,
    };
    let handle = running.handle();
    let watchdog = tokio::spawn(async move {
        tokio::time::sleep(LOGIN_GRACE).await;
        if !authenticated.load(Ordering::Relaxed) {
            let _ = handle
                .disconnect(
                    Disconnect::ByApplication,
                    "login timed out".into(),
                    String::new(),
                )
                .await;
        }
    });
    if let Err(e) = running.await {
        tracing::debug!(%peer, error = %e, "connection ended with an error");
    }
    watchdog.abort();
}

async fn heartbeat(shared: Arc<Shared>, first_poll: Duration) {
    let mut poll = first_poll;
    let mut last_ok = Instant::now();
    loop {
        tokio::time::sleep(poll).await;
        let registry = &shared.registry;
        let beat = GatewayHeartbeat {
            sessions: registry.ids(),
            version: GATEWAY_VERSION.into(),
            refusals: registry.refusals.take(),
        };
        let result = shared.api.heartbeat(&beat).await;
        if result.is_err() {
            // Delivered with the next heartbeat that gets through.
            registry.refusals.merge(beat.refusals);
        }
        match result {
            Ok(reply) => {
                last_ok = Instant::now();
                for t in reply.terminate {
                    if let Some(live) = registry.get(&t.session_id) {
                        tracing::info!(session = %t.session_id, reason = %t.reason, "the Team Server ends a session");
                        live.kill(&t.reason);
                    }
                }
                poll = Duration::from_secs(u64::from(reply.poll_interval_secs.clamp(1, 60)));
            }
            Err(e) if e.is_unauthorized() => {
                if !registry.disabled.swap(true, Ordering::Relaxed) {
                    tracing::error!(
                        "the Team Server no longer accepts this gateway's token; ending all sessions"
                    );
                }
                registry.kill_all("gateway_removed");
            }
            Err(e) => {
                let grace =
                    Duration::from_secs(u64::from(shared.view().settings.unreachable_grace_secs));
                tracing::warn!(error = %e, "heartbeat failed");
                if last_ok.elapsed() > grace {
                    // Without the Team Server a recording cannot be kept and
                    // a revocation cannot arrive: recorded sessions end;
                    // others run on until their deadline (at most the end of
                    // the person's certificate).
                    for live in registry.all().into_iter().filter(|l| l.recorded()) {
                        live.kill("server_unreachable");
                    }
                }
            }
        }
    }
}

async fn refresh(shared: Arc<Shared>, host_key: PrivateKey) {
    loop {
        tokio::time::sleep(REFRESH_EVERY).await;
        match shared.api.config().await {
            Ok(config) => shared.set_view(build_view(&config, &host_key)),
            Err(e) if e.is_unauthorized() => {
                shared.registry.disabled.store(true, Ordering::Relaxed);
                shared.registry.kill_all("gateway_removed");
            }
            Err(e) => tracing::warn!(error = %e, "configuration refresh failed"),
        }
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(s) => s,
                Err(_) => {
                    let _ = tokio::signal::ctrl_c().await;
                    return;
                }
            };
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Runs until SIGTERM / Ctrl-C.
pub async fn run(config: Config) -> Result<(), String> {
    let state = StateDir::new(&config.state_dir);
    let enrollment = state
        .enrollment()?
        .ok_or("not enrolled: run `jafari-team-gateway enroll` first")?;
    let server = config.server.clone().unwrap_or(enrollment.server.clone());
    let token = state.token()?;
    let host_key = state.host_key()?;
    let api = Api::new(&server, config.ca_file.as_deref(), config.insecure_http)
        .map_err(|e| e.to_string())?
        .with_token(&token);
    let gw = api
        .config()
        .await
        .map_err(|e| format!("cannot get the configuration from the Team Server: {e}"))?;
    let view = build_view(&gw, &host_key);
    let registry = Arc::new(Registry::default());
    let shared = Arc::new(Shared::new(api, config.clone(), registry.clone(), view));
    let listener = TcpListener::bind(config.listen)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", config.listen))?;
    tracing::info!(
        listen = %config.listen,
        gateway = %gw.name,
        id = %gw.gateway_id,
        version = GATEWAY_VERSION,
        "jafari-team-gateway is running"
    );
    let heartbeat = tokio::spawn(heartbeat(
        shared.clone(),
        Duration::from_secs(u64::from(gw.poll_interval_secs.clamp(1, 60))),
    ));
    let refresh = tokio::spawn(refresh(shared.clone(), host_key));
    let limit = Arc::new(Semaphore::new(config.max_sessions + 32));
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (socket, peer) = match accepted {
                    Ok(x) => x,
                    Err(e) => {
                        tracing::warn!(error = %e, "accept failed");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let Ok(permit) = limit.clone().try_acquire_owned() else {
                    tracing::warn!(%peer, "too many connections");
                    continue;
                };
                tokio::spawn(connection(shared.clone(), socket, peer, permit));
            }
            () = &mut shutdown => break,
        }
    }
    tracing::info!("shutting down; ending live sessions");
    drop(listener);
    registry.kill_all("shutdown");
    let started = Instant::now();
    while !registry.is_empty() && started.elapsed() < SHUTDOWN_WAIT {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Let the last end reports go out.
    tokio::time::sleep(Duration::from_millis(500)).await;
    heartbeat.abort();
    refresh.abort();
    Ok(())
}
