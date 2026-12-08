//! Runbooks (ADR-0032) against a real Linux server: OpenSSH on Alpine in
//! Docker (scripts/test-ssh-openssh.sh; skipped when the fixture is down).
//!
//! NOT RUN in the s7c stage («не прогонялось»): the stage brief forbids
//! starting the fixture. It compiles with the crate's tests; run it by hand
//! after the merge together with the other fixture tests.
//!
//! Busybox userland, no init system, no sudo: a port check and a wait run
//! end to end; a service step is refused at planning with the reason.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::automation::{
    PlanTarget, RunInfo, RunStatus, RunbookInput, StepStatus, Value,
};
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

fn runbook(name: &str, steps: serde_json::Value) -> RunbookInput {
    serde_json::from_value(serde_json::json!({
        "name": name,
        "params": [{ "name": "port", "label": "Port", "kind": "number", "default": 22 }],
        "steps": steps,
        "parallel": 1,
    }))
    .unwrap()
}

fn target(session_id: &str) -> Vec<PlanTarget> {
    vec![serde_json::from_value(serde_json::json!({ "sessionId": session_id })).unwrap()]
}

async fn finished(core: &Core, run_id: &str) -> RunInfo {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let runs = core.automation_runs().await.unwrap();
            if let Some(r) = runs.into_iter().find(|r| r.id == run_id)
                && r.status != RunStatus::Running
            {
                return r;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("the run finished")
}

#[tokio::test]
async fn a_runbook_runs_on_a_real_server_and_lands_in_history() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let rb = core
        .automation_runbook_save(
            None,
            runbook(
                "Порт SSH",
                serde_json::json!([
                    { "id": "a", "command": "automation.wait",
                      "fields": { "seconds": { "type": "value", "value": 1 } } },
                    { "id": "b", "command": "net.port_check",
                      "fields": { "ports": { "type": "param", "name": "port" } },
                      "expect": { "fact": "allOpen", "op": "eq", "value": true } },
                ]),
            ),
        )
        .await
        .unwrap();
    let plan = core
        .automation_plan(rb.id.clone(), BTreeMap::new(), target(&sid))
        .await
        .unwrap();
    assert!(plan.runnable, "{plan:?}");
    assert!(!plan.needs_confirmation, "reads on a non-production server");
    let run = core.automation_start(&plan.id, false, None).unwrap();
    let done = finished(&core, &run.id).await;
    assert_eq!(done.status, RunStatus::Succeeded, "{done:?}");
    let steps = &done.targets[0].steps;
    assert!(steps.iter().all(|s| s.status == StepStatus::Ok));
    assert!(
        steps[1]
            .facts
            .iter()
            .any(|f| f.name == "open" && f.value == Value::Number(1))
    );
    // The audit names the runbook and the server once per server.
    let audit = core.remote().audit().recent(20).await.unwrap();
    assert!(audit.iter().any(|e| e.command == "automation.run"));
}

#[tokio::test]
async fn a_server_without_systemd_refuses_service_steps_at_planning() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let rb = core
        .automation_runbook_save(
            None,
            runbook(
                "Службы",
                serde_json::json!([
                    { "id": "a", "command": "services.restart",
                      "fields": { "unit": { "type": "value", "value": "sshd.service" } } },
                    { "id": "b", "command": "net.port_check",
                      "fields": { "ports": { "type": "param", "name": "port" } } },
                ]),
            ),
        )
        .await
        .unwrap();
    let plan = core
        .automation_plan(rb.id, BTreeMap::new(), target(&sid))
        .await
        .unwrap();
    assert!(!plan.runnable);
    let err = plan.targets[0].steps[0].error.as_ref().unwrap();
    assert_eq!(err.code, "services.no_manager", "{err:?}");
}

#[tokio::test]
async fn production_runs_only_when_confirmed() {
    let Some((_dir, core, sid)) = connect(Environment::Production).await else {
        return;
    };
    let rb = core
        .automation_runbook_save(
            None,
            runbook(
                "Прод",
                serde_json::json!([
                    { "id": "a", "command": "net.port_check",
                      "fields": { "ports": { "type": "param", "name": "port" } } },
                ]),
            ),
        )
        .await
        .unwrap();
    let plan = core
        .automation_plan(rb.id, BTreeMap::new(), target(&sid))
        .await
        .unwrap();
    assert!(plan.needs_confirmation);
    let refused = core.automation_start(&plan.id, false, None).unwrap_err();
    assert_eq!(refused.code(), "automation.confirmation_required");
    let run = core.automation_start(&plan.id, true, None).unwrap();
    assert_eq!(finished(&core, &run.id).await.status, RunStatus::Succeeded);
}
