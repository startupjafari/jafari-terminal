//! Optional end-to-end check against a real OpenSSH sshd: do the files this
//! crate writes make sshd accept a team certificate, present the host
//! certificate, refuse a revoked serial — and work normally again after
//! `unenroll`?
//!
//! Off by default. It starts exactly one container (the image of
//! `prototypes/teams-cert/docker`), bound to 127.0.0.1, and removes it:
//!
//! ```text
//! JAFARI_TEAM_AGENT_SSHD_E2E=1 cargo test -p jafari-team-agent --test sshd_e2e -- --nocapture
//! ```
//!
//! The server root is a temporary directory mounted into the container at
//! the same path, so the paths in the drop-in are valid on both sides.
//! Test artefact: the files belong to the developer, not to root, so the
//! test's sshd_config has `StrictModes no`.

mod common;

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use common::Team;
use jafari_team_agent::apply;
use jafari_team_agent::paths::Paths;
use jafari_team_agent::sshlog::{Correlator, LogLine};
use jafari_team_agent::state::State;
use jafari_team_agent::system::{CmdOutput, System};
use jafari_team_ca::ssh_key::LineEnding;
use jafari_team_ca::{CaSigner, UserCertRequest};
use jafari_team_proto::OsUser;

const CONTAINER: &str = "jafari-terminal-teams-agent-test";
const IMAGE: &str = "jafari-terminal-teams-spike-sshd:latest";

