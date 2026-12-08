//! SFTP against real OpenSSH in Docker (scripts/test-ssh-openssh.sh).

use std::sync::Arc;
use std::time::Duration;

use jafari_security::SecretString;
use jafari_sftp::{
    ConflictPolicy, EntryKind, RemoteFs, SftpError, TransferInfo, TransferQueue, TransferState,
};
use jafari_ssh::{Auth, Connection, HostKeyVerifier, Options, ServerKey, Target, Verification};

/// Test-only: the fixture's keys are regenerated per run.
struct TrustFixture;
impl HostKeyVerifier for TrustFixture {
    fn verify(&self, _: &str, _: u16, _: &ServerKey) -> Verification {
        Verification::Trusted
    }
}

static GATE: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

struct Fx {
    conn: Connection,
    fs: RemoteFs,
    container: String,
}

async fn fixture() -> Option<Fx> {
    let host = std::env::var("JAFARI_TERMINAL_SSH_ADDR_HOST").ok()?;
    let port: u16 = std::env::var("JAFARI_TERMINAL_SSH_ADDR_PORT")
        .ok()?
        .parse()
        .ok()?;
    let target = Target {
        host,
        port,
        username: std::env::var("JAFARI_TERMINAL_SSH_USER").ok()?,
        auth: Auth::Password(Some(SecretString::new(
            std::env::var("JAFARI_TERMINAL_SSH_PASSWORD").ok()?,
        ))),
    };
    let conn = Connection::open(&target, None, &Options::default(), Arc::new(TrustFixture))
        .await
        .ok()?;
    let fs = RemoteFs::connect(conn.sftp_stream().await.ok()?)
        .await
        .ok()?;
    Some(Fx {
        conn,
        fs,
        container: std::env::var("JAFARI_TERMINAL_SSH_BASTION_CONTAINER").ok()?,
    })
}

/// Takes the gate first, then connects: a server restart in an exclusive
/// test can never kill a session another test already holds.
macro_rules! fx {
    ($gate:expr) => {
        match fixture().await {
            Some(f) => f,
            None => {
                eprintln!("SKIP: OpenSSH fixture not running (scripts/test-ssh-openssh.sh)");
                return;
            }
        }
    };
}

fn queue() -> TransferQueue {
    TransferQueue::new(3, |_: &TransferInfo| {})
}

/// Deterministic incompressible data.
fn data(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect()
}

