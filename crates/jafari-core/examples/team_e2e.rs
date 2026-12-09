//! The Terminal side of `tests/teams-e2e/run.sh`: the real team client and
//! the real SSH engine of `jafari-core`, driven by one command per line on
//! stdin and answering one JSON object per line on stdout.
//!
//!   cargo run -p jafari-core --example team_e2e -- <data-dir> <team-server-url>
//!
//! Device key, session token and certificate are kept in memory
//! (`CoreOptions::team_keys_in_memory`), so one process is one signed-in
//! Terminal for the whole run and the OS keychain is never touched.
//!
//! Commands:
//!   login                      start a browser login; answers `login` with the
//!                              verification URL and user code, then (after the
//!                              login is approved elsewhere) `signedIn`
//!   status | refresh | renew   the team status (after a sync / a forced renewal)
//!   servers                    the catalog, refreshed
//!   connect <id> <user> <cmd>  open a team session, run one command, close
//!   flush                      deliver queued client events and presence
//!   logout | quit

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::security::KdfParams;
use jafari_core::{Core, CoreError, CoreEvent, CoreOptions, Paths, SessionState};
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};

struct Sink(mpsc::UnboundedSender<Vec<u8>>);

impl FrameSink for Sink {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0.send(frame).map_err(|_| "closed".to_owned())
    }
}

fn say(value: &Value) {
    println!("{value}");
}

fn failure(event: &str, e: &CoreError) -> Value {
    json!({"event": event, "ok": false, "code": e.code(), "message": e.to_string()})
}

fn status_answer(event: &str, result: Result<jafari_core::team::TeamStatus, CoreError>) -> Value {
    match result {
        Ok(status) => json!({"event": event, "ok": true, "status": status}),
        Err(e) => failure(event, &e),
    }
}

/// Opens a session on a team server, runs `command` in its shell and returns
/// what it printed between two markers.
async fn connect(core: &Arc<Core>, server_id: &str, os_user: &str, command: &str) -> Value {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut events = core.events().subscribe();
    let info = match core
        .team_connect(
            server_id.to_owned(),
            os_user.to_owned(),
            120,
            30,
            Box::new(Sink(tx)),
        )
        .await
    {
        Ok(info) => info,
        Err(e) => return failure("connect", &e),
    };
    let id = info.id.clone();
    let settled = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(now) = core.sessions().get(&id)
                && matches!(now.state, SessionState::Connected | SessionState::Error)
            {
                return now;
            }
            match events.recv().await {
                Ok(CoreEvent::SessionChanged { session })
                    if session.id == id
                        && matches!(
                            session.state,
                            SessionState::Connected | SessionState::Error
                        ) =>
                {
                    return *session;
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    })
    .await;
    let answer = match settled {
        Err(_) => json!({"event": "connect", "ok": false, "code": "e2e.timeout",
            "message": "the session neither connected nor failed in 30 s"}),
        Ok(session) if session.state != SessionState::Connected => {
            let error = session.error;
            json!({"event": "connect", "ok": false,
                "code": error.as_ref().map_or("e2e.session_error", |e| e.code.as_str()),
                "message": error.as_ref().map_or("", |e| e.message.as_str())})
        }
        Ok(_) => {
            // The markers are assembled by the remote shell, so the echo of
            // the typed line never matches them.
            let line = format!("echo E2E_\"BEGIN\"; {command}; echo E2E_\"END\"\r");
            if let Err(e) = core.sessions().write(&id, line.into_bytes()).await {
                failure("connect", &e)
            } else {
                let mut text = String::new();
                let read = tokio::time::timeout(Duration::from_secs(20), async {
                    while !text.contains("E2E_END") {
                        let Some(frame) = rx.recv().await else { break };
                        core.ack(&id, frame.len() as u64);
                        text.push_str(&String::from_utf8_lossy(&frame));
                    }
                })
                .await;
                let output = text
                    .split("E2E_BEGIN")
                    .nth(1)
                    .and_then(|rest| rest.split("E2E_END").next())
                    .map(|s| s.trim().replace('\r', ""));
                match (read, output) {
                    (Ok(()), Some(output)) => {
                        json!({"event": "connect", "ok": true, "output": output})
                    }
                    _ => json!({"event": "connect", "ok": false, "code": "e2e.no_output",
                        "message": text.chars().take(400).collect::<String>()}),
                }
            }
        }
    };
    let _ = core.sessions().close(&id).await;
    answer
}

async fn handle(core: &Arc<Core>, server_url: &str, line: &str) -> bool {
    let mut words = line.splitn(4, ' ');
    let team = core.team();
    match words.next().unwrap_or_default() {
        "login" => match team.login_start(server_url).await {
            Ok(info) => {
                say(&json!({"event": "login", "ok": true,
                    "verificationUrl": info.verification_url, "userCode": info.user_code}));
                say(&status_answer("signedIn", team.login_wait().await));
            }
            Err(e) => say(&failure("login", &e)),
        },
        "status" => say(&status_answer("status", team.status().await)),
        "refresh" => {
            // The status is reported even when the sync failed: the failure
            // is part of it (`lastError`).
            let synced = team.refresh().await.err();
            let mut answer = status_answer("refresh", team.status().await);
            if let Some(e) = synced {
                answer["syncError"] = json!({"code": e.code(), "message": e.to_string()});
            }
            say(&answer);
        }
        "renew" => say(&status_answer("renew", team.renew_certificate().await)),
        "servers" => say(&match team.servers(true).await {
            Ok(catalog) => json!({"event": "servers", "ok": true, "servers": catalog.servers}),
            Err(e) => failure("servers", &e),
        }),
        "connect" => {
            let (Some(id), Some(user), Some(command)) = (words.next(), words.next(), words.next())
            else {
                say(
                    &json!({"event": "connect", "ok": false, "code": "e2e.usage",
                    "message": "connect <server id> <os user> <command>"}),
                );
                return true;
            };
            say(&connect(core, id, user, command).await);
        }
        "flush" => {
            let events = team.flush_outbox().await;
            let presence = team.send_presence().await;
            say(
                &json!({"event": "flush", "ok": events.is_ok() && presence.is_ok(),
                "delivered": events.as_ref().ok(),
                "message": events.err().or(presence.err()).map(|e| e.to_string())}),
            );
        }
        "logout" => say(&status_answer("logout", core.team_logout().await)),
        "quit" => return false,
        other => say(&json!({"event": "error", "ok": false, "code": "e2e.usage",
                "message": format!("unknown command {other:?}")})),
    }
    true
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [data_dir, server_url] = args.as_slice() else {
        eprintln!("usage: team_e2e <data-dir> <team-server-url>");
        std::process::exit(2);
    };
    let core = match Core::open_with(
        Paths::under(std::path::Path::new(data_dir)),
        CoreOptions {
            use_keychain: false,
            vault_kdf: KdfParams::insecure_fast_for_tests(),
            team_keys_in_memory: true,
            ..Default::default()
        },
    ) {
        Ok(core) => core,
        Err(e) => {
            eprintln!("cannot open the data folder: {e}");
            std::process::exit(1);
        }
    };
    core.team().set_request_timeout(Duration::from_secs(10));

    // stdin is read on its own thread: the commands arrive one at a time and
    // each is answered before the next is read.
    let (tx, mut lines) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    say(&json!({"event": "ready", "ok": true}));
    while let Some(line) = lines.recv().await {
        let line = line.trim().to_owned();
        if line.is_empty() {
            continue;
        }
        if !handle(&core, server_url, &line).await {
            break;
        }
    }
}
