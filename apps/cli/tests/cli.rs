//! The real `jafari` binary against a private data directory
//! (`JAFARI_TERMINAL_HOME`) and the in-process SSH server: commands, wrong
//! arguments, missing profiles, connection and host-key failures, exit codes,
//! and that no password travels through argv.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use jafari_core::control::ControlServer;
use jafari_core::security::KdfParams;
use jafari_core::storage::{
    LayoutNode, PaneSpec, SshProfileInput, TabLayout, TunnelInput, TunnelType, WorkspaceLayout,
};
use jafari_core::{Core, CoreOptions, Paths};
use jafari_ssh::testing::{HOST_KEY_1, TestServer};

fn jafari(home: &Path, args: &[&str], stdin: Option<&str>) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_jafari"))
        .args(args)
        .env("JAFARI_TERMINAL_HOME", home)
        .env("JAFARI_TERMINAL_NO_KEYCHAIN", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    if let Some(s) = stdin {
        input.write_all(s.as_bytes()).unwrap();
    }
    drop(input);
    child.wait_with_output().unwrap()
}

fn text(o: &Output) -> (String, String) {
    (
        String::from_utf8_lossy(&o.stdout).into_owned(),
        String::from_utf8_lossy(&o.stderr).into_owned(),
    )
}

fn code(o: &Output) -> i32 {
    o.status.code().unwrap_or(-1)
}

fn core(home: &Path) -> std::sync::Arc<Core> {
    Core::open_with(
        Paths::under(home),
        CoreOptions {
            use_keychain: false,
            vault_kdf: KdfParams::insecure_fast_for_tests(),
            ..Default::default()
        },
    )
    .unwrap()
}

#[test]
fn help_version_and_usage_errors() {
    let home = tempfile::tempdir().unwrap();
    let o = jafari(home.path(), &["--version"], None);
    assert_eq!(code(&o), 0);
    assert!(text(&o).0.contains(env!("CARGO_PKG_VERSION")));
    let o = jafari(home.path(), &["--help"], None);
    assert_eq!(code(&o), 0);
    let (out, _) = text(&o);
    for cmd in [
        "list",
        "connect",
        "sessions",
        "workspace",
        "tunnel",
        "diagnose",
    ] {
        assert!(out.contains(cmd), "help lists {cmd}");
    }
    assert!(out.contains("Exit codes"));

    // Unknown command, missing argument, a password as an option.
    assert_eq!(code(&jafari(home.path(), &["frobnicate"], None)), 2);
    assert_eq!(code(&jafari(home.path(), &["connect"], None)), 2);
    let o = jafari(
        home.path(),
        &["connect", "x", "--password", "Hunter2"],
        None,
    );
    assert_eq!(code(&o), 2);
    assert!(text(&o).1.contains("--password"));
    assert_eq!(code(&jafari(home.path(), &["list", "nonsense"], None)), 2);
}