async fn wait(q: &TransferQueue, id: &str, limit: Duration) -> TransferInfo {
    tokio::time::timeout(limit, async {
        loop {
            let t = q.get(id).unwrap();
            if t.state.is_finished() || t.state == TransferState::Conflict {
                return t;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("transfer {id} did not finish: {:?}", q.get(id)))
}

async fn scratch(fx: &Fx, name: &str) -> String {
    let dir = format!("{}/{name}", fx.fs.home());
    let _ = fx.fs.remove(&dir).await;
    fx.fs.mkdir(fx.fs.home(), name).await.unwrap()
}

#[tokio::test]
async fn browse_and_file_operations_with_unicode() {
    let _g = GATE.read().await;
    let fx = fx!(());
    let dir = scratch(&fx, "ops-тест").await;
    let sub = fx.fs.mkdir(&dir, "папка 🚀").await.unwrap();
    assert!(matches!(
        fx.fs.mkdir(&dir, "папка 🚀").await,
        Err(SftpError::Exists(_))
    ));
    assert!(matches!(
        fx.fs.mkdir(&dir, "../escape").await,
        Err(SftpError::InvalidPath(_))
    ));
    assert!(matches!(
        fx.fs.list("relative/path").await,
        Err(SftpError::InvalidPath(_))
    ));
    let renamed = fx.fs.rename(&sub, "новое имя").await.unwrap();
    assert!(renamed.ends_with("/новое имя"));
    fx.fs.chmod(&renamed, 0o700).await.unwrap();
    let list = fx.fs.list(&dir).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(
        (list[0].name.as_str(), list[0].kind, list[0].permissions),
        ("новое имя", EntryKind::Dir, Some(0o700))
    );
    assert!(matches!(
        fx.fs.list("/root").await,
        Err(SftpError::PermissionDenied(_))
    ));
    assert!(matches!(
        fx.fs.list("/no/such/dir").await,
        Err(SftpError::NotFound(_))
    ));
    fx.fs.remove(&dir).await.unwrap();
    assert!(!fx.fs.exists(&dir).await.unwrap());
}

#[tokio::test]
async fn upload_download_small_large_and_directories() {
    let _g = GATE.read().await;
    let fx = fx!(());
    let dir = scratch(&fx, "xfer").await;
    let local = tempfile::tempdir().unwrap();
    let big = data(32 << 20, 7);
    std::fs::write(local.path().join("big.bin"), &big).unwrap();
    std::fs::write(local.path().join("small отчёт.txt"), b"hello").unwrap();
    std::fs::create_dir_all(local.path().join("tree/a/b")).unwrap();
    std::fs::write(local.path().join("tree/a/b/deep.txt"), b"deep").unwrap();
    std::fs::create_dir(local.path().join("tree/empty")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("/etc", local.path().join("tree/link-to-etc")).unwrap();

    let q = queue();
    let mut ids = Vec::new();
    for name in ["big.bin", "small отчёт.txt", "tree"] {
        let p = local.path().join(name).display().to_string();
        ids.extend(
            q.upload("b1", &fx.fs, &p, &dir, ConflictPolicy::Ask)
                .await
                .unwrap()
                .into_iter()
                .map(|t| t.id),
        );
    }
    assert_eq!(ids.len(), 3, "the link inside tree/ is not followed");
    let started = std::time::Instant::now();
    for id in &ids {
        let t = wait(&q, id, Duration::from_secs(60)).await;
        assert_eq!(t.state, TransferState::Done, "{t:?}");
    }
    eprintln!("upload 32 MiB + 2 small: {:?}", started.elapsed());
    let listing: Vec<_> = fx
        .fs
        .list(&dir)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert!(
        !listing.iter().any(|n| n.contains("jafari-terminal-part")),
        "no temp files left: {listing:?}"
    );
    assert_eq!(
        fx.fs
            .list(&format!("{dir}/tree/empty"))
            .await
            .unwrap()
            .len(),
        0,
        "empty dir created"
    );

    // And back down into a fresh directory.
    let back = tempfile::tempdir().unwrap();
    let t = q
        .download(
            "b1",
            &fx.fs,
            &format!("{dir}/big.bin"),
            &back.path().display().to_string(),
            ConflictPolicy::Ask,
        )
        .await
        .unwrap();
    let done = wait(&q, &t[0].id, Duration::from_secs(60)).await;
    assert_eq!(done.state, TransferState::Done);
    assert!(
        std::fs::read(back.path().join("big.bin")).unwrap() == big,
        "32 MiB identical after the round trip"
    );
    let t = q
        .download(
            "b1",
            &fx.fs,
            &format!("{dir}/tree"),
            &back.path().display().to_string(),
            ConflictPolicy::Ask,
        )
        .await
        .unwrap();
    for x in t {
        assert_eq!(
            wait(&q, &x.id, Duration::from_secs(30)).await.state,
            TransferState::Done
        );
    }
    assert_eq!(
        std::fs::read(back.path().join("tree/a/b/deep.txt")).unwrap(),
        b"deep"
    );
    assert!(back.path().join("tree/empty").is_dir());
    fx.fs.remove(&dir).await.unwrap();
}

#[tokio::test]
async fn conflicts_ask_skip_overwrite_rename() {
    let _g = GATE.read().await;
    let fx = fx!(());
    let dir = scratch(&fx, "conflicts").await;
    let local = tempfile::tempdir().unwrap();
    let f = local.path().join("same.txt");
    std::fs::write(&f, b"v1").unwrap();
    let q = queue();
    let up = |p: ConflictPolicy| {
        let q = q.clone();
        let fs = fx.fs.clone();
        let f = f.display().to_string();
        let dir = dir.clone();
        async move { q.upload("b1", &fs, &f, &dir, p).await.unwrap().remove(0) }
    };
    assert_eq!(
        wait(
            &q,
            &up(ConflictPolicy::Ask).await.id,
            Duration::from_secs(10)
        )
        .await
        .state,
        TransferState::Done
    );
    std::fs::write(&f, b"v2-longer").unwrap();
    let asking = up(ConflictPolicy::Ask).await;
    assert_eq!(
        wait(&q, &asking.id, Duration::from_secs(10)).await.state,
        TransferState::Conflict
    );
    assert!(q.resolve(&asking.id, ConflictPolicy::Rename));
    let renamed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let t = q.get(&asking.id).unwrap();
            if t.state.is_finished() {
                return t;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(renamed.state, TransferState::Done);
    assert!(
        renamed.remote_path.ends_with("/same (1).txt"),
        "{}",
        renamed.remote_path
    );
    assert_eq!(
        wait(
            &q,
            &up(ConflictPolicy::Skip).await.id,
            Duration::from_secs(10)
        )
        .await
        .state,
        TransferState::Skipped
    );
    assert_eq!(
        wait(
            &q,
            &up(ConflictPolicy::Overwrite).await.id,
            Duration::from_secs(10)
        )
        .await
        .state,
        TransferState::Done
    );
    let (out, _) = fx
        .conn
        .exec(&format!("cat '{dir}/same.txt'"))
        .await
        .unwrap();
    assert_eq!(out, "v2-longer");
    fx.fs.remove(&dir).await.unwrap();
}

#[tokio::test]
async fn cancel_leaves_no_partial_files_and_retry_completes() {
    let _g = GATE.read().await;
    let fx = fx!(());
    let dir = scratch(&fx, "cancel").await;
    let local = tempfile::tempdir().unwrap();
    let f = local.path().join("huge.bin");
    std::fs::write(&f, data(2 << 20, 3)).unwrap();
    let q = Arc::new_cyclic(|weak: &std::sync::Weak<TransferQueue>| {
        let weak = weak.clone();
        TransferQueue::new(1, move |info| {
            if info.attempts == 1 && info.state == TransferState::Running && info.transferred > 0 {
                assert!(weak.upgrade().unwrap().cancel(&info.id));
            }
        })
    });
    let t = q
        .upload(
            "b1",
            &fx.fs,
            &f.display().to_string(),
            &dir,
            ConflictPolicy::Ask,
        )
        .await
        .unwrap()
        .remove(0);
    assert_eq!(
        wait(&q, &t.id, Duration::from_secs(10)).await.state,
        TransferState::Cancelled
    );
    assert!(
        fx.fs.list(&dir).await.unwrap().is_empty(),
        "neither the file nor its .part remain"
    );
    q.retry(&t.id, None).unwrap();
    assert_eq!(
        wait(&q, &t.id, Duration::from_secs(60)).await.state,
        TransferState::Done
    );
    assert_eq!(
        fx.fs.stat(&format!("{dir}/huge.bin")).await.unwrap().size,
        2 << 20
    );
    fx.fs.remove(&dir).await.unwrap();
}

#[tokio::test]
async fn permission_denied_and_symlinks() {
    let _g = GATE.read().await;
    let fx = fx!(());
    let local = tempfile::tempdir().unwrap();
    let f = local.path().join("x.txt");
    std::fs::write(&f, b"x").unwrap();
    let q = queue();
    let t = q
        .upload(
            "b1",
            &fx.fs,
            &f.display().to_string(),
            "/etc",
            ConflictPolicy::Overwrite,
        )
        .await
        .unwrap()
        .remove(0);
    let failed = wait(&q, &t.id, Duration::from_secs(10)).await;
    assert_eq!(failed.state, TransferState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("sftp.permission_denied"),
        "{failed:?}"
    );

    let dir = scratch(&fx, "links").await;
    fx.conn
        .exec(&format!(
            "cd '{dir}' && echo data > real.txt && ln -s real.txt file-link && ln -s /etc dir-link"
        ))
        .await
        .unwrap();
    let list = fx.fs.list(&dir).await.unwrap();
    let link = list.iter().find(|e| e.name == "dir-link").unwrap();
    assert_eq!(
        (link.kind, link.link_target.as_deref()),
        (EntryKind::Symlink, Some("/etc"))
    );
    // Recursive download does not follow links (no copy of /etc).
    let back = tempfile::tempdir().unwrap();
    for x in q
        .download(
            "b1",
            &fx.fs,
            &dir,
            &back.path().display().to_string(),
            ConflictPolicy::Ask,
        )
        .await
        .unwrap()
    {
        wait(&q, &x.id, Duration::from_secs(10)).await;
    }
    assert!(back.path().join("links/real.txt").exists());
    assert!(!back.path().join("links/dir-link").exists());
    // A selected link to a file downloads its target's content.
    let t = q
        .download(
            "b1",
            &fx.fs,
            &format!("{dir}/file-link"),
            &back.path().display().to_string(),
            ConflictPolicy::Overwrite,
        )
        .await
        .unwrap();
    wait(&q, &t[0].id, Duration::from_secs(10)).await;
    assert_eq!(
        std::fs::read(back.path().join("file-link")).unwrap(),
        b"data\n"
    );
    // Deleting the link keeps the target.
    fx.fs.remove(&link.path).await.unwrap();
    assert!(fx.fs.exists("/etc/passwd").await.unwrap());
    fx.fs.remove(&dir).await.unwrap();
}

/// The connection dies in the middle of a transfer (server restarted):
/// the transfer fails cleanly and a retry on a new session completes.
#[tokio::test]
async fn connection_drop_then_retry_on_new_session() {
    let _g = GATE.write().await;
    let fx = fx!(());
    let dir = scratch(&fx, "drop").await;
    let local = tempfile::tempdir().unwrap();
    let f = local.path().join("payload.bin");
    std::fs::write(&f, data(96 << 20, 11)).unwrap();
    let q = queue();
    let t = q
        .upload(
            "b1",
            &fx.fs,
            &f.display().to_string(),
            &dir,
            ConflictPolicy::Overwrite,
        )
        .await
        .unwrap()
        .remove(0);
    tokio::time::timeout(Duration::from_secs(20), async {
        while q.get(&t.id).unwrap().transferred < (2 << 20) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        std::process::Command::new("docker")
            .args(["restart", "-t", "0", &fx.container])
            .status()
            .unwrap()
            .success()
    );
    let failed = wait(&q, &t.id, Duration::from_secs(45)).await;
    assert_eq!(failed.state, TransferState::Failed, "{failed:?}");
    assert_eq!(
        failed.error_code.as_deref(),
        Some("sftp.disconnected"),
        "{failed:?}"
    );
    // Reconnect (container keeps its host keys and files on restart).
    let mut fresh = None;
    for _ in 0..50 {
        if let Some(f) = fixture().await {
            fresh = Some(f);
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let fresh = fresh.expect("server back");
    q.retry(&t.id, Some(fresh.fs.clone())).unwrap();
    assert_eq!(
        wait(&q, &t.id, Duration::from_secs(90)).await.state,
        TransferState::Done
    );
    let names: Vec<_> = fresh
        .fs
        .list(&dir)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert_eq!(
        names,
        ["payload.bin"],
        "the interrupted .part was replaced, not left behind"
    );
    fresh.fs.remove(&dir).await.unwrap();
}
