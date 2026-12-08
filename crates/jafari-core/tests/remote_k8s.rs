//! The Kubernetes Manager through the real engine against the OpenSSH
//! fixture (scripts/test-ssh-openssh.sh; skipped when the fixture is down).
//! The fixture has no kubectl: what is checked here is the engine's part —
//! the probe on a server without kubectl, the manifest staged over SFTP in a
//! private folder and removed again, confirmations, audit. kubectl itself is
//! checked against k3s in `remote::k8s::tests::live_k3s`.

use std::sync::Arc;
use std::time::Duration;

use jafari_core::flow::FrameSink;
use jafari_core::remote::k8s::{
    K8sExecRequest, K8sKind, K8sObjectRef, K8sPortForwardRequest, K8sProblemKind, K8sTarget,
    STAGING_DIR,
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

fn cm() -> K8sObjectRef {
    K8sObjectRef {
        kind: K8sKind::ConfigMaps,
        namespace: Some("demo".into()),
        name: "web-config".into(),
    }
}

const YAML: &str = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web-config\n  namespace: demo\ndata:\n  k: v\n";

#[tokio::test]
async fn a_server_without_kubectl_says_so() {
    let Some((_dir, core, sid)) = connect(Environment::None).await else {
        return;
    };
    let o = core.k8s_overview(&sid, K8sTarget::default()).await.unwrap();
    assert_eq!(o.kubectl_path, None);
    assert_eq!(o.problem.map(|p| p.kind), Some(K8sProblemKind::NoKubectl));
    let e = core
        .k8s_list(&sid, K8sTarget::default(), K8sKind::Pods, None)
        .await
        .unwrap_err();
    assert_eq!(e.code(), "k8s.no_kubectl");
}

#[tokio::test]
async fn an_edited_manifest_is_staged_privately_and_removed() {
    let Some((_dir, core, sid)) = connect(Environment::Development).await else {
        return;
    };
    // The diff is a read: no confirmation, no audit. kubectl is missing, so
    // it fails after the file was written and read back by the shell.
    let e = core
        .k8s_diff(&sid, K8sTarget::default(), cm(), YAML.into())
        .await
        .unwrap_err();
    assert_eq!(e.code(), "k8s.no_kubectl", "{e}");

    // Replace is Caution: held back for confirmation with the exact line.
    let e = core
        .k8s_replace(&sid, K8sTarget::default(), cm(), YAML.into(), false)
        .await
        .unwrap_err();
    assert_eq!(e.code(), "remote.confirmation_required");
    let preview = e.payload().details.unwrap()["preview"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(preview.contains(STAGING_DIR), "{preview}");
    assert!(preview.contains("replace -n demo -f "), "{preview}");
    assert!(
        !preview.contains("k: v"),
        "the manifest is not on the command line"
    );

    let e = core
        .k8s_replace(&sid, K8sTarget::default(), cm(), YAML.into(), true)
        .await
        .unwrap_err();
    assert_eq!(e.code(), "k8s.no_kubectl");
    let audit = core.audit_recent(5).await.unwrap();
    assert_eq!(audit[0].command, "kube.replace");
    assert_eq!(audit[0].outcome, "failed");
    assert_eq!(audit[0].preview, preview);

    // Nothing is left behind, and the folder is the user's alone.
    let fs = core.sessions().open_sftp(&sid).await.unwrap();
    let dir = format!("{}/{STAGING_DIR}", fs.home().trim_end_matches('/'));
    assert!(fs.list(&dir).await.unwrap().is_empty());
    let meta = fs.stat(&dir).await.unwrap();
    assert_eq!(meta.permissions.map(|p| p & 0o777), Some(0o700));

    // Refused before anything is written: secrets, empty or huge manifests.
    let secret = K8sObjectRef {
        kind: K8sKind::Secrets,
        ..cm()
    };
    assert!(
        core.k8s_replace(&sid, K8sTarget::default(), secret, YAML.into(), true)
            .await
            .is_err()
    );
    assert!(
        core.k8s_replace(&sid, K8sTarget::default(), cm(), " ".into(), true)
            .await
            .is_err()
    );
    let huge = "x".repeat(2 * 1024 * 1024);
    assert!(
        core.k8s_diff(&sid, K8sTarget::default(), cm(), huge)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn terminal_lines_are_confirmed_on_production() {
    let Some((_dir, core, sid)) = connect(Environment::Production).await else {
        return;
    };
    let exec = K8sExecRequest {
        namespace: "demo".into(),
        pod: "web-1".into(),
        container: None,
    };
    let e = core
        .k8s_exec(&sid, None, K8sTarget::default(), exec.clone(), false)
        .await
        .unwrap_err();
    assert_eq!(e.code(), "remote.confirmation_required");
    let line = core
        .k8s_exec(&sid, None, K8sTarget::default(), exec, true)
        .await
        .unwrap();
    assert!(
        line.starts_with("kubectl exec -it -n demo web-1 --"),
        "{line}"
    );

    let pf = K8sPortForwardRequest {
        kind: K8sKind::Services,
        namespace: "demo".into(),
        name: "web".into(),
        local_port: 18080,
        remote_port: 80,
    };
    let e = core
        .k8s_port_forward(&sid, None, K8sTarget::default(), pf.clone(), false)
        .await
        .unwrap_err();
    assert_eq!(e.code(), "remote.confirmation_required");
    // Typed into the session's own terminal (the same server) and journaled.
    let line = core
        .k8s_port_forward(&sid, Some(sid.clone()), K8sTarget::default(), pf, true)
        .await
        .unwrap();
    assert!(line.ends_with("service/web 18080:80"), "{line}");
    let audit = core.audit_recent(5).await.unwrap();
    assert_eq!(audit[0].command, "kube.port_forward");
    assert_eq!(audit[0].preview, line);
    assert_eq!(audit[0].environment, "production");
    tokio::time::sleep(Duration::from_millis(100)).await;
}
