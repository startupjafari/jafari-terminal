//! Prepares a Jafari Terminal home for real-window benchmarks (Phase 8,
//! docs/testing/benchmarks): an agent-auth profile for the OpenSSH fixture,
//! its host keys imported from `ssh-keyscan` output, and named workspaces
//! with N SSH tabs each (auto-connect), named so the command palette finds
//! each one unambiguously: "bench 01", "bench 05", "bench 10", "bench 30".
//!
//!   cargo run -p jafari-core --example seed_bench -- <home> <host> <port> <user> <keyscan-file> [auto|webgl|dom]

use jafari_core::storage::{
    AuthMethod, LayoutNode, PaneSpec, SshProfileInput, TabLayout, TerminalRenderer, WorkspaceLayout,
};
use jafari_core::{Core, CoreOptions, Paths};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let (home, host, port, user, keyscan, renderer) = match a.as_slice() {
        [h, ho, p, u, k] => (h, ho, p, u, k, "auto"),
        [h, ho, p, u, k, r] => (h, ho, p, u, k, r.as_str()),
        _ => {
            eprintln!("usage: seed_bench <home> <host> <port> <user> <keyscan-file> [renderer]");
            std::process::exit(2);
        }
    };
    let core = Core::open_with(
        Paths::under(std::path::Path::new(home)),
        CoreOptions {
            use_keychain: false,
            ..Default::default()
        },
    )
    .expect("open core");
    let mut settings = core.settings().await.expect("settings");
    settings.terminal.renderer = match renderer {
        "webgl" => TerminalRenderer::Webgl,
        "dom" => TerminalRenderer::Dom,
        _ => TerminalRenderer::Auto,
    };
    // The bench closes the window with N live sessions and then checks that
    // nothing is left: the «close N sessions?» question would keep it open.
    settings.confirm_close_with_sessions = false;
    core.save_settings(settings).await.expect("save settings");
    let imported = core
        .import_known_hosts(Some(keyscan.into()))
        .await
        .expect("import host keys");
    let mut input = SshProfileInput::new("bench", host, user);
    input.port = port.parse().expect("port");
    input.auth_method = AuthMethod::Agent;
    let profile = core.create_profile(input).await.expect("profile");
    // Password login under another name for the same server: its host key is
    // not trusted yet (CLI prompt tests, tests/manual/cli_pty.py).
    let mut pw = SshProfileInput::new("bench-pw", "localhost", user);
    pw.port = profile.port;
    core.create_profile(pw).await.expect("password profile");
    for (n, name) in [(1usize, "01"), (5, "05"), (10, "10"), (30, "30")] {
        let tabs = (0..n)
            .map(|_| TabLayout {
                title: None,
                color: None,
                pinned: false,
                kind: None,
                root: LayoutNode::Leaf {
                    spec: PaneSpec::Ssh {
                        profile_id: profile.id.clone(),
                    },
                },
                active_pane: 0,
                server: None,
            })
            .collect();
        let layout = WorkspaceLayout {
            version: 1,
            tabs,
            active_tab: 0,
        };
        core.save_workspace(format!("bench {name}"), layout, true)
            .await
            .expect("workspace");
    }
    println!(
        "seeded {home}: profile {}, host keys {imported:?}",
        profile.id
    );
}