fn docker(args: &[&str]) -> io::Result<CmdOutput> {
    let out = Command::new("docker").args(args).output()?;
    Ok(CmdOutput {
        success: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// Removes the container however the test ends.
struct Container;

impl Drop for Container {
    fn drop(&mut self) {
        let _ = docker(&["rm", "-f", CONTAINER]);
    }
}

/// `sshd` and `kill` run inside the container; there is no systemd.
struct InContainer;

impl System for InContainer {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CmdOutput> {
        match program {
            "sshd" | "kill" => {
                let mut full = vec!["exec", CONTAINER, program];
                full.extend_from_slice(args);
                docker(&full)
            }
            _ => Err(io::Error::new(io::ErrorKind::NotFound, "not installed")),
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

struct Client {
    dir: PathBuf,
    port: u16,
}

impl Client {
    /// `ssh USER@127.0.0.1 echo ok` with the device key and certificate;
    /// the host must present a certificate of the team's host CA.
    fn login(&self, user: &str) -> CmdOutput {
        let out = Command::new("ssh")
            .args(["-F", "/dev/null", "-p", &self.port.to_string()])
            .args(["-i", &self.dir.join("device").to_string_lossy()])
            .args([
                "-o",
                &format!(
                    "CertificateFile={}",
                    self.dir.join("device-cert.pub").display()
                ),
            ])
            .args([
                "-o",
                &format!(
                    "UserKnownHostsFile={}",
                    self.dir.join("known_hosts").display()
                ),
            ])
            .args(["-o", "GlobalKnownHostsFile=/dev/null"])
            .args(["-o", "StrictHostKeyChecking=yes"])
            .args(["-o", "HostKeyAlgorithms=ssh-ed25519-cert-v01@openssh.com"])
            .args(["-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"])
            .args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"])
            .arg(format!("{user}@127.0.0.1"))
            .arg("echo ok")
            .output()
            .unwrap();
        CmdOutput {
            success: out.status.success(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        }
    }
}

fn wait_for_sshd(port: u16) {
    let started = Instant::now();
    loop {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            // Listening again after a SIGHUP re-exec; let it settle.
            std::thread::sleep(Duration::from_millis(300));
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "sshd does not listen"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn files_written_by_the_agent_work_with_a_real_sshd() {
    if std::env::var("JAFARI_TEAM_AGENT_SSHD_E2E").as_deref() != Ok("1") {
        eprintln!("skipped: set JAFARI_TEAM_AGENT_SSHD_E2E=1 to run against a real sshd in Docker");
        return;
    }
    let port: u16 = std::env::var("JAFARI_TEAM_AGENT_SSHD_E2E_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(22241);

    // ── a server root that the container sees at the same path ──
    let dir = tempfile::Builder::new()
        .prefix("jafari-team-agent-e2e.")
        .tempdir_in("/tmp")
        .unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
    let paths = Paths::new(dir.path()).unwrap();
    let root = dir.path().to_string_lossy().into_owned();
    fs::create_dir_all(paths.dropin_dir()).unwrap();
    fs::create_dir_all(paths.at("/run")).unwrap();
    let host_key = paths.ssh_dir().join("ssh_host_ed25519_key");
    let keygen = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "e2e-host", "-f"])
        .arg(&host_key)
        .status()
        .unwrap();
    assert!(keygen.success());
    fs::write(
        paths.sshd_config(),
        format!(
            "Port 22\nHostKey {root}/etc/ssh/ssh_host_ed25519_key\nPidFile {root}/run/sshd.pid\n\
             PasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthorizedKeysFile none\n\
             StrictModes no\nLogLevel VERBOSE\nInclude {root}/etc/ssh/sshd_config.d/*.conf\n"
        ),
    )
    .unwrap();

    // ── exactly one container ──
    let images = docker(&["images", "-q", IMAGE]).unwrap();
    if images.stdout.trim().is_empty() {
        let context =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../prototypes/teams-cert/docker");
        let built = docker(&["build", "-q", "-t", IMAGE, &context.to_string_lossy()]).unwrap();
        assert!(built.success, "{}", built.stderr);
    }
    let _ = docker(&["rm", "-f", CONTAINER]);
    let _guard = Container;
    let started = docker(&[
        "run",
        "-d",
        "--name",
        CONTAINER,
        "-p",
        &format!("127.0.0.1:{port}:22"),
        "-v",
        &format!("{root}:{root}"),
        IMAGE,
        "/usr/sbin/sshd",
        "-D",
        "-e",
        "-f",
        &format!("{root}/etc/ssh/sshd_config"),
    ])
    .unwrap();
    assert!(started.success, "{}", started.stderr);
    wait_for_sshd(port);
    let version = docker(&["exec", CONTAINER, "sshd", "-V"]).unwrap();
    eprintln!(
        "sshd: {}",
        jafari_team_agent::system::parse_sshd_version(&version).unwrap_or_default()
    );

    // ── the team: CAs, a device key with a certificate, a bundle ──
    let team = Team::new();
    let sys = InContainer;
    let host_pub = jafari_team_ca::ssh_key::PublicKey::from_openssh(
        fs::read_to_string(paths.host_key_pub()).unwrap().trim(),
    )
    .unwrap();
    let host_cert = jafari_team_ca::issue_host_certificate(
        &team.host_ca,
        &host_pub,
        1,
        &["127.0.0.1".to_owned()],
        now(),
        3600,
    )
    .unwrap();
    let device = jafari_team_ca::generate_ed25519("alice-laptop").unwrap();
    let user_cert = jafari_team_ca::issue_user_certificate(
        &team.user_ca,
        device.public_key(),
        &UserCertRequest {
            serial: 1001,
            key_id: "alice@acme/laptop-1/1001".into(),
            principals: vec!["env-prod".into()],
            now: now(),
            ttl_secs: 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        },
    )
    .unwrap();
    let client_dir = dir.path().join("client");
    fs::create_dir_all(&client_dir).unwrap();
    fs::write(
        client_dir.join("device"),
        device.to_openssh(LineEnding::LF).unwrap().as_bytes(),
    )
    .unwrap();
    fs::set_permissions(client_dir.join("device"), fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(
        client_dir.join("device-cert.pub"),
        user_cert.to_openssh().unwrap(),
    )
    .unwrap();
    fs::write(
        client_dir.join("known_hosts"),
        format!(
            "@cert-authority [127.0.0.1]:{port} {}\n",
            team.host_ca.public_key().to_openssh().unwrap()
        ),
    )
    .unwrap();
    let client = Client {
        dir: client_dir,
        port,
    };

    // Before the agent: sshd trusts nobody's certificate, and offers no host certificate.
    let before = client.login("deploy");
    assert!(!before.success, "login before the agent applied anything");

    // ── apply: the first bundle ──
    let mut bundle = team.bundle(1, 1);
    bundle.os_users = vec![
        OsUser {
            user: "deploy".into(),
            principals: vec!["env-prod".into()],
        },
        OsUser {
            user: "intern".into(),
            principals: vec!["env-dev".into()],
        },
    ];
    bundle.host_certificate = Some(host_cert.to_openssh().unwrap());
    let mut state = State::default();
    let applied = apply::apply_bundle(&paths, &sys, &mut state, &bundle).unwrap();
    assert!(applied.config_changed && applied.reloaded, "{applied:?}");
    assert!(state.sshd_ok);
    wait_for_sshd(port);

    let accepted = client.login("deploy");
    assert!(
        accepted.success,
        "certificate login refused: {}",
        accepted.stderr
    );
    assert_eq!(accepted.stdout.trim(), "ok");
    // The same certificate has no principal of `intern`.
    let wrong_user = client.login("intern");
    assert!(!wrong_user.success);
    assert!(
        wrong_user.stderr.contains("Permission denied"),
        "{}",
        wrong_user.stderr
    );

    // A second identical apply changes nothing and does not reload.
    let again = apply::apply_bundle(&paths, &sys, &mut state, &bundle).unwrap();
    assert!(!again.changed() && !again.reloaded);

    // ── revoke serial 1001: KRL only, no reload ──
    let mut revoked = bundle.clone();
    revoked.krl_version = 2;
    revoked.krl = team.krl(2, &[1001]);
    let applied = apply::apply_bundle(&paths, &sys, &mut state, &revoked).unwrap();
    assert!(applied.krl_written && !applied.config_changed && !applied.reloaded);
    let refused = client.login("deploy");
    assert!(!refused.success, "a revoked certificate logged in");
    assert!(
        refused.stderr.contains("Permission denied"),
        "{}",
        refused.stderr
    );

    // ── sshd's own log, through the agent's parser ──
    let logs = docker(&["logs", CONTAINER]).unwrap();
    let text = format!("{}\n{}", logs.stdout, logs.stderr);
    let mut correlator = Correlator::default();
    let mut events = Vec::new();
    for line in text.lines() {
        if line.contains("ublickey") || line.contains("ertificate") || line.contains("revoked") {
            eprintln!("sshd log: {line}");
        }
        events.extend(correlator.feed(&LogLine {
            at: 1,
            pid: None,
            message: line,
        }));
    }
    events.extend(correlator.flush_stale(i64::MAX));
    for e in &events {
        eprintln!("event: {e:?}");
    }
    assert!(
        events.iter().any(|e| e.kind == "accepted"
            && e.os_user == "deploy"
            && e.key_id == "alice@acme/laptop-1/1001"
            && e.serial == Some(1001)
            && !e.source_ip.is_empty()),
        "no accepted event for alice"
    );
    assert!(
        events
            .iter()
            .any(|e| e.kind == "rejected" && e.reason.starts_with("revoked: ")),
        "no rejected event for the revoked certificate"
    );
    assert!(
        events
            .iter()
            .any(|e| e.kind == "rejected" && e.reason.contains("authorized principal")),
        "no rejected event for the wrong OS user"
    );

    // ── unenroll: sshd without the team settings, still running ──
    apply::remove_team_config(&paths, &sys, state.host_cert_managed, false).unwrap();
    assert!(!paths.dropin().exists() && !paths.team_dir().exists() && !paths.host_cert().exists());
    wait_for_sshd(port);
    assert!(apply::sshd_test(&paths, &sys).is_ok());
    let after = client.login("deploy");
    assert!(!after.success);
    assert!(
        !after.stderr.contains("Connection refused"),
        "sshd is not running after unenroll: {}",
        after.stderr
    );
}
