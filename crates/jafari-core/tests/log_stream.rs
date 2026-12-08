//! The streaming engine (`tail -F`, follow, stop) and the Log Viewer's
//! sources against a real server: OpenSSH on Alpine in Docker
//! (scripts/test-ssh-openssh.sh; skipped when the fixture is down). Busybox
//! `tail`, no journald, no Docker.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::RunOptions;
use jafari_core::remote::logs::{JournalAccess, LogQuery};
use jafari_core::remote::registry::{CommandDef, Danger};
use jafari_core::remote::shell::Script;
use jafari_core::security::{KdfParams, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::{Environment, SshProfileInput};
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionState};
use serde_json::{Value, json};

struct Sink;
impl FrameSink for Sink {
    fn send(&mut self, _: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
}

/// Collects a stream's frames as JSON.
#[derive(Clone, Default)]
struct Frames(Arc<Mutex<Vec<Value>>>);
impl FrameSink for Frames {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&frame).unwrap());
        Ok(())
    }
}
impl Frames {
    fn texts(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|f| f["type"] == "lines")
            .flat_map(|f| f["lines"].as_array().unwrap().clone())
            .map(|l| l["text"].as_str().unwrap().to_owned())
            .collect()
    }
    fn end(&self) -> Option<Value> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|f| f["type"] == "end")
            .cloned()
    }
    async fn wait(&self, what: &str, until: impl Fn(&Self) -> bool) {
        tokio::time::timeout(Duration::from_secs(15), async {
            while !until(self) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}: {:?}", self.0.lock().unwrap()));
    }
}

static WRITE: CommandDef = CommandDef::action("test.write", "Запись в журнал", Danger::Safe);

async fn shell(core: &Core, sid: &str, script: &'static str) {
    let out = core
        .remote()
        .run(
            core.sessions(),
            sid,
            &WRITE,
            Script::new().raw(script),
            RunOptions::default(),
        )
        .await
        .unwrap();
    assert!(out.success(), "{out:?}");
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

fn query(v: Value) -> LogQuery {
    serde_json::from_value(v).unwrap()
}

#[tokio::test]
async fn follows_a_file_through_rotation_and_stops() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    shell(
        &core,
        &sid,
        "rm -f /tmp/jt-app.log /tmp/jt-app.log.1; printf 'old 1\\nold 2\\nold 3\\n' > /tmp/jt-app.log",
    )
    .await;
    let frames = Frames::default();
    let id = core
        .log_stream_start(
            &sid,
            query(json!({
                "source": { "type": "file", "path": "/tmp/jt-app.log" },
                "tail": 2, "follow": true, "since": null, "until": null
            })),
            Box::new(frames.clone()),
        )
        .await
        .unwrap();
    // History first: the last two lines.
    frames
        .wait("history", |f| f.texts() == ["old 2", "old 3"])
        .await;
    shell(&core, &sid, "echo 'ERROR new {\"a\":1}' >> /tmp/jt-app.log").await;
    frames.wait("a new line", |f| f.texts().len() == 3).await;
    // Rotation: the file is moved away and a new one starts (tail -F
    // reopens it by name).
    shell(
        &core,
        &sid,
        "mv /tmp/jt-app.log /tmp/jt-app.log.1; sleep 1; echo 'after rotation' > /tmp/jt-app.log",
    )
    .await;
    frames
        .wait("the rotated file", |f| {
            f.texts().iter().any(|t| t == "after rotation")
        })
        .await;
    let lines: Vec<Value> = frames.0.lock().unwrap().clone();
    let error_line = lines
        .iter()
        .filter(|f| f["type"] == "lines")
        .flat_map(|f| f["lines"].as_array().unwrap().clone())
        .find(|l| l["text"].as_str().unwrap().starts_with("ERROR"))
        .unwrap();
    assert_eq!(error_line["level"], "error");
    // Stop: the remote tail ends and the last frame says it was stopped.
    assert!(core.log_stream_stop(&id));
    frames.wait("the end", |f| f.end().is_some()).await;
    let end = frames.end().unwrap();
    assert_eq!(end["cancelled"], true, "{end}");
    assert!(end["error"].is_null(), "{end}");
    assert!(!core.log_stream_stop(&id), "already ended");
    assert_eq!(core.remote().streams().count(&sid), 0);
}

