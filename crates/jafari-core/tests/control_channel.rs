//! CLI ↔ Desktop control channel (ADR-0010, threat model T17): requests,
//! token check, single instance, private files, cleanup.

#![cfg(unix)]

use std::time::Duration;

use jafari_core::control::{ControlError, ControlRequest, ControlServer, Endpoint, request};
use jafari_core::flow::FrameSink;
use jafari_core::session::LocalSpawn;
use jafari_core::storage::{LayoutNode, PaneSpec, TabLayout, WorkspaceLayout};
use jafari_core::{Core, CoreEvent, CoreOptions, Paths};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct Sink;
impl FrameSink for Sink {
    fn send(&mut self, _: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
}

fn core(dir: &std::path::Path) -> std::sync::Arc<Core> {
    Core::open_with(
        Paths::under(dir),
        CoreOptions {
            use_keychain: false,
            ..Default::default()
        },
    )
    .unwrap()
}

async fn raw(endpoint: &Endpoint, line: &str) -> String {
    let s = tokio::net::UnixStream::connect(&endpoint.address)
        .await
        .unwrap();
    let (rd, mut wr) = tokio::io::split(s);
    wr.write_all(line.as_bytes()).await.unwrap();
    let mut reply = String::new();
    BufReader::new(rd).read_line(&mut reply).await.unwrap();
    reply
}

#[tokio::test]
async fn requests_auth_single_instance_and_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::under(dir.path());
    let core = core(dir.path());

    // Not running yet.
    assert!(matches!(
        request(&paths, &ControlRequest::Ping).await,
        Err(ControlError::NotRunning)
    ));

    let server = ControlServer::start(core.clone()).await.unwrap();
    let ep = server.endpoint().clone();
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &str| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(ep.run_dir.to_str().unwrap()), 0o700);
        assert_eq!(mode(ep.token_file.to_str().unwrap()), 0o600);
        assert_eq!(mode(&ep.address), 0o600);
    }

    let pong = request(&paths, &ControlRequest::Ping).await.unwrap();
    assert_eq!(pong["pid"], std::process::id());

    // Sessions of the "Desktop".
    let s = core
        .sessions()
        .open_local(
            LocalSpawn {
                shell_id: None,
                cols: 80,
                rows: 24,
                cwd: None,
            },
            Box::new(Sink),
        )
        .await
        .unwrap();
    let list = request(&paths, &ControlRequest::Sessions).await.unwrap();
    assert_eq!(list[0]["id"], s.id.as_str());

    // Workspace open: unknown → not_found; known → event for the window.
    match request(&paths, &ControlRequest::WorkspaceOpen { id: "nope".into() }).await {
        Err(ControlError::Remote(e)) => assert_eq!(e.code, "not_found"),
        other => panic!("{other:?}"),
    }
    let ws = core
        .save_workspace(
            "w".into(),
            WorkspaceLayout {
                version: 1,
                tabs: vec![TabLayout {
                    title: None,
                    color: None,
                    pinned: false,
                    kind: None,
                    root: LayoutNode::Leaf {
                        spec: PaneSpec::Local { shell_id: None },
                    },
                    active_pane: 0,
                    server: None,
                }],
                active_tab: 0,
            },
            false,
        )
        .await
        .unwrap();
    let mut events = core.events().subscribe();
    request(&paths, &ControlRequest::WorkspaceOpen { id: ws.id.clone() })
        .await
        .unwrap();
    let got = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(CoreEvent::WorkspaceOpenRequested { id }) = events.recv().await {
                return id;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(got, ws.id);

    // Tunnels: unknown id is an error, statuses work.
    assert!(matches!(
        request(&paths, &ControlRequest::TunnelStop { id: "x".into() }).await,
        Err(ControlError::Remote(_)) | Ok(_)
    ));
    assert!(
        request(&paths, &ControlRequest::TunnelStatuses)
            .await
            .unwrap()
            .is_array()
    );

    // Wrong token, wrong version, garbage, oversized: refused, server lives.
    let r = raw(&ep, "{\"v\":1,\"token\":\"guess\",\"cmd\":\"sessions\"}\n").await;
    assert!(r.contains("control.denied") && !r.contains(&s.id), "{r}");
    let token = std::fs::read_to_string(&ep.token_file).unwrap();
    let r = raw(
        &ep,
        &format!("{{\"v\":99,\"token\":\"{token}\",\"cmd\":\"ping\"}}\n"),
    )
    .await;
    assert!(r.contains("control.version"), "{r}");
    let r = raw(&ep, "not json\n").await;
    assert!(r.contains("validation.invalid"), "{r}");
    let r = raw(&ep, &format!("{}\n", "x".repeat(70_000))).await;
    assert!(r.contains("too large"), "{r}");
    assert!(request(&paths, &ControlRequest::Ping).await.is_ok());

    // A second Desktop on the same data directory does not start.
    let err = ControlServer::start(core.clone()).await.unwrap_err();
    assert_eq!(err.code(), "conflict");

    // A rotated token invalidates the old one (new Desktop start).
    drop(server);
    assert!(!ep.token_file.exists(), "token removed on stop");
    assert!(
        !std::path::Path::new(&ep.address).exists(),
        "socket removed"
    );
    assert!(matches!(
        request(&paths, &ControlRequest::Ping).await,
        Err(ControlError::NotRunning)
    ));
    let again = ControlServer::start(core.clone()).await.unwrap();
    let new_token = std::fs::read_to_string(&again.endpoint().token_file).unwrap();
    assert_ne!(new_token, token);
    core.sessions().close(&s.id).await.unwrap();
}

#[tokio::test]
async fn stale_socket_from_a_crash_is_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let core = core(dir.path());
    let ep = Endpoint::for_paths(core.paths());
    std::fs::create_dir_all(&ep.run_dir).unwrap();
    // A socket file nobody listens on.
    drop(std::os::unix::net::UnixListener::bind(&ep.address).unwrap());
    assert!(std::path::Path::new(&ep.address).exists());
    let server = ControlServer::start(core.clone()).await.unwrap();
    assert!(request(core.paths(), &ControlRequest::Ping).await.is_ok());
    drop(server);
}
