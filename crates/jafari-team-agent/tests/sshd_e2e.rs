//! Optional end-to-end check against a real OpenSSH sshd: do the files this
//! crate writes make sshd accept a team certificate, present the host
//! certificate, refuse a revoked serial — and work normally again after
//! `unenroll`? And, since phase 2:
//!
//! - is the **live** session of a certificate that gets revoked ended by
//!   the agent (by serial, and by device key), while another user's session
//!   and the listener survive?
//! - with certificates-only enforcement on, is a login with a personal key
//!   in `authorized_keys` refused while a certificate still logs in; is a
//!   conflicting earlier drop-in detected instead of enforcement being
//!   claimed; and does switching it off bring the personal key back?
//!
//! What is real here: sshd, its log lines, its processes and `/proc` (read
//! with `docker exec`), the signals (`docker exec kill`), `sshd -t`/`-T`.
//! What is not: this sshd logs to stderr, which carries no pid, so the test
//! finds the pid of a login by the title of its sshd process instead of
//! taking it from the log line as the service does.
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
#![cfg(unix)]

mod common;

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use common::Team;
use jafari_team_agent::paths::Paths;
use jafari_team_agent::proc::{self, ProcTable};
use jafari_team_agent::sshlog::{Correlator, LogLine, Witness};
use jafari_team_agent::state::State;
use jafari_team_agent::system::{CmdOutput, System};
use jafari_team_agent::terminate::{self, Mark};
use jafari_team_agent::{apply, enforce, krl};
use jafari_team_ca::ssh_key::LineEnding;
use jafari_team_ca::{CaRevocations, CaSigner, Krl, UserCertRequest};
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

/// The container's `/proc`.
struct ContainerProc;

impl ProcTable for ContainerProc {
    fn read(&self, pid: u32, file: &str) -> Option<String> {
        let out = docker(&["exec", CONTAINER, "cat", &format!("/proc/{pid}/{file}")]).ok()?;
        out.success.then_some(out.stdout)
    }

