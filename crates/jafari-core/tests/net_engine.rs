//! Network Manager and HTTP client (ADR-0025) against a real Linux server:
//! OpenSSH on Alpine in Docker (scripts/test-ssh-openssh.sh; skipped when
//! the fixture is down). Busybox userland: `ip`, `netstat`, `ping`,
//! `nslookup` are busybox applets, bash is installed, curl and openssl are
//! not — the "tool missing" paths are real here.

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::net::NetSource;
use jafari_core::remote::net::diag::{DiagRequest, PortState};
use jafari_core::remote::net::http::{AuthKind, HttpAuth, HttpSendRequest, HttpSpec};
use jafari_core::remote::net::ports::PortScope;
use jafari_core::security::{KdfParams, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::{Environment, SshProfileInput};
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionState};

struct Sink;
impl FrameSink for Sink {
    fn send(&mut self, _: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
}

async fn connect() -> Option<(tempfile::TempDir, Arc<Core>, String)> {
    let (Some(host), Some(port), Some(user), Some(pass)) = (
        std::env::var("JAFARI_TERMINAL_SSH_ADDR_HOST").ok(),
        std::env::var("JAFARI_TERMINAL_SSH_ADDR_PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok()),
        std::env::var("JAFARI_TERMINAL_SSH_USER").ok(),
        std::env::var("JAFARI_TERMINAL_SSH_PASSWORD").ok(),
    ) else {
        eprintln!("SKIP: OpenSSH fixture not running (scripts/test-ssh-openssh.sh)");
        return None;
    };
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open_with(
        Paths::under(dir.path()),
        CoreOptions {
            use_keychain: false,
            vault_kdf: KdfParams::insecure_fast_for_tests(),
            ..Default::default()
        },
    )
    .unwrap();
    let mut input = SshProfileInput::new("fixture", &host, &user);
    input.port = port;
    input.environment = Environment::None;
    let profile = core.create_profile(input).await.unwrap();
    let mut events = core.events().subscribe();
    let info = core
        .sessions()
        .open_ssh(
            SshSpawn {
                profile_id: profile.id.clone(),
                cols: 80,
                rows: 24,
                creds: SshCredentials {
                    password: Some(SecretString::new(pass)),
                    ..Default::default()
                },
            },
            Box::new(Sink),
        )
        .await
        .unwrap();
    let mut trusted = false;
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(CoreEvent::SessionChanged { session }) = events.recv().await {
                if session.id != info.id {
                    continue;
                }
                if session.state == SessionState::Error && !trusted {
                    let token = session.error.unwrap().details.unwrap()["token"]
                        .as_str()
                        .unwrap()
                        .to_owned();
                    core.trust_host_key(&token).await.unwrap();
                    trusted = true;
                    core.sessions()
                        .reconnect(&info.id, SshCredentials::default())
                        .await
                        .unwrap();
                } else if session.state == SessionState::Connected {
                    return;
                }
            }
        }
    })
    .await
    .expect("connected");
    Some((dir, core, info.id))
}

#[tokio::test]
async fn overview_and_traffic_of_a_busybox_server() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    let o = core.net_overview(&sid).await.unwrap();
    assert!(o.sysfs, "/sys/class/net is there");
    let lo = o
        .interfaces
        .iter()
        .find(|i| i.name == "lo")
        .expect("loopback");
    assert!(lo.loopback);
    assert!(lo.ipv4.iter().any(|a| a.address == "127.0.0.1"), "{lo:?}");
    let eth = o
        .interfaces
        .iter()
        .find(|i| !i.loopback)
        .expect("the container's interface");
    assert!(eth.mac.is_some() && eth.mtu.is_some(), "{eth:?}");
    assert!(
        o.routes.iter().any(|r| r.destination == "default"),
        "{:?}",
        o.routes
    );
    let a = core.net_traffic(&sid).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let b = core.net_traffic(&sid).await.unwrap();
    assert!(b.at > a.at);
    let ca = &a
        .interfaces
        .iter()
        .find(|i| i.name == "lo")
        .unwrap()
        .counters;
    let cb = &b
        .interfaces
        .iter()
        .find(|i| i.name == "lo")
        .unwrap()
        .counters;
    assert!(cb.rx_bytes >= ca.rx_bytes);
}

