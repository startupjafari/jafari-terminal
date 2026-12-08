//! The system tools (ADR-0024) against a real Linux server: OpenSSH on
//! Alpine in Docker (scripts/test-ssh-openssh.sh; skipped when the fixture
//! is down). Busybox userland, no init system, no sudo: processes, storage
//! and archives work; services say why they cannot.

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::RunOptions;
use jafari_core::remote::registry::{CommandDef, Danger};
use jafari_core::remote::shell::{Cmd, Script};
use jafari_core::remote::system::SudoChoice;
use jafari_core::remote::system::archive::{ArchiveEntryKind, ArchiveFormat};
use jafari_core::remote::system::processes::Signal;
use jafari_core::remote::system::storage::ScanKind;
use jafari_core::security::{KdfParams, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::{Environment, SshProfileInput};
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionState};

static SETUP: CommandDef = CommandDef::action("test.setup", "Подготовка", Danger::Safe);

struct Sink;
impl FrameSink for Sink {
    fn send(&mut self, _: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
}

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

/// Runs fixed shell on the server (test setup only).
async fn sh(core: &Core, sid: &str, script: Script) -> String {
    let out = core
        .remote()
        .run(core.sessions(), sid, &SETUP, script, RunOptions::default())
        .await
        .unwrap();
    assert!(out.success(), "{out:?}");
    out.stdout
}

#[tokio::test]
async fn processes_of_a_busybox_server() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let a = core.processes_list(&sid).await.unwrap();
    assert!(a.proc_fs && a.hz > 0 && a.uptime_secs.is_some());
    assert!(a.processes.iter().any(|p| p.pid == 1));
    let sshd = a
        .processes
        .iter()
        .find(|p| p.command.contains("sshd"))
        .expect("sshd is listed");
    assert!(sshd.cpu_ticks.is_some() && sshd.rss_bytes.is_some() && sshd.started_at.is_some());
    // The listing script itself is left out.
    assert!(!a.processes.iter().any(|p| p.command.contains("@stat")));

    // A process of our own: details, renice, then TERM.
    let pid: u32 = sh(
        &core,
        &sid,
        Script::new().raw("setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $!"),
    )
    .await
    .trim()
    .parse()
    .unwrap();
    let d = core
        .process_detail(&sid, pid, SudoChoice::None)
        .await
        .unwrap();
    assert!(!d.gone && !d.denied, "{d:?}");
    assert_eq!(d.cwd.as_deref(), Some("/home/tester"));
    assert!(d.exe.is_some());
    assert!(
        d.files.iter().any(|f| f.target == "/dev/null"),
        "{:?}",
        d.files
    );
    // Another user's process: denied, not an error.
    // Our own connection's privileged sshd monitor (root): the parent of the
    // `sshd: tester@notty` that runs our commands. It lives as long as this
    // session, unlike other tests' per-connection children; PID 1 (the
    // listener) is refused by the core on purpose.
    let monitor: u32 = sh(
        &core,
        &sid,
        Script::new().raw("awk '{print $4}' /proc/$PPID/stat"),
    )
    .await
    .trim()
    .parse()
    .unwrap();
    let root_sshd = Some(
        a.processes
            .iter()
            .find(|p| p.pid == monitor && p.user == "root")
            .expect("our sshd monitor is listed as root"),
    );
    if let Some(p) = root_sshd {
        let d = core
            .process_detail(&sid, p.pid, SudoChoice::None)
            .await
            .unwrap();
        assert!(d.denied || d.gone, "{d:?}");
    }

    let o = core
        .process_renice(&sid, pid, 5, SudoChoice::None, false)
        .await
        .unwrap_err();
    assert_eq!(
        o.code(),
        "remote.confirmation_required",
        "renice is cautious"
    );
    let o = core
        .process_renice(&sid, pid, 5, SudoChoice::None, true)
        .await
        .unwrap();
    assert!(o.ok, "{o:?}");
    // Raising priority back is refused for a normal user.
    let o = core
        .process_renice(&sid, pid, -5, SudoChoice::None, true)
        .await
        .unwrap();
    assert!(!o.ok && o.needs_root, "{o:?}");

    let o = core
        .process_signal(&sid, &[pid], Signal::Term, SudoChoice::None, true)
        .await
        .unwrap();
    assert!(o.ok, "{o:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let d = core
        .process_detail(&sid, pid, SudoChoice::None)
        .await
        .unwrap();
    assert!(d.gone || d.state == "Z", "{d:?}");
    // Signals to root's processes: refused by the kernel, reported as such.
    if let Some(p) = root_sshd {
        let o = core
            .process_signal(&sid, &[p.pid], Signal::Hup, SudoChoice::None, true)
            .await
            .unwrap();
        assert!(!o.ok && o.needs_root, "{o:?}");
    }
    let audit = core.audit_recent(10).await.unwrap();
    assert!(audit.iter().any(|e| e.command == "processes.terminate"));
}

#[tokio::test]
async fn storage_of_a_busybox_server() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let o = core.storage_overview(&sid).await.unwrap();
    let root = o
        .filesystems
        .iter()
        .find(|f| f.mount == "/")
        .expect("/ is mounted");
    assert!(root.size > 0 && root.used <= root.size);
    assert!(o.filesystems.iter().any(|f| f.pseudo), "proc, sysfs …");