    fn pids(&self) -> Vec<u32> {
        docker(&["exec", CONTAINER, "ls", "/proc"])
            .map(|out| {
                out.stdout
                    .split_whitespace()
                    .filter_map(|name| name.parse().ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn clock(&self) -> Option<(i64, u64)> {
        let out = docker(&["exec", CONTAINER, "cat", "/proc/stat"]).ok()?;
        let boot = out
            .stdout
            .lines()
            .find_map(|l| l.strip_prefix("btime "))?
            .trim()
            .parse()
            .ok()?;
        Some((boot, 100))
    }
}

/// The privileged sshd process of `user`'s session, found by its title.
fn session_pid(user: &str) -> Option<u32> {
    let title = format!("sshd: {user} [priv]");
    ContainerProc
        .pids()
        .into_iter()
        .filter_map(|pid| proc::inspect(&ContainerProc, pid))
        .find(|info| info.title == title)
        .map(|info| info.pid)
}

/// An `ssh … sleep` of this test; killed when the test ends.
struct LongSession(std::process::Child);

impl LongSession {
    fn ended(&mut self) -> bool {
        self.0.try_wait().unwrap().is_some()
    }

    fn wait_ended(&mut self, what: &str) {
        let started = Instant::now();
        while !self.ended() {
            assert!(started.elapsed() < Duration::from_secs(10), "{what}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for LongSession {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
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
    /// `ssh USER@127.0.0.1 COMMAND` with the key `identity` (and its
    /// certificate, when there is one); the host must present a certificate
    /// of the team's host CA.
    fn ssh(&self, identity: &str, user: &str, command: &str) -> Command {
        let mut ssh = Command::new("ssh");
        ssh.args(["-F", "/dev/null", "-p", &self.port.to_string()])
            .args(["-i", &self.dir.join(identity).to_string_lossy()]);
        let cert = self.dir.join(format!("{identity}-cert.pub"));
        if cert.is_file() {
            ssh.args(["-o", &format!("CertificateFile={}", cert.display())]);
        }
        ssh.args([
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
        .arg(command)
        .stdin(std::process::Stdio::null());
        ssh
    }

    fn login_as(&self, identity: &str, user: &str) -> CmdOutput {
        let out = self.ssh(identity, user, "echo ok").output().unwrap();
        CmdOutput {
            success: out.status.success(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        }
    }

    /// Alice's device key and certificate.
    fn login(&self, user: &str) -> CmdOutput {
        self.login_as("device", user)
    }

    /// A session that stays open.
    fn hold(&self, identity: &str, user: &str) -> LongSession {
        let child = self
            .ssh(identity, user, "sleep 300")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        LongSession(child)
    }

    /// Writes a device key and, with `cert`, its certificate.
    fn identity(&self, name: &str, key: &jafari_team_ca::ssh_key::PrivateKey, cert: Option<&str>) {
        let path = self.dir.join(name);
        fs::write(&path, key.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        if let Some(cert) = cert {
            fs::write(self.dir.join(format!("{name}-cert.pub")), cert).unwrap();
        }
    }
}

fn user_cert(
    team: &Team,
    key: &jafari_team_ca::ssh_key::PrivateKey,
    serial: u64,
    key_id: &str,
    principal: &str,
) -> String {
    jafari_team_ca::issue_user_certificate(
        &team.user_ca,
        key.public_key(),
        &UserCertRequest {
            serial,
            key_id: key_id.into(),
            principals: vec![principal.into()],
            now: now(),
            ttl_secs: 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        },
    )
    .unwrap()
    .to_openssh()
    .unwrap()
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
        // The Include comes first, as on Debian and Ubuntu; after it the
        // main file allows personal keys (the "bypass" enforcement closes).
        format!(
            "Include {root}/etc/ssh/sshd_config.d/*.conf\n\
             Port 22\nHostKey {root}/etc/ssh/ssh_host_ed25519_key\nPidFile {root}/run/sshd.pid\n\
             PasswordAuthentication no\nKbdInteractiveAuthentication no\n\
             AuthorizedKeysFile {root}/authorized_keys/%u\n\
             StrictModes no\nLogLevel VERBOSE\n"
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
    let client_dir = dir.path().join("client");
    fs::create_dir_all(&client_dir).unwrap();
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
    // Alice may be `deploy` (serial 1001), Bob `intern` (1002), Carol
    // `deploy` (1003); Dave has only a personal key in authorized_keys.
    let device = jafari_team_ca::generate_ed25519("alice-laptop").unwrap();
    let bob = jafari_team_ca::generate_ed25519("bob-laptop").unwrap();
    let carol = jafari_team_ca::generate_ed25519("carol-laptop").unwrap();
    let dave = jafari_team_ca::generate_ed25519("dave-personal").unwrap();
    client.identity(
        "device",
        &device,
        Some(&user_cert(
            &team,
            &device,
            1001,
            "alice@acme/laptop-1/1001",
            "env-prod",
        )),
    );
    client.identity(
        "bob",
        &bob,
        Some(&user_cert(
            &team,
            &bob,
            1002,
            "bob@acme/laptop-2/1002",
            "env-dev",
        )),
    );
    client.identity(
        "carol",
        &carol,
        Some(&user_cert(
            &team,
            &carol,
            1003,
            "carol@acme/laptop-3/1003",
            "env-prod",
        )),
    );
    client.identity("dave", &dave, None);
    let keys_dir = dir.path().join("authorized_keys");
    fs::create_dir_all(&keys_dir).unwrap();
    fs::write(
        keys_dir.join("deploy"),
        format!("{}\n", dave.public_key().to_openssh().unwrap()),
    )
    .unwrap();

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

    // ── two live sessions, tied to their sshd processes ──
    let mut alice_session = client.hold("device", "deploy");
    let mut bob_session = client.hold("bob", "intern");
    let started = Instant::now();
    let (alice_pid, bob_pid) = loop {
        if let (Some(a), Some(b)) = (session_pid("deploy"), session_pid("intern")) {
            break (a, b);
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "the long sessions did not start"
        );
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(!alice_session.ended() && !bob_session.ended());
    let procs: std::sync::Arc<dyn ProcTable> = std::sync::Arc::new(ContainerProc);
    let mut live = Correlator::default().with_witness(Witness {
        table: procs.clone(),
        forgeable_log: false,
    });
    let logs = docker(&["logs", CONTAINER]).unwrap();
    let text = format!("{}\n{}", logs.stdout, logs.stderr);
    for (user, pid) in [("deploy", alice_pid), ("intern", bob_pid)] {
        // The login line of the session that is open now: the last one.
        let line = text
            .lines()
            .rfind(|l| l.contains(&format!("Accepted publickey for {user} ")))
            .unwrap_or_else(|| panic!("no login line for {user}"));
        live.feed(&LogLine {
            at: now() as i64,
            pid: Some(pid),
            message: line.trim(),
        });
    }
    let sessions = live.sessions().to_vec();
    assert_eq!(sessions.len(), 2);
    for s in &sessions {
        eprintln!(
            "live session: {} pid {:?} start {:?} key {} ca {}",
            s.os_user, s.pid, s.start_ticks, s.key_fp, s.ca_fp
        );
        assert!(s.start_ticks.is_some(), "{} was not identified", s.os_user);
    }
    // What sshd logged is what the KRL reader computes from the keys.
    let ca_fp = krl::fingerprint(&team.user_ca.public_key().to_bytes().unwrap());
    let bob_fp = krl::fingerprint(&bob.public_key().to_bytes().unwrap());
    assert_eq!(sessions[0].ca_fp, ca_fp);
    assert_eq!(sessions[1].key_fp, bob_fp);
    let mut marks: Vec<Mark> = Vec::new();
    let check = |marks: &mut Vec<Mark>, sessions: &[jafari_team_agent::sshlog::OpenSession]| {
        let revoked = krl::read(&fs::read(paths.krl()).unwrap()).unwrap();
        terminate::pass(
            &paths,
            &sys,
            procs.as_ref(),
            &revoked,
            sessions,
            marks,
            now() as i64,
            terminate::Options::default(),
        )
    };
    // Nothing revoked yet: nobody is signalled.
    let idle = check(&mut marks, &sessions);
    assert_eq!((idle.signals, idle.events.len()), (0, 0));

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

    // ── (a) the ACTIVE session of the revoked certificate is ended ──
    assert!(
        !alice_session.ended(),
        "RevokedKeys alone ended the session?"
    );
    let pass = check(&mut marks, &sessions);
    for e in &pass.events {
        eprintln!("event: {e:?}");
    }
    assert_eq!(pass.signals, 1);
    assert_eq!(pass.events.len(), 1);
    assert_eq!(pass.events[0].kind, "terminated");
    assert_eq!(pass.events[0].os_user, "deploy");
    assert_eq!(pass.events[0].key_id, "alice@acme/laptop-1/1001");
    assert_eq!(
        pass.events[0].reason,
        "certificate serial 1001 revoked; SIGTERM"
    );
    alice_session.wait_ended("the revoked session survived SIGTERM");
    eprintln!("alice's live session ended after SIGTERM to pid {alice_pid}");
    // The other user's session and the listener are untouched.
    std::thread::sleep(Duration::from_millis(500));
    assert!(!bob_session.ended(), "another user's session was ended");
    assert_eq!(session_pid("intern"), Some(bob_pid));
    assert!(proc::inspect(&ContainerProc, alice_pid).is_none());
    let bob_again = client.login_as("bob", "intern");
    assert!(
        bob_again.success,
        "the listener is gone: {}",
        bob_again.stderr
    );
    // A second look does nothing.
    let again = check(&mut marks, &sessions);
    assert_eq!((again.signals, again.events.len()), (0, 0));

    // Bob's device key is revoked outright: his session goes too, matched
    // by the fingerprint sshd logged at his login.
    let mut key_revoked = revoked.clone();
    key_revoked.krl_version = 3;
    key_revoked.krl = base64::engine::general_purpose::STANDARD.encode(
        Krl {
            version: 3,
            comment: "acme".into(),
            cas: vec![CaRevocations {
                ca_key: team.user_ca.public_key().to_bytes().unwrap(),
                serials: vec![1001],
                key_ids: vec![],
            }],
            keys: vec![bob.public_key().to_bytes().unwrap()],
        }
        .encode(now()),
    );
    apply::apply_bundle(&paths, &sys, &mut state, &key_revoked).unwrap();
    let pass = check(&mut marks, &sessions);
    assert_eq!(pass.signals, 1, "{:?}", pass.events);
    assert_eq!(pass.events[0].os_user, "intern");
    assert!(
        pass.events[0]
            .reason
            .starts_with(&format!("key {bob_fp} revoked"))
    );
    bob_session.wait_ended("the session of the revoked device key survived");
    eprintln!("bob's live session ended after his device key was revoked");
    assert!(!client.login_as("bob", "intern").success);
    wait_for_sshd(port);

    // ── (b) certificates only ──
    let personal = client.login_as("dave", "deploy");
    assert!(
        personal.success,
        "a personal key should log in before enforcement: {}",
        personal.stderr
    );
    let mut enforced = key_revoked.clone();
    enforced.config_version = 2;
    enforced.enforce_certificates_only = true;
    let context = |cert_login_at| enforce::Context {
        now: now() as i64,
        cert_login_at,
        assume_cert_login_works: false,
    };
    // No evidence that certificate login works: pending, nothing changes.
    apply::apply_bundle_with(&paths, &sys, &mut state, &enforced, &context(None)).unwrap();
    assert!(!state.enforcing);
    assert!(
        state.enforce_note.starts_with("pending: "),
        "{}",
        state.enforce_note
    );
    assert!(client.login_as("dave", "deploy").success);

    // Evidence, but an earlier drop-in sets the keyword first: the real
    // `sshd -T` shows it, and enforcement is not claimed.
    let early = paths.dropin_dir().join("10-early.conf");
    fs::write(
        &early,
        format!("AuthorizedKeysFile {root}/authorized_keys/%u\n"),
    )
    .unwrap();
    let seen = Some(now() as i64 + 1);
    apply::apply_bundle_with(&paths, &sys, &mut state, &enforced, &context(seen)).unwrap();
    eprintln!(
        "enforcement with a conflicting drop-in: {}",
        state.enforce_note
    );
    assert!(!state.enforcing);
    assert!(
        state
            .enforce_note
            .starts_with("not in effect: sshd uses `authorizedkeysfile ")
    );
    assert!(
        state.enforce_note.contains("10-early.conf line 1"),
        "{}",
        state.enforce_note
    );
    assert!(
        !fs::read_to_string(paths.dropin())
            .unwrap()
            .contains("AuthorizedKeysFile")
    );
    wait_for_sshd(port);
    assert!(client.login_as("dave", "deploy").success);

    // The administrator removes the line: on, verified by `sshd -T`.
    fs::remove_file(&early).unwrap();
    state.enforce_retry_at = None;
    let applied =
        apply::apply_bundle_with(&paths, &sys, &mut state, &enforced, &context(seen)).unwrap();
    assert!(applied.config_changed && applied.reloaded, "{applied:?}");
    eprintln!("enforcement: {}", enforce::describe(&state));
    assert!(state.enforcing && state.sshd_ok);
    assert_eq!(enforce::describe(&state), "on");
    wait_for_sshd(port);
    let personal = client.login_as("dave", "deploy");
    assert!(
        !personal.success,
        "a personal key logged in under enforcement"
    );
    assert!(
        personal.stderr.contains("Permission denied"),
        "{}",
        personal.stderr
    );
    let carol_in = client.login_as("carol", "deploy");
    assert!(
        carol_in.success,
        "a certificate login must still work under enforcement: {}",
        carol_in.stderr
    );

    // Switched off: the personal key is back.
    let mut relaxed = enforced.clone();
    relaxed.config_version = 3;
    relaxed.enforce_certificates_only = false;
    let applied =
        apply::apply_bundle_with(&paths, &sys, &mut state, &relaxed, &context(None)).unwrap();
    assert!(applied.config_changed && applied.reloaded);
    assert!(!state.enforcing);
    wait_for_sshd(port);
    assert!(client.login_as("dave", "deploy").success);
    assert!(client.login_as("carol", "deploy").success);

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
