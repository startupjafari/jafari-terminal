//! ТЗ §29 «освобождение ресурсов после закрытия сессии»: closing an SSH
//! session while server tools work on it leaves nothing running — the long
//! command ends at once (not at its deadline), its operation is cancelled,
//! the per-connection limits and cache are gone. Uses the in-process SSH
//! server (runs on every OS): it accepts exec channels but never answers
//! them, which is exactly a long-running remote command.

use std::sync::Arc;
use std::time::{Duration, Instant};

use jafari_core::flow::FrameSink;
use jafari_core::remote::RunOptions;
use jafari_core::remote::ops::OperationState;
use jafari_core::remote::registry::CommandDef;
use jafari_core::remote::shell::{Cmd, Script};
use jafari_core::security::{KdfParams, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::ssh::testing::{HOST_KEY_1, TestServer};
use jafari_core::storage::SshProfileInput;
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionState};

struct Sink;
impl FrameSink for Sink {
    fn send(&mut self, _: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
}

/// A read that would wait two minutes for an answer.
static LONG: CommandDef =
    CommandDef::read("test.long", "Долгое чтение").with_timeout(Duration::from_secs(120));
static POLL: CommandDef = CommandDef::read("test.poll", "Опрос")
    .with_timeout(Duration::from_secs(120))
    .polled();

async fn connected() -> (tempfile::TempDir, Arc<Core>, TestServer, String) {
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
    let server = TestServer::start(HOST_KEY_1, "pw").await;
    let mut input = SshProfileInput::new("test server", "127.0.0.1", "tester");
    input.port = server.port();
    input.connect_timeout_secs = 5;
    let profile = core.create_profile(input).await.unwrap();
    let mut events = core.events().subscribe();
    let info = core
        .sessions()
        .open_ssh(
            SshSpawn {
                profile_id: profile.id,
                cols: 80,
                rows: 24,
                creds: SshCredentials {
                    password: Some(SecretString::new("pw")),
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
                        .reconnect(
                            &info.id,
                            SshCredentials {
                                password: Some(SecretString::new("pw")),
                                ..Default::default()
                            },
                        )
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
    (dir, core, server, info.id)
}

fn script() -> Script {
    Script::new().cmd(Cmd::new("sleep").operand("600").unwrap())
}

#[tokio::test]
async fn closing_a_session_stops_its_commands_and_frees_everything() {
    let (_dir, core, server, sid) = connected().await;
    tokio::spawn(core.housekeeping());

    let run = |def: &'static CommandDef| {
        let core = core.clone();
        let sid = sid.clone();
        tokio::spawn(async move {
            core.remote()
                .run(core.sessions(), &sid, def, script(), RunOptions::default())
                .await
        })
    };
    let slots = core.remote().operations().slots(&sid);
    // Three polls in flight (the in-process server never answers an exec):
    // two run, the third waits for the background lane — a slot stays free.
    let mut running: Vec<_> = (0..3).map(|_| run(&POLL)).collect();
    tokio::time::timeout(Duration::from_secs(10), async {
        while slots.available_permits() > 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the polls started");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(slots.available_permits(), 1, "polls never take every slot");
    // The user's command gets it at once.
    running.push(run(&LONG));
    tokio::time::timeout(Duration::from_secs(10), async {
        while !core
            .remote()
            .operations()
            .list()
            .iter()
            .any(|o| o.command == "test.long" && o.state == OperationState::Running)
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the user's command runs beside the polls");
    drop(slots);
    assert!(core.remote().holds(&sid));

    let closed = Instant::now();
    core.sessions().close(&sid).await.unwrap();
    for r in running {
        let out = tokio::time::timeout(Duration::from_secs(10), r)
            .await
            .expect("the command ended with its session, not at its deadline")
            .unwrap();
        // Cancelled, refused, or cut off without an exit status: never a success.
        if let Ok(o) = &out {
            assert!(!o.success(), "{o:?}");
        }
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while core.remote().holds(&sid) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the engine keeps nothing of a closed session");
    let took = closed.elapsed();
    assert!(took < Duration::from_secs(10), "{took:?}");
    eprintln!("session closed, engine clean in {took:?}");
    let op = core
        .remote()
        .operations()
        .list()
        .into_iter()
        .find(|o| o.command == "test.long")
        .unwrap();
    assert!(!op.state.is_active(), "{:?}", op.state);
    assert!(core.sessions().list().is_empty());
    server.stop();
}