    let u = core
        .storage_usage(&sid, "/usr", SudoChoice::None)
        .await
        .unwrap();
    assert!(u.total_bytes > 0);
    assert!(
        u.entries.iter().any(|e| e.path == "/usr/bin" && e.dir),
        "{u:?}"
    );
    assert!(u.entries.windows(2).all(|w| w[0].bytes >= w[1].bytes));
    // Root's folders are counted as denied, not failed.
    let u = core.storage_usage(&sid, "/root", SudoChoice::None).await;
    assert!(u.is_err() || u.unwrap().denied > 0);

    let dir = "/tmp/jafari-scan";
    sh(
        &core,
        &sid,
        Script::new()
            .cmd(Cmd::new("mkdir").flag("-p").operand(dir).unwrap())
            .raw("&& dd if=/dev/zero of=/tmp/jafari-scan/big.bin bs=1024 count=2048 2>/dev/null && echo x > /tmp/jafari-scan/small"),
    )
    .await;
    let s = core
        .storage_scan(
            &sid,
            ScanKind::LargeFiles,
            Some(dir.into()),
            Some(1),
            SudoChoice::None,
        )
        .await
        .unwrap();
    assert_eq!(s.count, 1, "{s:?}");
    assert_eq!(s.files[0].path, "/tmp/jafari-scan/big.bin");
    assert_eq!(s.files[0].bytes, 2048 * 1024);

    let err = core
        .storage_remove_files(&sid, &["/etc/passwd".into()], SudoChoice::None, true)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "storage.protected");
    let err = core
        .storage_remove_files(
            &sid,
            &["/tmp/jafari-scan/big.bin".into()],
            SudoChoice::None,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), "remote.confirmation_required");
    let r = core
        .storage_remove_files(
            &sid,
            &["/tmp/jafari-scan/big.bin".into()],
            SudoChoice::None,
            true,
        )
        .await
        .unwrap();
    assert!(r.ok, "{r:?}");
    let s = core
        .storage_scan(
            &sid,
            ScanKind::LargeFiles,
            Some(dir.into()),
            Some(1),
            SudoChoice::None,
        )
        .await
        .unwrap();
    assert_eq!(s.count, 0);

    // No Docker on the fixture: a clear error, not a crash.
    assert!(core.storage_docker(&sid, SudoChoice::None).await.is_err());
}

#[tokio::test]
async fn archives_with_busybox_tar() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let base = "/tmp/jafari-arc";
    sh(
        &core,
        &sid,
        Script::new()
            .raw("rm -rf /tmp/jafari-arc && mkdir -p '/tmp/jafari-arc/src/my dir' && echo one > '/tmp/jafari-arc/src/my dir/a b.txt' && echo two > \"/tmp/jafari-arc/src/it's\" && ln -s 'a b.txt' '/tmp/jafari-arc/src/my dir/link'"),
    )
    .await;
    let dest = format!("{base}/src/out.tar.gz");
    let names = ["my dir".to_owned(), "it's".to_owned()];
    let o = core
        .archive_create(
            &sid,
            &format!("{base}/src"),
            &names,
            &dest,
            ArchiveFormat::TarGz,
            SudoChoice::None,
            false,
        )
        .await
        .unwrap();
    assert!(o.ok, "{o:?}");
    // Never over an existing file.
    let o = core
        .archive_create(
            &sid,
            &format!("{base}/src"),
            &names,
            &dest,
            ArchiveFormat::TarGz,
            SudoChoice::None,
            false,
        )
        .await
        .unwrap();
    assert!(!o.ok && o.message.contains("already exists"), "{o:?}");

    let l = core
        .archive_list(&sid, &dest, SudoChoice::None)
        .await
        .unwrap();
    assert!(l.error.is_none() && l.unsafe_paths.is_empty(), "{l:?}");
    assert!(l.entries.iter().any(|e| e.path.ends_with("a b.txt")));
    assert!(
        l.entries
            .iter()
            .any(|e| e.kind == ArchiveEntryKind::Symlink)
    );

    let target = format!("{base}/x");
    let o = core
        .archive_extract(&sid, &dest, &target, false, SudoChoice::None, false)
        .await
        .unwrap();
    assert!(o.ok, "{o:?}");
    let got = sh(
        &core,
        &sid,
        Script::new().raw("cat '/tmp/jafari-arc/x/my dir/a b.txt'"),
    )
    .await;
    assert_eq!(got.trim(), "one");
    // Overwrite is destructive: confirmation first.
    let err = core
        .archive_extract(&sid, &dest, &target, true, SudoChoice::None, false)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "remote.confirmation_required");

    // An archive that climbs out of the folder is refused before writing.
    sh(
        &core,
        &sid,
        Script::new().raw("cd /tmp/jafari-arc && mkdir -p evil/in && echo x > evil/victim && cd evil/in && tar -cf ../../evil.tar ../victim 2>/dev/null; ls /tmp/jafari-arc/evil.tar"),
    )
    .await;
    let l = core
        .archive_list(&sid, &format!("{base}/evil.tar"), SudoChoice::None)
        .await
        .unwrap();
    if !l.unsafe_paths.is_empty() {
        let err = core
            .archive_extract(
                &sid,
                &format!("{base}/evil.tar"),
                &format!("{base}/e"),
                false,
                SudoChoice::None,
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code(), "archive.unsafe");
    }
}

#[tokio::test]
async fn services_without_an_init_system_say_why() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let err = core.services_list(&sid).await.unwrap_err();
    assert_eq!(err.code(), "services.no_manager");
}
