//! The remote engine against a real Linux server: OpenSSH on Alpine in
//! Docker (scripts/test-ssh-openssh.sh; skipped when the fixture is down).
//! Busybox userland, no systemd, no sudo, no Docker — the "nothing is
//! assumed" case.

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::capabilities::{InitSystem, PackageManager, SudoAccess};
use jafari_core::remote::ops::OperationState;
use jafari_core::remote::registry::{CommandDef, Danger};
use jafari_core::remote::shell::{Cmd, Script};
use jafari_core::remote::{RunOptions, Sudo};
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

static TOUCH: CommandDef = CommandDef::action("test.touch", "Создать файл", Danger::Safe);
static REMOVE: CommandDef = CommandDef::action("test.remove", "Удалить файл", Danger::Destructive);
static LIST: CommandDef = CommandDef::read("test.list", "Список");
static SLEEP: CommandDef = CommandDef::read("test.sleep", "Пауза");
static SLOW: CommandDef =
    CommandDef::read("test.slow", "Медленно").with_timeout(Duration::from_secs(2));

async fn connect(env: Environment) -> Option<(tempfile::TempDir, Arc<Core>, String)> {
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
    input.environment = env;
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
async fn detects_capabilities_of_a_real_server() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let c = core.server_capabilities(&sid, false).await.unwrap();
    assert!(c.posix);
    assert_eq!(c.os, "Linux");
    assert_eq!(c.distro_id, "alpine");
    assert_eq!(c.user, "tester");
    assert_eq!(c.uid, Some(1000));
    assert!(!c.hostname.is_empty());
    assert!(!c.arch.is_empty());
    assert_eq!(c.package_manager, Some(PackageManager::Apk));
    assert_eq!(c.sudo, SudoAccess::Unavailable);
    // A container: PID 1 is sshd's `sh -c`, not an init system.
    assert_ne!(c.init, InitSystem::Systemd);
    assert!(!c.docker.installed);
    assert!(c.sftp, "the fixture has internal-sftp");
    assert!(c.has("ps") && c.has("df"));
    // Cached: the same detection time; refresh probes again.
    let again = core.server_capabilities(&sid, false).await.unwrap();
    assert_eq!(again.detected_at, c.detected_at);
    tokio::time::sleep(Duration::from_millis(5)).await;
    let fresh = core.server_capabilities(&sid, true).await.unwrap();
    assert!(fresh.detected_at > c.detected_at);
}

#[tokio::test]
async fn overview_metrics_from_a_busybox_server() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let a = core.server_metrics(&sid).await.unwrap();
    let cpu = a.cpu.expect("/proc/stat is there");
    assert!(cpu.total > 0 && cpu.idle <= cpu.total);
    assert!(!a.cores.is_empty());
    assert!(a.load.is_some());
    assert!(a.procs_total.unwrap_or(0) > 0);
    let mem = a.mem.expect("/proc/meminfo is there");
    assert!(mem.total > 0 && mem.available <= mem.total);
    assert!(a.uptime_secs.unwrap_or(0.0) > 0.0);
    // Busybox ps: processes without %CPU.
    assert!(!a.top.is_empty());
    assert!(a.top.iter().any(|p| p.command.contains("sshd")));
    // Counters only grow.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let b = core.server_metrics(&sid).await.unwrap();
    assert!(b.at > a.at);
    assert!(b.cpu.unwrap().total >= cpu.total);

    let inv = core.server_inventory(&sid).await.unwrap();
    assert!(inv.mounts.iter().any(|m| m.mount == "/"), "{inv:?}");
    assert_eq!(inv.services, None, "no systemd in the container");
    assert_eq!(inv.containers, None, "no docker");
    // Polls stay out of the operations list.
    assert!(
        core.operations()
            .iter()
            .all(|o| o.command != "system.metrics" && o.command != "system.inventory")
    );
}

