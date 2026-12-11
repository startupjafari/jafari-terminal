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
//!   catalog                    the cached catalog, as it is
//!   connect <id> <user> <cmd>  open a team session, run one command, close
//!   hold <id> <user> <cmd>     the same, but the session stays open (`hold`
//!                              answers with its id)
//!   held <session id> <secs>   waits up to <secs> for that session to stop
//!                              being connected; answers its state
//!   close <session id>         closes it (also ends its reconnect attempts)
//!   flush                      deliver queued client events and presence
//!   background <ms>            starts the core's own background work, with
//!                              access requests looked at every <ms>, and
//!                              reports every team event as a `watch` line
//!                              (with the status) from then on
//!   request <env> <secs> <why> files an access request
//!   requests                   own access requests
//!   admin                      «Управление командой»: what Terminal would open.
//!                              The answer carries the one-time URL — this is a
//!                              test harness reading its own pipe; the real
//!                              commands never show it
//!   prepare <server id> <host> <port> <user> <key file>
//!                              «Подготовить сервер»: opens an SSH session of a
//!                              personal profile (key login, the host key
//!                              trusted on first use), plans and applies;
//!                              answers with the plan and the outcome
//!   logout | quit

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::security::KdfParams;
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::{AuthMethod, SshProfileInput};
use jafari_core::team::proto::{Environment, phase2::AccessRequestInput};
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
/// what it printed between two markers. With `keep`, the session stays open
/// (its output is drained in the background) and the answer names it.
async fn connect(
    core: &Arc<Core>,
    event: &str,
    server_id: &str,
    os_user: &str,
    command: &str,
    keep: bool,
) -> Value {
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
        Err(e) => return failure(event, &e),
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
        Err(_) => json!({"event": event, "ok": false, "code": "e2e.timeout",
            "message": "the session neither connected nor failed in 30 s"}),
        Ok(session) if session.state != SessionState::Connected => {
            let error = session.error;
            json!({"event": event, "ok": false,
                "code": error.as_ref().map_or("e2e.session_error", |e| e.code.as_str()),
                "message": error.as_ref().map_or("", |e| e.message.as_str())})
        }
        Ok(_) => {
            // The markers are assembled by the remote shell, so the echo of
            // the typed line never matches them.
            let line = format!("echo E2E_\"BEGIN\"; {command}; echo E2E_\"END\"\r");
            if let Err(e) = core.sessions().write(&id, line.into_bytes()).await {
                failure(event, &e)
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
                        // How the session got there (phase 3).
                        let kind = core
                            .sessions()
                            .get(&id)
                            .ok()
                            .and_then(|s| serde_json::to_value(&s.kind).ok())
                            .unwrap_or_default();
                        json!({"event": event, "ok": true, "output": output, "session": id,
                            "gateway": kind["teamGateway"], "recorded": kind["teamRecorded"]})
                    }
                    _ => json!({"event": event, "ok": false, "code": "e2e.no_output",
                        "message": text.chars().take(400).collect::<String>()}),
                }
            }
        }
    };
    if keep && answer["ok"] == json!(true) {
        let drain = Arc::clone(core);
        let id = id.clone();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                drain.ack(&id, frame.len() as u64);
            }
        });
    } else {
        let _ = core.sessions().close(&id).await;
    }
    answer
}