#[test]
fn list_and_missing_objects() {
    let home = tempfile::tempdir().unwrap();
    {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let c = core(home.path());
            let mut p = SshProfileInput::new("Prod DB", "db.example.org", "ops");
            p.port = 2222;
            let p = c.create_profile(p).await.unwrap();
            c.create_tunnel(TunnelInput {
                name: "pg".into(),
                profile_id: p.id,
                kind: TunnelType::Local,
                bind_host: "127.0.0.1".into(),
                bind_port: 15432,
                target_host: "127.0.0.1".into(),
                target_port: 5432,
                auto_start: false,
            })
            .await
            .unwrap();
        });
    }
    let o = jafari(home.path(), &["list"], None);
    assert_eq!(code(&o), 0, "{:?}", text(&o));
    let (out, _) = text(&o);
    assert!(
        out.contains("Prod DB") && out.contains("ops@db.example.org:2222"),
        "{out}"
    );

    let o = jafari(home.path(), &["list", "profiles", "--json"], None);
    let v: serde_json::Value = serde_json::from_slice(&o.stdout).unwrap();
    assert_eq!(v[0]["name"], "Prod DB");
    let o = jafari(home.path(), &["list", "tunnels"], None);
    assert!(text(&o).0.contains("127.0.0.1:15432"), "{:?}", text(&o));
    for what in ["workspaces", "snippets", "known-hosts"] {
        assert_eq!(
            code(&jafari(home.path(), &["list", what], None)),
            0,
            "{what}"
        );
    }

    // Not found → 3, for every command that names something.
    for args in [
        &["connect", "nope"][..],
        &["diagnose", "nope"],
        &["workspace", "open", "nope"],
        &["tunnel", "start", "nope"],
        &["tunnel", "stop", "nope"],
    ] {
        let o = jafari(home.path(), args, None);
        assert_eq!(code(&o), 3, "{args:?}: {:?}", text(&o));
        assert!(text(&o).1.contains("no "), "{args:?}");
    }

    // Desktop not running → 7.
    let o = jafari(home.path(), &["sessions"], None);
    assert_eq!(code(&o), 7, "{:?}", text(&o));
    let o = jafari(home.path(), &["tunnel", "stop", "pg"], None);
    assert_eq!(code(&o), 7);

    // Unreachable server → 4 (diagnose and connect).
    let o = jafari(home.path(), &["diagnose", "Prod DB"], None);
    assert!(matches!(code(&o), 4), "{:?}", text(&o));
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_runs_a_remote_shell_and_returns_its_status() {
    let home = tempfile::tempdir().unwrap();
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    let c = core(home.path());
    let mut p = SshProfileInput::new("test", "127.0.0.1", "tester");
    p.port = server.port();
    p.auto_reconnect = false;
    c.create_profile(p).await.unwrap();
    let fp = server.key.fingerprint.clone();
    drop(c);
    let home_path = home.path().to_path_buf();
    let run = move |args: Vec<String>, stdin: String| {
        let home = home_path.clone();
        tokio::task::spawn_blocking(move || {
            let a: Vec<&str> = args.iter().map(String::as_str).collect();
            jafari(&home, &a, Some(&stdin))
        })
    };

    // Unknown host key without a terminal: refused, nothing trusted → 6.
    let o = run(
        vec!["connect".into(), "test".into(), "--password-stdin".into()],
        "pw\n".into(),
    )
    .await
    .unwrap();
    assert_eq!(code(&o), 6, "{:?}", text(&o));
    assert!(text(&o).1.contains(&fp), "the fingerprint is shown");

    // Wrong expected fingerprint: still refused.
    let o = run(
        vec![
            "connect".into(),
            "test".into(),
            "--password-stdin".into(),
            "--accept-host-key".into(),
            "SHA256:wrong".into(),
        ],
        "pw\n".into(),
    )
    .await
    .unwrap();
    assert_eq!(code(&o), 6);

    // Wrong password (non-interactive) → 5; the password never shows up.
    let o = run(
        vec![
            "connect".into(),
            "test".into(),
            "--password-stdin".into(),
            "--accept-host-key".into(),
            fp.clone(),
        ],
        "Wrong-Canary-77\n".into(),
    )
    .await
    .unwrap();
    assert_eq!(code(&o), 5, "{:?}", text(&o));
    let (out, err) = text(&o);
    assert!(!out.contains("Wrong-Canary-77") && !err.contains("Wrong-Canary-77"));

    // The key is trusted now (it matched); a session runs, exit status comes back.
    let o = run(
        vec!["connect".into(), "test".into(), "--password-stdin".into()],
        "pw\necho hello-from-cli\nexit 7\n".into(),
    )
    .await
    .unwrap();
    let (out, err) = text(&o);
    assert!(out.contains("hello-from-cli"), "out {out:?} err {err:?}");
    assert_eq!(code(&o), 7, "{err}");

    // Logs of the CLI never contain the passwords.
    for e in std::fs::read_dir(home.path().join("logs")).unwrap() {
        let t = std::fs::read_to_string(e.unwrap().path()).unwrap_or_default();
        assert!(!t.contains("Wrong-Canary-77"));
    }
    server.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn desktop_commands_through_the_control_channel() {
    let home = tempfile::tempdir().unwrap();
    let c = core(home.path());
    let ws = c
        .save_workspace(
            "ops board".into(),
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
    let server = ControlServer::start(c.clone()).await.unwrap();
    let mut events = c.events().subscribe();
    let home_path = home.path().to_path_buf();
    let o = tokio::task::spawn_blocking(move || jafari(&home_path, &["sessions", "--json"], None))
        .await
        .unwrap();
    assert_eq!(code(&o), 0, "{:?}", text(&o));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&o.stdout).unwrap(),
        serde_json::json!([])
    );

    let home_path = home.path().to_path_buf();
    let o = tokio::task::spawn_blocking(move || {
        jafari(&home_path, &["workspace", "open", "OPS BOARD"], None)
    })
    .await
    .unwrap();
    assert_eq!(code(&o), 0, "{:?}", text(&o));
    let id = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(jafari_core::CoreEvent::WorkspaceOpenRequested { id }) = events.recv().await {
                return id;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(id, ws.id);
    drop(server);
}

/// Team commands in an installation that is not in a team space, on a
/// machine without a keychain (as CI is): everything answers clearly, and
/// nothing needs a network.
#[test]
fn team_commands_without_a_team() {
    let home = tempfile::tempdir().unwrap();
    let o = jafari(home.path(), &["--help"], None);
    assert!(text(&o).0.contains("team"), "help lists team");

    let o = jafari(home.path(), &["team", "status"], None);
    assert_eq!(code(&o), 0);
    assert!(text(&o).0.contains("personal"), "{:?}", text(&o));
    let o = jafari(home.path(), &["team", "status", "--json"], None);
    assert_eq!(code(&o), 0);
    let status: serde_json::Value = serde_json::from_str(&text(&o).0).unwrap();
    assert_eq!(status["mode"], "personal");
    assert_eq!(status["state"], "signedOut");
    assert_eq!(
        status["available"], false,
        "the test runs without a keychain"
    );

    for args in [
        &["team", "servers"][..],
        &["team", "servers", "--refresh", "--json"],
        &["team", "connect", "web-01"],
        &["team", "connect", "web-01", "--user", "deploy"],
    ] {
        let o = jafari(home.path(), args, None);
        assert_eq!(code(&o), 5, "{args:?}: {:?}", text(&o));
        assert!(text(&o).1.contains("team.not_signed_in"), "{:?}", text(&o));
        assert!(text(&o).0.is_empty());
    }

    // Addresses are checked before anything else.
    let o = jafari(
        home.path(),
        &["team", "login", "http://team.example.com"],
        None,
    );
    assert_eq!(code(&o), 2);
    assert!(text(&o).1.contains("team.insecure_url"), "{:?}", text(&o));
    // Without a keychain there is nowhere to keep the device key.
    let o = jafari(
        home.path(),
        &["team", "login", "https://team.invalid"],
        None,
    );
    assert_eq!(code(&o), 5);
    assert!(
        text(&o).1.contains("team.keychain_unavailable"),
        "{:?}",
        text(&o)
    );
    // No secret is taken from the command line.
    let o = jafari(
        home.path(),
        &["team", "login", "https://team.invalid", "--token", "x"],
        None,
    );
    assert_eq!(code(&o), 2);

    let o = jafari(home.path(), &["team", "logout"], None);
    assert_eq!(code(&o), 0);
    assert!(text(&o).1.contains("Not signed in"));
}