#[tokio::test]
async fn hostile_names_reach_the_server_verbatim() {
    let Some((_dir, core, sid)) = connect(Environment::Development).await else {
        return;
    };
    let engine = core.remote();
    let dir = "/tmp/jafari-remote-test";
    let name = format!("{dir}/a b'$(touch pwned)`id`;x");
    let mkdir = Script::new().cmd(Cmd::new("mkdir").flag("-p").operand(dir).unwrap());
    engine
        .run(core.sessions(), &sid, &TOUCH, mkdir, RunOptions::default())
        .await
        .unwrap();
    let touch = Script::new().cmd(Cmd::new("touch").operand(&name).unwrap());
    let out = engine
        .run(core.sessions(), &sid, &TOUCH, touch, RunOptions::default())
        .await
        .unwrap();
    assert!(out.success(), "{out:?}");
    let ls = Script::new().cmd(Cmd::new("ls").flag("-1").operand(dir).unwrap());
    let out = engine
        .run(core.sessions(), &sid, &LIST, ls, RunOptions::default())
        .await
        .unwrap();
    let names: Vec<&str> = out.stdout.lines().collect();
    assert_eq!(names, ["a b'$(touch pwned)`id`;x"], "nothing else ran");

    // A destructive action is refused without confirmation, with a preview.
    let rm = || Script::new().cmd(Cmd::new("rm").flag("-rf").operand(dir).unwrap());
    let err = engine
        .run(core.sessions(), &sid, &REMOVE, rm(), RunOptions::default())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "remote.confirmation_required");
    let jafari_core::CoreError::Domain {
        details: Some(d), ..
    } = &err
    else {
        panic!("{err:?}")
    };
    assert_eq!(d["targets"][0]["environment"], "development");
    assert!(
        d["preview"]
            .as_str()
            .unwrap()
            .contains("rm -rf /tmp/jafari-remote-test")
    );
    let out = engine
        .run(
            core.sessions(),
            &sid,
            &REMOVE,
            rm(),
            RunOptions {
                confirmed: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(out.success());

    // Actions are audited, reads are not.
    let audit = core.audit_recent(10).await.unwrap();
    let ids: Vec<&str> = audit.iter().map(|e| e.command.as_str()).collect();
    assert_eq!(ids, ["test.remove", "test.touch", "test.touch"]);
    assert_eq!(audit[0].outcome, "ok");
    assert_eq!(audit[0].environment, "development");
}

#[tokio::test]
async fn production_asks_even_for_safe_actions() {
    let Some((_dir, core, sid)) = connect(Environment::Production).await else {
        return;
    };
    let touch = Script::new().cmd(
        Cmd::new("touch")
            .operand("/tmp/jafari-prod-marker")
            .unwrap(),
    );
    let err = core
        .remote()
        .run(core.sessions(), &sid, &TOUCH, touch, RunOptions::default())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "remote.confirmation_required");
    // Reads never ask.
    let ls = Script::new().cmd(Cmd::new("ls").operand("/").unwrap());
    assert!(
        core.remote()
            .run(core.sessions(), &sid, &LIST, ls, RunOptions::default())
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn cancel_and_timeout_stop_remote_commands() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let engine = core.remote();
    // Cancel: the operation is listed while it runs and can be stopped.
    let run = engine.run(
        core.sessions(),
        &sid,
        &SLEEP,
        Script::new().raw("sleep 30"),
        RunOptions::default(),
    );
    let cancel = async {
        let id = loop {
            if let Some(op) = engine
                .operations()
                .list()
                .into_iter()
                .find(|o| o.command == "test.sleep" && o.state == OperationState::Running)
            {
                break op.id;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        engine.operations().cancel(&id).unwrap();
    };
    let started = std::time::Instant::now();
    let (r, ()) =
        tokio::time::timeout(Duration::from_secs(10), async { tokio::join!(run, cancel) })
            .await
            .expect("cancel took effect");
    assert_eq!(r.unwrap_err().code(), "remote.cancelled");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(
        engine.operations().list()[0].state,
        OperationState::Cancelled
    );

    // Timeout: a 2 s command limit on a 30 s sleep.
    let r = engine
        .run(
            core.sessions(),
            &sid,
            &SLOW,
            Script::new().raw("sleep 30"),
            RunOptions::default(),
        )
        .await;
    assert_eq!(r.unwrap_err().code(), "remote.timeout");

    // The connection is still usable afterwards.
    let out = engine
        .run(
            core.sessions(),
            &sid,
            &LIST,
            Script::new().raw("echo alive"),
            RunOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(out.stdout.trim(), "alive");
}

#[tokio::test]
async fn sudo_without_sudo_is_a_clear_failure() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let out = core
        .remote()
        .run(
            core.sessions(),
            &sid,
            &LIST,
            Script::new().raw("id -u"),
            RunOptions {
                sudo: Sudo::NonInteractive,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // No sudo on the fixture: the shell reports it (127), nothing ran as root.
    assert_eq!(out.exit_code, Some(127), "{out:?}");
    assert!(!out.stdout.contains('0'));
}

#[tokio::test]
async fn closing_the_session_frees_its_cache() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    core.server_capabilities(&sid, false).await.unwrap();
    core.sessions().close(&sid).await.unwrap();
    let err = core.server_capabilities(&sid, false).await.unwrap_err();
    assert_eq!(err.code(), "not_found", "{err:?}");
}
