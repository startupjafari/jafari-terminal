//! SSH sessions through the core: host key trust flow, credentials and the
//! vault, reconnect, exit and cleanup. Uses the in-process SSH server, so it
//! runs on every OS.

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::security::{KdfParams, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::ssh::testing::{HOST_KEY_1, HOST_KEY_2, TestServer};
use jafari_core::storage::SshProfileInput;
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionInfo, SessionState};
use tokio::sync::{broadcast, mpsc};

struct Sink(mpsc::UnboundedSender<Vec<u8>>);
impl FrameSink for Sink {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0.send(frame).map_err(|_| "gone".to_owned())
    }
}

struct Ui {
    id: String,
    rx: mpsc::UnboundedReceiver<Vec<u8>>,
    text: String,
    events: broadcast::Receiver<CoreEvent>,
}

impl Ui {
    async fn expect(&mut self, core: &Core, needle: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !self.text.contains(needle) {
                let f = self.rx.recv().await.expect("stream ended");
                core.ack(&self.id, f.len() as u64);
                self.text.push_str(&String::from_utf8_lossy(&f));
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timeout waiting for {needle:?}; got {:?}", self.text));
    }

    /// Waits for a SessionChanged of this session matching `pred`.
    async fn state(&mut self, pred: impl Fn(&SessionInfo) -> bool, what: &str) -> SessionInfo {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match self.events.recv().await {
                    Ok(CoreEvent::SessionChanged { session })
                        if session.id == self.id && pred(&session) =>
                    {
                        return *session;
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(e) => panic!("{e}"),
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timeout waiting for {what}"))
    }
}

fn core() -> (tempfile::TempDir, Arc<Core>) {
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
    (dir, core)
}

async fn profile(core: &Core, port: u16, auto_reconnect: bool) -> String {
    let mut input = SshProfileInput::new("test server", "127.0.0.1", "tester");
    input.port = port;
    input.auto_reconnect = auto_reconnect;
    input.connect_timeout_secs = 5;
    input.keepalive_secs = 1;
    core.create_profile(input).await.unwrap().id
}

async fn open(core: &Core, profile_id: &str, creds: SshCredentials) -> Ui {
    let events = core.events().subscribe();
    let (tx, rx) = mpsc::unbounded_channel();
    let info = core
        .sessions()
        .open_ssh(
            SshSpawn {
                profile_id: profile_id.into(),
                cols: 90,
                rows: 30,
                creds,
            },
            Box::new(Sink(tx)),
        )
        .await
        .unwrap();
    assert_eq!(info.state, SessionState::Connecting);
    Ui {
        id: info.id,
        rx,
        text: String::new(),
        events,
    }
}

fn password(p: &str, save: bool) -> SshCredentials {
    SshCredentials {
        password: Some(SecretString::new(p)),
        save_password: save,
        ..Default::default()
    }
}

fn is(state: SessionState) -> impl Fn(&SessionInfo) -> bool {
    move |s| s.state == state
}

#[tokio::test]
async fn trust_flow_then_interactive_shell() {
    let (_d, core) = core();
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    let pid = profile(&core, server.port(), false).await;
    let mut ui = open(&core, &pid, password("pw", false)).await;

    let failed = ui.state(is(SessionState::Error), "unknown host key").await;
    let err = failed.error.unwrap();
    assert_eq!(err.code, "ssh.hostkey_unknown");
    let details = err.details.unwrap();
    assert_eq!(details["fingerprint"], server.key.fingerprint.as_str());
    assert_eq!(details["verification"]["verdict"], "unknown");
    let token = details["token"].as_str().unwrap().to_owned();

    core.trust_host_key(&token).await.unwrap();
    assert!(
        core.trust_host_key(&token).await.is_err(),
        "tokens are single-use"
    );
    assert_eq!(core.list_known_hosts().await.unwrap().len(), 1);

    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    ui.state(is(SessionState::Connected), "connected").await;
    ui.expect(&core, "jafari-terminal-test-shell").await;
    core.sessions()
        .write(&ui.id, b"size\r".to_vec())
        .await
        .unwrap();
    ui.expect(&core, "SIZE:90x30").await;
    core.sessions().resize(&ui.id, 120, 40).await.unwrap();
    core.sessions()
        .write(&ui.id, "size\rпривет\r".as_bytes().to_vec())
        .await
        .unwrap();
    ui.expect(&core, "SIZE:120x40").await;
    ui.expect(&core, "OUT:привет").await;
    assert!(
        core.list_profiles().await.unwrap()[0]
            .last_connected_at
            .is_some(),
        "last connection time recorded"
    );

    // Remote `exit 3`: Disconnected with the status, no reconnect.
    core.sessions()
        .write(&ui.id, b"exit 3\r".to_vec())
        .await
        .unwrap();
    let gone = ui
        .state(is(SessionState::Disconnected), "remote exit")
        .await;
    assert_eq!(gone.exit.unwrap().code, 3);

    core.sessions().close(&ui.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(core.sessions().list().is_empty());
    assert!(core.streams().is_empty());
    server.stop();
}

#[tokio::test]
async fn changed_key_cannot_be_trusted_from_the_dialog() {
    let (_d, core) = core();
    let first = TestServer::start(HOST_KEY_1, "pw").await;
    let pid = profile(&core, first.port(), false).await;
    let mut ui = open(&core, &pid, password("pw", false)).await;
    let token = ui
        .state(is(SessionState::Error), "unknown")
        .await
        .error
        .unwrap()
        .details
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    core.trust_host_key(&token).await.unwrap();
    core.sessions().close(&ui.id).await.unwrap();
    let addr = first.addr;
    first.stop();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let impostor = TestServer::start_on(addr, HOST_KEY_2, "pw").await;
    let mut ui = open(&core, &pid, password("pw", false)).await;
    let err = ui
        .state(is(SessionState::Error), "changed")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "ssh.hostkey_changed");
    let details = err.details.unwrap();
    assert_eq!(details["fingerprint"], impostor.key.fingerprint.as_str());
    let token = details["token"].as_str().unwrap();
    let refused = core.trust_host_key(token).await.unwrap_err();
    assert_eq!(refused.code(), "ssh.hostkey_changed");
    core.sessions().close(&ui.id).await.unwrap();
    impostor.stop();
}

#[tokio::test]
async fn password_prompt_vault_save_and_reuse() {
    let (_d, core) = core();
    let server = TestServer::start(HOST_KEY_1, "s3cret").await;
    let pid = profile(&core, server.port(), false).await;
    // Trust the key up front (as after a first dialog).
    let mut ui = open(&core, &pid, SshCredentials::default()).await;
    let token = ui
        .state(is(SessionState::Error), "unknown")
        .await
        .error
        .unwrap()
        .details
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    core.trust_host_key(&token).await.unwrap();

    // No password: the UI is asked for one.
    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    let err = ui
        .state(is(SessionState::Error), "password required")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "ssh.password_required");
    // Wrong one: auth failed.
    core.sessions()
        .reconnect(&ui.id, password("nope", false))
        .await
        .unwrap();
    let err = ui
        .state(is(SessionState::Error), "auth failed")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "ssh.auth_failed");

    // Right one with "save" but no vault and no keychain: connects, says it could not save.
    core.sessions()
        .reconnect(&ui.id, password("s3cret", true))
        .await
        .unwrap();
    ui.state(is(SessionState::Connected), "connected").await;
    ui.expect(&core, "пароль не сохранён").await;
    assert!(!core.list_profiles().await.unwrap()[0].password_saved);
    core.sessions().close(&ui.id).await.unwrap();

    // With an unlocked vault the password is saved and reused.
    core.create_vault(SecretString::new("master-password"))
        .await
        .unwrap();
    let mut ui = open(&core, &pid, password("s3cret", true)).await;
    ui.state(is(SessionState::Connected), "connected + saved")
        .await;
    // Saving to the vault finishes after «connected»: wait for it, not a fixed
    // 100 ms (too short on a loaded Windows runner, CI 2026-12-09).
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !core.list_profiles().await.unwrap()[0].password_saved {
        assert!(
            std::time::Instant::now() < deadline,
            "password not saved to the vault"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    core.sessions().close(&ui.id).await.unwrap();

    let mut ui = open(&core, &pid, SshCredentials::default()).await;
    ui.state(
        is(SessionState::Connected),
        "connected with the saved password",
    )
    .await;
    core.sessions().close(&ui.id).await.unwrap();

    // Vault locked: the UI must ask for the master password.
    core.lock_vault();
    let mut ui = open(&core, &pid, SshCredentials::default()).await;
    let err = ui
        .state(is(SessionState::Error), "vault locked")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "secrets.vault_locked");
    core.unlock_vault(SecretString::new("master-password"))
        .await
        .unwrap();
    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    ui.state(is(SessionState::Connected), "connected after unlock")
        .await;
    core.sessions().close(&ui.id).await.unwrap();

    // Forget password removes it from the vault and the profile.
    core.forget_password(pid.clone()).await.unwrap();
    assert!(!core.list_profiles().await.unwrap()[0].password_saved);
    server.stop();
}

#[tokio::test]
async fn drop_triggers_reconnect_with_a_new_shell() {
    let (_d, core) = core();
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    let pid = profile(&core, server.port(), true).await;
    let mut ui = open(&core, &pid, password("pw", false)).await;
    let token = ui
        .state(is(SessionState::Error), "unknown")
        .await
        .error
        .unwrap()
        .details
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    core.trust_host_key(&token).await.unwrap();
    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    ui.state(is(SessionState::Connected), "connected").await;
    ui.expect(&core, "jafari-terminal-test-shell").await;

    let addr = server.addr;
    server.stop();
    ui.state(is(SessionState::Reconnecting), "reconnecting")
        .await;
    ui.expect(&core, "соединение потеряно").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let back = TestServer::start_on(addr, HOST_KEY_1, "pw").await;
    ui.state(is(SessionState::Connected), "reconnected").await;
    ui.expect(&core, "переподключено").await;
    // The password typed at first was remembered for the reconnect.
    core.sessions()
        .write(&ui.id, b"again\r".to_vec())
        .await
        .unwrap();
    ui.expect(&core, "OUT:again").await;
    core.sessions().close(&ui.id).await.unwrap();
    back.stop();
}

#[tokio::test]
async fn drop_without_auto_reconnect_is_an_error_state() {
    let (_d, core) = core();
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    let pid = profile(&core, server.port(), false).await;
    let mut ui = open(&core, &pid, password("pw", false)).await;
    let token = ui
        .state(is(SessionState::Error), "unknown")
        .await
        .error
        .unwrap()
        .details
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    core.trust_host_key(&token).await.unwrap();
    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    ui.state(is(SessionState::Connected), "connected").await;
    server.stop();
    let err = ui
        .state(is(SessionState::Error), "lost")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "ssh.disconnected");
    core.sessions().close(&ui.id).await.unwrap();
}

#[tokio::test]
async fn close_while_connecting_is_immediate() {
    let (_d, core) = core();
    // Tarpit: accepts TCP, never speaks SSH.
    let tarpit = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = tarpit.local_addr().unwrap().port();
    let hold = tokio::spawn(async move {
        let _c = tarpit.accept().await;
        tokio::time::sleep(Duration::from_secs(60)).await;
    });
    let pid = profile(&core, port, false).await;
    let ui = open(&core, &pid, password("pw", false)).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = std::time::Instant::now();
    core.sessions().close(&ui.id).await.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
    hold.abort();
}

#[tokio::test]
async fn unreachable_server_is_reported() {
    let (_d, core) = core();
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = free.local_addr().unwrap().port();
    drop(free);
    let pid = profile(&core, port, true).await;
    let mut ui = open(&core, &pid, password("pw", false)).await;
    // First attempt failures are reported, not retried in a loop.
    let err = ui
        .state(is(SessionState::Error), "refused")
        .await
        .error
        .unwrap();
    assert_eq!(err.code, "ssh.refused");
    core.sessions().close(&ui.id).await.unwrap();
}

#[tokio::test]
async fn ssh_config_import_links_jump_hosts_and_keeps_hosts_with_odd_keys() {
    let (dir, core) = core();
    let home = dir.path().display().to_string();
    let config = dir.path().join("ssh_config");
    // `db` names its bastion before the bastion's own block.
    std::fs::write(
        &config,
        format!(
            "Host db\n  HostName db.internal\n  User app\n  ProxyJump bastion\n\n\
             Host bastion\n  HostName b.example.com\n  User ops\n  IdentityFile {home}/id\n\n\
             Host chain\n  User x\n  ProxyJump ops@b.example.com:2222\n\n\
             Host rel\n  User y\n  IdentityFile keys/id_rsa\n"
        ),
    )
    .unwrap();
    let r = core.import_ssh_config(Some(config)).await.unwrap();
    assert_eq!((r.added, r.skipped), (4, 0), "{r:?}");
    let all = core.list_profiles().await.unwrap();
    let by = |n: &str| all.iter().find(|p| p.name == n).unwrap().clone();
    let (bastion, db) = (by("bastion"), by("db"));
    assert_eq!(db.jump_profile_id.as_deref(), Some(bastion.id.as_str()));
    assert_eq!(bastion.jump_profile_id, None);
    assert_eq!(bastion.auth_method, jafari_core::storage::AuthMethod::Key);
    assert_eq!(by("chain").jump_profile_id, None, "not a single alias");
    assert!(by("chain").notes.contains("ProxyJump"));
    // A relative key path cannot be stored: imported with a password instead.
    assert_eq!(
        by("rel").auth_method,
        jafari_core::storage::AuthMethod::Password
    );
}

#[tokio::test]
async fn resize_while_connecting_reaches_the_new_pty() {
    let (_d, core) = core();
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    // A gate in front of the server: each connection waits for a «go», so
    // the session sits in Connecting while the pane is resized.
    let gate = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = gate.local_addr().unwrap().port();
    let upstream = server.port();
    let (go, go_rx) = mpsc::unbounded_channel::<()>();
    let go_rx = Arc::new(tokio::sync::Mutex::new(go_rx));
    tokio::spawn(async move {
        while let Ok((mut s, _)) = gate.accept().await {
            let go_rx = go_rx.clone();
            tokio::spawn(async move {
                if go_rx.lock().await.recv().await.is_none() {
                    return;
                }
                if let Ok(mut up) = tokio::net::TcpStream::connect(("127.0.0.1", upstream)).await {
                    let _ = tokio::io::copy_bidirectional(&mut s, &mut up).await;
                }
            });
        }
    });
    let pid = profile(&core, gate_port, false).await;
    go.send(()).unwrap();
    let mut ui = open(&core, &pid, password("pw", false)).await;
    let err = ui
        .state(is(SessionState::Error), "unknown host key")
        .await
        .error
        .unwrap();
    core.trust_host_key(err.details.unwrap()["token"].as_str().unwrap())
        .await
        .unwrap();

    core.sessions()
        .reconnect(&ui.id, SshCredentials::default())
        .await
        .unwrap();
    ui.state(is(SessionState::Connecting), "connecting").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    // The PTY is requested at 90×30; the pane is 120×40 by the time it exists.
    core.sessions().resize(&ui.id, 120, 40).await.unwrap();
    go.send(()).unwrap();
    ui.state(is(SessionState::Connected), "connected").await;
    ui.expect(&core, "jafari-terminal-test-shell").await;
    core.sessions()
        .write(&ui.id, b"size\r".to_vec())
        .await
        .unwrap();
    ui.expect(&core, "SIZE:120x40").await;
    core.sessions().close(&ui.id).await.unwrap();
    server.stop();
}