#[tokio::test]
async fn ports_show_sshd_listening() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    let p = core
        .net_ports(&sid, PortScope::Listening, Default::default())
        .await
        .unwrap();
    assert_ne!(p.tool, "none", "busybox netstat at least");
    assert!(
        p.sockets
            .iter()
            .any(|s| s.protocol == "tcp" && s.local_port == Some(22) && s.state == "LISTEN"),
        "{:?}",
        p.sockets
    );
    // Our own SSH connection shows among all sockets.
    let all = core
        .net_ports(&sid, PortScope::All, Default::default())
        .await
        .unwrap();
    assert!(all.sockets.iter().any(|s| s.state == "ESTAB"), "{all:?}");
}

#[tokio::test]
async fn diagnostics_from_the_server() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    // TCP ports with bash's /dev/tcp: open, and refused.
    let r = core
        .net_diagnose(
            NetSource::Server,
            Some(&sid),
            DiagRequest::Ports {
                host: "127.0.0.1".into(),
                ports: "22,1".into(),
                timeout_ms: 2000,
            },
        )
        .await
        .unwrap();
    let ports = r.ports.expect("ports result");
    assert_eq!(r.tool_used.as_deref(), Some("bash"));
    let state = |n: u16| ports.probes.iter().find(|p| p.port == n).unwrap().state;
    assert_eq!(state(22), PortState::Open);
    assert_eq!(state(1), PortState::Closed);
    assert_eq!(r.server.as_deref(), Some("fixture"));
    // Ping of the loopback (busybox ping: may need raw sockets; either it
    // answers or the failure says why).
    let r = core
        .net_diagnose(
            NetSource::Server,
            Some(&sid),
            DiagRequest::Ping {
                host: "127.0.0.1".into(),
                count: 2,
            },
        )
        .await
        .unwrap();
    let ping = r.ping.expect("ping result");
    assert!(
        ping.received == 2 || r.failure.is_some(),
        "{ping:?} {:?}",
        r.raw
    );
    // A hostile host never reaches the server.
    let e = core
        .net_diagnose(
            NetSource::Server,
            Some(&sid),
            DiagRequest::Ping {
                host: "-oProxyCommand=id".into(),
                count: 1,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(e.payload().code, "validation.invalid");
    // TLS without openssl: the missing tool is named.
    let e = core
        .net_diagnose(
            NetSource::Server,
            Some(&sid),
            DiagRequest::Tls {
                host: "127.0.0.1".into(),
                port: 22,
                server_name: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(e.payload().code, "net.tool_missing");
    // Checks land in the history.
    let h = core.net_diag_history().await.unwrap();
    assert!(h.len() >= 2);
}

#[tokio::test]
async fn http_from_the_server_without_curl_and_no_secret_leaks() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    let r = core
        .http_send(HttpSendRequest {
            source: NetSource::Server,
            session_id: Some(sid.clone()),
            spec: HttpSpec {
                url: "http://127.0.0.1:22/?api_key=QUERYSECRET".into(),
                auth: HttpAuth {
                    kind: AuthKind::Bearer,
                    token: "TOKENSECRET".into(),
                    ..HttpAuth::default()
                },
                ..HttpSpec::default()
            },
            saved_id: None,
            record_history: true,
        })
        .await
        .unwrap();
    assert_eq!(r.failure.unwrap().code, "missing_tool");
    // Neither the history nor the operations list carry the secrets.
    let h = serde_json::to_string(&core.http_history().await.unwrap()).unwrap();
    assert!(
        !h.contains("TOKENSECRET") && !h.contains("QUERYSECRET"),
        "{h}"
    );
    let ops = serde_json::to_string(&core.operations()).unwrap();
    assert!(!ops.contains("TOKENSECRET"), "{ops}");
}