#[tokio::test]
async fn a_read_without_follow_ends_by_itself() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    shell(&core, &sid, "seq 1 2000 > /tmp/jt-seq.log").await;
    let frames = Frames::default();
    core.log_stream_start(
        &sid,
        query(json!({
            "source": { "type": "file", "path": "/tmp/jt-seq.log" },
            "tail": 1500, "follow": false, "since": null, "until": null
        })),
        Box::new(frames.clone()),
    )
    .await
    .unwrap();
    frames.wait("the end", |f| f.end().is_some()).await;
    let texts = frames.texts();
    assert_eq!(texts.len(), 1500);
    assert_eq!(texts.first().map(String::as_str), Some("501"));
    assert_eq!(texts.last().map(String::as_str), Some("2000"));
    let end = frames.end().unwrap();
    assert_eq!(end["exitCode"], 0);
    assert_eq!(end["cancelled"], false);
}

#[tokio::test]
async fn failures_are_named_in_the_last_frame() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    // A missing file.
    let frames = Frames::default();
    core.log_stream_start(
        &sid,
        query(json!({
            "source": { "type": "file", "path": "/tmp/jt-missing.log" },
            "tail": 10, "follow": false, "since": null, "until": null
        })),
        Box::new(frames.clone()),
    )
    .await
    .unwrap();
    frames.wait("the end", |f| f.end().is_some()).await;
    let end = frames.end().unwrap();
    assert_eq!(end["error"]["code"], "remote.not_found", "{end}");

    // No journald on Alpine.
    let frames = Frames::default();
    core.log_stream_start(
        &sid,
        query(json!({
            "source": { "type": "journal", "unit": null, "priority": null },
            "tail": 10, "follow": true, "since": null, "until": null
        })),
        Box::new(frames.clone()),
    )
    .await
    .unwrap();
    frames.wait("the end", |f| f.end().is_some()).await;
    assert!(!frames.end().unwrap()["error"].is_null());

    // Hostile input never reaches a shell.
    let err = core
        .log_stream_start(
            &sid,
            query(json!({
                "source": { "type": "file", "path": "relative;rm -rf /" },
                "tail": 10, "follow": false, "since": null, "until": null
            })),
            Box::new(Frames::default()),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), "validation.invalid");
}

#[tokio::test]
async fn streams_per_server_are_limited_and_end_with_the_session() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    shell(&core, &sid, "touch /tmp/jt-limit.log").await;
    let q = || {
        query(json!({
            "source": { "type": "file", "path": "/tmp/jt-limit.log" },
            "tail": 0, "follow": true, "since": null, "until": null
        }))
    };
    let mut all = vec![];
    for _ in 0..jafari_core::remote::stream::MAX_STREAMS_PER_SESSION {
        let f = Frames::default();
        core.log_stream_start(&sid, q(), Box::new(f.clone()))
            .await
            .unwrap();
        all.push(f);
    }
    let err = core
        .log_stream_start(&sid, q(), Box::new(Frames::default()))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "remote.too_many_streams");
    // The session goes: every stream ends.
    core.remote().forget(&sid);
    for f in &all {
        f.wait("the end", |f| f.end().is_some()).await;
    }
    assert_eq!(core.remote().streams().count(&sid), 0);
}

#[tokio::test]
async fn log_sources_of_a_busybox_server() {
    let Some((_dir, core, sid)) = connect().await else {
        return;
    };
    let s = core.log_sources(&sid).await.unwrap();
    assert_eq!(s.journal, JournalAccess::None);
    // Whatever /var/log holds there, every entry is an absolute path.
    assert!(s.files.iter().all(|f| f.path.starts_with("/var/log/")));
}