/// «Подготовить сервер» through the core, as the CLI and the Desktop do it:
/// a session of a personal profile, the plan, then the apply.
async fn prepare(core: &Arc<Core>, server_id: &str, words: &[&str]) -> Value {
    let [host, port, user, key] = words else {
        return json!({"event": "prepare", "ok": false, "code": "e2e.usage"});
    };
    let mut input = SshProfileInput::new("e2e-prepare", host, user);
    input.port = port.parse().unwrap_or(22);
    input.auth_method = AuthMethod::Key;
    input.key_path = (*key).to_owned();
    input.auto_reconnect = false;
    let profile = match core.list_profiles().await {
        Ok(list) => list.into_iter().find(|p| p.name == "e2e-prepare"),
        Err(e) => return failure("prepare", &e),
    };
    let profile = match profile {
        Some(p) => p,
        None => match core.create_profile(input).await {
            Ok(p) => p,
            Err(e) => return failure("prepare", &e),
        },
    };
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut events = core.events().subscribe();
    let info = match core
        .sessions()
        .open_ssh(
            SshSpawn {
                profile_id: profile.id.clone(),
                cols: 80,
                rows: 24,
                creds: SshCredentials::default(),
            },
            Box::new(Sink(tx)),
        )
        .await
    {
        Ok(info) => info,
        Err(e) => return failure("prepare", &e),
    };
    let id = info.id.clone();
    {
        let drain = Arc::clone(core);
        let id = id.clone();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                drain.ack(&id, frame.len() as u64);
            }
        });
    }
    let connected = tokio::time::timeout(Duration::from_secs(30), async {
        // The token trusted once. `reconnect` answers before the actor leaves
        // the old error (and `trust_host_key` itself publishes an event), so
        // the same error may still be seen once more: it is stale, not a new
        // failure — wait for the next state.
        let mut trusted: Option<String> = None;
        loop {
            let now = match core.sessions().get(&id) {
                Ok(now) => now,
                Err(e) => return Err(e),
            };
            match now.state {
                SessionState::Connected => return Ok(()),
                SessionState::Error => {
                    let error = now.error.unwrap_or_else(|| jafari_core::ErrorPayload {
                        code: "e2e.session_error".into(),
                        message: String::new(),
                        details: None,
                    });
                    // The fixture's host key is new to this data folder:
                    // trusted once, as a person would on first use.
                    let token = error
                        .details
                        .as_ref()
                        .and_then(|d| d["token"].as_str())
                        .map(str::to_owned);
                    match token {
                        Some(token) if trusted.as_deref() == Some(token.as_str()) => {}
                        Some(token) if trusted.is_none() => {
                            core.trust_host_key(&token).await?;
                            trusted = Some(token);
                            core.sessions()
                                .reconnect(&id, SshCredentials::default())
                                .await?;
                        }
                        _ => {
                            return Err(CoreError::domain(
                                "e2e.session_error",
                                format!("{} [{}]", error.message, error.code),
                            ));
                        }
                    }
                }
                _ => {}
            }
            match events.recv().await {
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err(CoreError::domain("e2e.timeout", "no connection in 30 s")));
    let answer = match connected {
        Err(e) => failure("prepare", &e),
        Ok(()) => match core.team_prepare_plan(&id, server_id).await {
            Err(e) => failure("prepare", &e),
            Ok(plan) => {
                // Progress events of this run, in order.
                let mut progress = core.events().subscribe();
                let applied = core
                    .team_prepare_apply(&id, server_id, SudoChoice::None, true)
                    .await;
                let mut steps = Vec::new();
                while let Ok(event) = progress.try_recv() {
                    if let CoreEvent::TeamPrepareProgress { progress } = event {
                        steps.push(serde_json::to_value(progress.step).unwrap_or_default());
                    }
                }
                match applied {
                    Ok(outcome) => json!({"event": "prepare", "ok": true, "plan": plan,
                        "outcome": outcome, "steps": steps}),
                    Err(e) => {
                        let payload = e.payload();
                        json!({"event": "prepare", "ok": false, "code": payload.code,
                            "message": payload.message, "details": payload.details,
                            "plan": plan, "steps": steps})
                    }
                }
            }
        },
    };
    let _ = core.sessions().close(&id).await;
    answer
}

/// Waits up to `secs` for a session to stop being connected.
async fn held(core: &Arc<Core>, id: &str, secs: u64) -> Value {
    let mut events = core.events().subscribe();
    let state = |core: &Arc<Core>| {
        core.sessions()
            .get(id)
            .map_or_else(|_| "closed".to_owned(), |s| format!("{:?}", s.state))
    };
    let _ = tokio::time::timeout(Duration::from_secs(secs), async {
        loop {
            if state(core) != "Connected" {
                return;
            }
            match events.recv().await {
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    })
    .await;
    json!({"event": "held", "ok": true, "state": state(core)})
}

/// Reports team events (and the status they lead to) as `watch` lines.
fn watch(core: &Arc<Core>) {
    let mut events = core.events().subscribe();
    let core = Arc::clone(core);
    tokio::spawn(async move {
        loop {
            let kind = match events.recv().await {
                Ok(CoreEvent::TeamAccessChanged) => "teamAccessChanged",
                Ok(CoreEvent::TeamCatalogChanged) => "teamCatalogChanged",
                Ok(CoreEvent::TeamStatusChanged { .. }) => "teamStatusChanged",
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            };
            if let Ok(status) = core.team().status().await {
                say(&json!({"event": "watch", "ok": true, "kind": kind, "status": status}));
            }
        }
    });
}

fn environment(word: &str) -> Option<Environment> {
    serde_json::from_value(json!(word)).ok()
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
            Ok(catalog) => json!({"event": "servers", "ok": true, "servers": catalog.servers,
                "routes": catalog.routes}),
            Err(e) => failure("servers", &e),
        }),
        "catalog" => say(&match team.servers(false).await {
            Ok(catalog) => json!({"event": "catalog", "ok": true, "servers": catalog.servers}),
            Err(e) => failure("catalog", &e),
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
            say(&connect(core, "connect", id, user, command, false).await);
        }
        "hold" => {
            let (Some(id), Some(user), Some(command)) = (words.next(), words.next(), words.next())
            else {
                say(&json!({"event": "hold", "ok": false, "code": "e2e.usage"}));
                return true;
            };
            say(&connect(core, "hold", id, user, command, true).await);
        }
        "close" => {
            let id = words.next().unwrap_or_default();
            let closed = core.sessions().close(id).await;
            say(&json!({"event": "close", "ok": closed.is_ok()}));
        }
        "held" => {
            let id = words.next().unwrap_or_default();
            let secs = words.next().and_then(|w| w.parse().ok()).unwrap_or(30);
            say(&held(core, id, secs).await);
        }
        "background" => {
            let ms = words.next().and_then(|w| w.parse().ok()).unwrap_or(30_000);
            team.set_access_poll_interval(Duration::from_millis(ms));
            watch(core);
            team.start_background();
            say(&json!({"event": "background", "ok": true}));
        }
        "request" => {
            let (Some(env), Some(secs), Some(reason)) = (words.next(), words.next(), words.next())
            else {
                say(&json!({"event": "request", "ok": false, "code": "e2e.usage"}));
                return true;
            };
            let input = AccessRequestInput {
                environment: environment(env),
                group_id: None,
                duration_secs: secs.parse().unwrap_or(0),
                reason: reason.to_owned(),
            };
            say(&match team.access_request(input).await {
                Ok(request) => json!({"event": "request", "ok": true, "request": request}),
                Err(e) => failure("request", &e),
            });
        }
        "requests" => say(&match team.access_requests().await {
            Ok(list) => json!({"event": "requests", "ok": true, "requests": list}),
            Err(e) => failure("requests", &e),
        }),
        "admin" => say(&match team.admin_link().await {
            Ok(link) => json!({"event": "admin", "ok": true,
                "signedIn": link.opened.signed_in, "reason": link.opened.reason,
                "url": link.url.expose()}),
            Err(e) => failure("admin", &e),
        }),
        "flush" => {
            let events = team.flush_outbox().await;
            let presence = team.send_presence().await;
            say(
                &json!({"event": "flush", "ok": events.is_ok() && presence.is_ok(),
                "delivered": events.as_ref().ok(),
                "message": events.err().or(presence.err()).map(|e| e.to_string())}),
            );
        }
        "prepare" => {
            let server_id = words.next().unwrap_or_default().to_owned();
            let rest: Vec<&str> = words.flat_map(|w| w.split(' ')).collect();
            say(&prepare(core, &server_id, &rest).await);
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
