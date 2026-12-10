//! The agent against an in-process fake Team Server: enrolment, polling
//! (200, 304), applying, reporting, an unreachable server, the bounded
//! queue, a pinned CA, and a login travelling from a log file to a report.
//!
//! `fixtures/test-*.pem|key` are test-only TLS material generated with
//! `openssl` (100 years, `localhost` / `127.0.0.1`); the private key
//! protects nothing. `other-ca.pem` is an unrelated CA that must be refused.
#![cfg(unix)]

mod common;

use std::io::{self, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{Root, Team};
use jafari_team_agent::cli;
use jafari_team_agent::follow::Cursor;
use jafari_team_agent::http::{HttpError, TeamClient, Trust};
use jafari_team_agent::spool::Spool;
use jafari_team_agent::sshlog::OpenSession;
use jafari_team_agent::state::State;
use jafari_team_agent::system::{CmdOutput, ScriptedSystem};
use jafari_team_proto::{
    AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AgentReport, ApiError, SshdEvent, routes,
};

const ENROLL_TOKEN: &str = "enrol-token-one-time";
const AGENT_TOKEN: &str = "agent-token-very-secret";

struct Fake {
    bundle: Mutex<AgentBundle>,
    reports: Mutex<Vec<AgentReport>>,
    enrolments: Mutex<Vec<AgentEnrollRequest>>,
    /// `METHOD path?query` of every request.
    requests: Mutex<Vec<String>>,
    /// Non-zero: answer every request with this status.
    outage: AtomicU16,
    /// Non-zero: answer the bundle request with this status.
    bundle_outage: AtomicU16,
}

impl Fake {
    fn new(bundle: AgentBundle) -> Arc<Self> {
        Arc::new(Self {
            bundle: Mutex::new(bundle),
            reports: Mutex::new(Vec::new()),
            enrolments: Mutex::new(Vec::new()),
            requests: Mutex::new(Vec::new()),
            outage: AtomicU16::new(0),
            bundle_outage: AtomicU16::new(0),
        })
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }

    fn reports(&self) -> Vec<AgentReport> {
        self.reports.lock().unwrap().clone()
    }

    fn error(code: &str) -> Vec<u8> {
        serde_json::to_vec(&ApiError {
            code: code.into(),
            message: format!("test: {code}"),
        })
        .unwrap()
    }

    /// Status and JSON body for one request.
    fn answer(&self, method: &str, target: &str, auth: &str, body: &[u8]) -> (u16, Vec<u8>) {
        self.requests
            .lock()
            .unwrap()
            .push(format!("{method} {target}"));
        let outage = self.outage.load(Ordering::SeqCst);
        if outage != 0 {
            return (outage, Self::error("internal"));
        }
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        if (method, path) == ("POST", routes::AGENT_ENROLL) {
            let request: AgentEnrollRequest = serde_json::from_slice(body).unwrap();
            if request.token != ENROLL_TOKEN {
                return (401, Self::error("unauthorized"));
            }
            self.enrolments.lock().unwrap().push(request);
            let response = AgentEnrollResponse {
                server_id: "srv-42".into(),
                agent_token: AGENT_TOKEN.into(),
            };
            return (200, serde_json::to_vec(&response).unwrap());
        }
        if auth != format!("Bearer {AGENT_TOKEN}") {
            return (401, Self::error("unauthorized"));
        }
        match (method, path) {
            ("GET", routes::AGENT_BUNDLE) => {
                let down = self.bundle_outage.load(Ordering::SeqCst);
                if down != 0 {
                    return (down, Self::error("internal"));
                }
                let bundle = self.bundle.lock().unwrap();
                let current = format!(
                    "configVersion={}&krlVersion={}",
                    bundle.config_version, bundle.krl_version
                );
                if query == current {
                    (304, Vec::new())
                } else {
                    (200, serde_json::to_vec(&*bundle).unwrap())
                }
            }
            ("POST", routes::AGENT_EVENTS) => {
                self.reports
                    .lock()
                    .unwrap()
                    .push(serde_json::from_slice(body).unwrap());
                (200, b"{}".to_vec())
            }
            _ => (404, Self::error("not_found")),
        }
    }
}

/// One HTTP/1.1 request per connection; the answer is chunked, as a
/// reverse proxy in front of a real Team Server may send it.
fn serve(fake: &Fake, stream: &mut (impl Read + Write)) -> io::Result<()> {
    let mut data = Vec::new();
    let mut buf = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = stream.read(&mut buf)?;
        if n == 0 {
            return Ok(());
        }
        data.extend_from_slice(&buf[..n]);
    };
    let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
    let mut lines = head.lines();
    let mut request_line = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (
        request_line.next().unwrap_or_default(),
        request_line.next().unwrap_or_default(),
    );
    let header = |name: &str| {
        head.lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim().to_owned())
            .unwrap_or_default()
    };
    let length: usize = header("content-length").parse().unwrap_or(0);
    while data.len() < head_end + length {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
    }
    let (status, body) = fake.answer(method, target, &header("authorization"), &data[head_end..]);
    if status == 304 {
        stream.write_all(b"HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n")?;
    } else {
        write!(
            stream,
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        )?;
        for chunk in body.chunks(700) {
            write!(stream, "{:x}\r\n", chunk.len())?;
            stream.write_all(chunk)?;
            stream.write_all(b"\r\n")?;
        }
        stream.write_all(b"0\r\n\r\n")?;
    }
    stream.flush()
}

fn start(fake: Arc<Fake>, tls: Option<Arc<rustls::ServerConfig>>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let fake = fake.clone();
            let tls = tls.clone();
            std::thread::spawn(move || match tls {
                None => {
                    let _ = serve(&fake, &mut stream);
                }
                Some(config) => {
                    let Ok(connection) = rustls::ServerConnection::new(config) else {
                        return;
                    };
                    let mut tls = rustls::StreamOwned::new(connection, stream);
                    if serve(&fake, &mut tls).is_ok() {
                        tls.conn.send_close_notify();
                        let _ = tls.flush();
                    }
                }
            });
        }
    });
    port
}

/// A port on which nothing listens.
fn dead_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn system() -> Arc<ScriptedSystem> {
    Arc::new(ScriptedSystem::new(|program, args| {
        match (program, args.first().copied()) {
            ("sshd", Some("-V")) => Ok(CmdOutput {
                success: true,
                stdout: String::new(),
                stderr: "OpenSSH_9.7p1, OpenSSL 3.3.1 4 Jun 2024\n".into(),
            }),
            ("sshd", Some("-t")) | ("kill", _) => Ok(CmdOutput::ok("")),
            ("date", _) => Ok(CmdOutput::ok("+0000\n")),
            ("sshd", _) => Ok(CmdOutput::failed("not scripted")),
            _ => Err(io::Error::new(io::ErrorKind::NotFound, "not installed")),
        }
    }))
}

/// Runs the CLI in the test root; returns the exit code and stdout.
fn agent(root: &Root, sys: &Arc<ScriptedSystem>, line: &str) -> (i32, String) {
    let mut args = vec!["--root".to_owned(), root.root_arg()];
    args.extend(line.split_whitespace().map(str::to_owned));
    let mut out = Vec::new();
    let code = cli::main_with(&args, sys.clone(), &mut out);
    (code, String::from_utf8(out).unwrap())
}

fn enrol(root: &Root, sys: &Arc<ScriptedSystem>, port: u16) {
    let (code, out) = agent(
        root,
        sys,
        &format!("enroll --server http://127.0.0.1:{port} --token {ENROLL_TOKEN} --insecure-http"),
    );
    assert_eq!(code, 0, "{out}");
}

fn event(n: u64) -> SshdEvent {
    SshdEvent {
        at: 1_796_811_072 + n as i64,
        kind: "accepted".into(),
        os_user: "deploy".into(),
        key_id: format!("alice@acme/laptop-1/{n}"),
        serial: Some(n),
        source_ip: "10.0.0.1".into(),
        reason: String::new(),
    }
}

fn queue(root: &Root, max: usize, events: Vec<SshdEvent>) {
    let (mut spool, _) = Spool::open(root.paths.spool_file(), max).unwrap();
    spool.commit(events, Cursor::None, vec![]).unwrap();
}

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
}

#[test]
fn enrol_poll_apply_report_status_unenrol() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();

    // Not enrolled yet.
    assert_eq!(agent(&root, &sys, "status").0, 1);
    assert_eq!(agent(&root, &sys, "run --once").0, 1);

    // A wrong enrolment token leaves nothing behind.
    let (code, _) = agent(
        &root,
        &sys,
        &format!("enroll --server http://127.0.0.1:{port} --token wrong --insecure-http"),
    );
    assert_eq!(code, 1);
    assert!(!root.paths.state_file().exists());

    // Enrol: host key, host name and versions go to the Team Server.
    let (code, out) = agent(
        &root,
        &sys,
        &format!("enroll --server http://127.0.0.1:{port} --token {ENROLL_TOKEN} --insecure-http"),
    );
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("Enrolled as server srv-42"));
    assert!(!out.contains(AGENT_TOKEN) && !out.contains(ENROLL_TOKEN));
    let sent = fake.enrolments.lock().unwrap()[0].clone();
    assert_eq!(sent.hostname, "prod-01");
    assert_eq!(sent.sshd_version, "OpenSSH_9.7p1");
    assert_eq!(sent.agent_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(
        sent.host_public_key,
        root.host_key.public_key().to_openssh().unwrap()
    );
    let state = State::load(&root.paths).unwrap().unwrap();
    assert_eq!(state.server_id, "srv-42");
    assert_eq!(state.agent_token, AGENT_TOKEN);
    assert_eq!(mode(&root.paths.state_file()), 0o600);
    assert_eq!(mode(&root.paths.state_dir()), 0o700);

    // A second enrolment needs --force.
    let (code, _) = agent(
        &root,
        &sys,
        &format!("enroll --server http://127.0.0.1:{port} --token {ENROLL_TOKEN} --insecure-http"),
    );
    assert_eq!(code, 1);

    // First round: full bundle, applied, reported.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(root.paths.dropin().is_file() && root.paths.krl().is_file());
    assert!(root.paths.principals_dir().join("deploy").is_file());
    let requests = fake.requests();
    assert!(requests.contains(&format!(
        "GET {}?configVersion=0&krlVersion=0",
        routes::AGENT_BUNDLE
    )));
    let report = fake.reports().pop().unwrap();
    assert_eq!((report.config_version, report.krl_version), (1, 1));
    assert!(report.sshd_ok && report.error.is_empty() && report.events.is_empty());
    assert_eq!(report.sshd_version, "OpenSSH_9.7p1");
    assert_eq!(sys.count("kill -HUP 4242"), 1);

    // Second round: 304, nothing is checked or reloaded again.
    let sshd_calls = sys.count("sshd -t");
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(fake.requests().contains(&format!(
        "GET {}?configVersion=1&krlVersion=1",
        routes::AGENT_BUNDLE
    )));
    assert_eq!(sys.count("sshd -t"), sshd_calls);
    assert_eq!(sys.count("kill"), 1);
    assert_eq!(fake.reports().len(), 2);

    // A revocation: new KRL version only; no sshd reload.
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.krl_version = 2;
        bundle.krl = team.krl(2, &[1001]);
    }
    let before = std::fs::read(root.paths.krl()).unwrap();
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_ne!(std::fs::read(root.paths.krl()).unwrap(), before);
    assert_eq!(fake.reports().pop().unwrap().krl_version, 2);
    assert_eq!(sys.count("kill"), 1);

    // The Team Server falls back to an older list: ignored and reported.
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.krl_version = 1;
        bundle.krl = team.krl(1, &[]);
    }
    let current = std::fs::read(root.paths.krl()).unwrap();
    assert_eq!(agent(&root, &sys, "run --once").0, 1);
    assert_eq!(std::fs::read(root.paths.krl()).unwrap(), current);
    let report = fake.reports().pop().unwrap();
    assert_eq!(report.krl_version, 2);
    assert!(report.error.contains("older"), "{}", report.error);
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.krl_version = 2;
        bundle.krl = team.krl(2, &[1001]);
    }
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(fake.reports().pop().unwrap().error.is_empty());

    // Status: versions and health, never the token.
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("Revocation list version:  2"), "{out}");
    assert!(out.contains("Last error:               none"), "{out}");
    assert!(!out.contains(AGENT_TOKEN));
    let (_, json) = agent(&root, &sys, "status --json");
    let json: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["krlVersion"], 2);
    assert_eq!(json["healthy"], true);
    assert!(!json.to_string().contains(AGENT_TOKEN));

    // Unenrol: sshd is as before, the agent's files are gone.
    let (code, out) = agent(&root, &sys, "unenroll");
    assert_eq!(code, 0, "{out}");
    assert!(!root.paths.dropin().exists() && !root.paths.team_dir().exists());
    assert!(!root.paths.state_dir().exists());
    assert!(root.paths.sshd_config().is_file() && root.paths.host_key_pub().is_file());
    assert_eq!(sys.count("kill"), 2);
    assert_eq!(agent(&root, &sys, "status").0, 1);
}

#[test]
fn every_agent_request_carries_the_token_and_a_revoked_token_is_reported() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);

    // The Team Server forgets the agent (server removed by an admin).
    let mut state = State::load(&root.paths).unwrap().unwrap();
    state.agent_token = "no-longer-valid".into();
    state.save(&root.paths).unwrap();
    assert_eq!(agent(&root, &sys, "run --once").0, 1);
    let state = State::load(&root.paths).unwrap().unwrap();
    assert!(
        state.last_server_error.contains("401"),
        "{}",
        state.last_server_error
    );
    assert!(state.last_server_error.contains("enrol the server again"));
    assert!(!state.last_server_error.contains("no-longer-valid"));
    // What sshd uses stays in place while the Team Server is unhappy.
    assert!(root.paths.dropin().is_file() && root.paths.krl().is_file());
    assert_eq!(agent(&root, &sys, "status").0, 2);
}

#[test]
fn events_wait_in_a_bounded_queue_while_the_team_server_is_down() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    let reports_before = fake.reports().len();

    // Outage: the answer is 503. Five events arrive; the queue holds three.
    fake.outage.store(503, Ordering::SeqCst);
    queue(&root, 3, (1..=5).map(event).collect());
    assert_eq!(agent(&root, &sys, "run --once --max-queued-events 3").0, 1);
    assert_eq!(fake.reports().len(), reports_before);
    let (spool, _) = Spool::open(root.paths.spool_file(), 3).unwrap();
    assert_eq!((spool.len(), spool.dropped()), (3, 2));
    drop(spool);
    let state = State::load(&root.paths).unwrap().unwrap();
    assert!(
        state.last_server_error.contains("503"),
        "{}",
        state.last_server_error
    );
    // sshd keeps working from the files already applied.
    assert!(root.paths.krl().is_file());

    // Back: the newest three arrive in order, with the count of the lost.
    fake.outage.store(0, Ordering::SeqCst);
    assert_eq!(agent(&root, &sys, "run --once --max-queued-events 3").0, 0);
    let report = fake.reports().pop().unwrap();
    let serials: Vec<_> = report.events.iter().map(|e| e.serial.unwrap()).collect();
    assert_eq!(serials, [3, 4, 5]);
    assert!(
        report.error.contains("2 sshd events were dropped"),
        "{}",
        report.error
    );
    let (spool, _) = Spool::open(root.paths.spool_file(), 3).unwrap();
    assert_eq!((spool.len(), spool.dropped()), (0, 0));
    drop(spool);

    // Delivered once: the next report has no events and no error.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    let report = fake.reports().pop().unwrap();
    assert!(report.events.is_empty() && report.error.is_empty());
}

#[test]
fn a_long_backlog_is_sent_in_batches() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    queue(&root, 10_000, (1..=1_203).map(event).collect());
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    let sizes: Vec<_> = fake.reports().iter().map(|r| r.events.len()).collect();
    assert_eq!(sizes, [500, 500, 203]);
    let all: Vec<u64> = fake
        .reports()
        .iter()
        .flat_map(|r| {
            r.events
                .iter()
                .map(|e| e.serial.unwrap())
                .collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(all, (1..=1_203).collect::<Vec<_>>());
}

#[test]
fn a_connection_refused_is_survived_and_reported_in_status() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake, None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    let mut state = State::load(&root.paths).unwrap().unwrap();
    state.server_url = format!("http://127.0.0.1:{}", dead_port());
    state.save(&root.paths).unwrap();
    assert_eq!(agent(&root, &sys, "run --once").0, 1);
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 2);
    assert!(out.contains("cannot reach the Team Server"), "{out}");
    assert!(!out.contains(AGENT_TOKEN));
}

#[test]
fn plain_http_to_another_machine_is_refused_at_enrolment() {
    let root = Root::new();
    let sys = system();
    for line in [
        "enroll --server http://team.acme.internal --token x --insecure-http",
        "enroll --server http://127.0.0.1:1 --token x",
        "enroll --server team.acme.internal --token x",
    ] {
        assert_eq!(agent(&root, &sys, line).0, 1, "{line}");
    }
    assert!(!root.paths.state_file().exists());
}

fn fixture(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn tls_server_config() -> Arc<rustls::ServerConfig> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    let certs: Vec<CertificateDer<'static>> =
        CertificateDer::pem_file_iter(fixture("test-server.pem"))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
    let key = PrivateKeyDer::from_pem_file(fixture("test-server.key")).unwrap();
    Arc::new(
        rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .unwrap(),
    )
}

#[test]
fn https_with_a_pinned_ca() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(4, 9));
    let port = start(fake.clone(), Some(tls_server_config()));
    let url = format!("https://localhost:{port}");

    // The pinned CA signs the server certificate: the request goes through.
    let ca = fixture("test-ca.pem");
    let client = TeamClient::new(&url, &Trust::Pinned(&ca), false)
        .unwrap()
        .with_token(AGENT_TOKEN)
        .unwrap();
    let bundle = client.bundle(0, 0).unwrap().unwrap();
    assert_eq!((bundle.config_version, bundle.krl_version), (4, 9));
    assert_eq!(client.bundle(4, 9).unwrap(), None);
    // By address too (the certificate names 127.0.0.1).
    let by_ip = TeamClient::new(
        &format!("https://127.0.0.1:{port}"),
        &Trust::Pinned(&ca),
        false,
    )
    .unwrap()
    .with_token(AGENT_TOKEN)
    .unwrap();
    assert_eq!(by_ip.bundle(4, 9).unwrap(), None);

    // Another CA, or the system's roots, do not vouch for it.
    let other = fixture("other-ca.pem");
    let refused = TeamClient::new(&url, &Trust::Pinned(&other), false)
        .unwrap()
        .with_token(AGENT_TOKEN)
        .unwrap()
        .bundle(0, 0)
        .unwrap_err();
    assert!(matches!(refused, HttpError::Tls(_)), "{refused}");
    if let Ok(system_roots) = TeamClient::new(&url, &Trust::System, false) {
        let refused = system_roots
            .with_token(AGENT_TOKEN)
            .unwrap()
            .bundle(0, 0)
            .unwrap_err();
        assert!(matches!(refused, HttpError::Tls(_)), "{refused}");
    }
    // Nothing was served to the refused clients.
    assert_eq!(fake.requests().len(), 3);

    // The whole agent over HTTPS: enrol with --ca-file, then a round.
    let root = Root::new();
    let sys = system();
    let (code, out) = agent(
        &root,
        &sys,
        &format!(
            "enroll --server {url} --token {ENROLL_TOKEN} --ca-file {}",
            ca.display()
        ),
    );
    assert_eq!(code, 0, "{out}");
    assert_eq!(mode(&root.paths.server_ca_file()), 0o600);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(fake.reports().pop().unwrap().krl_version, 9);
}

#[test]
fn a_login_in_the_auth_log_reaches_the_team_server() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    let log = root.paths.at("/var/log/auth.log");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(
        &log,
        "Dec  9 10:00:00 prod-01 sshd[1]: Accepted password for old from 10.0.0.9 port 1 ssh2\n",
    )
    .unwrap();

    // The service, as systemd would run it (log source auto-detected).
    let (thread_sys, root_arg) = (sys.clone(), root.root_arg());
    std::thread::spawn(move || {
        let args = ["--root".to_owned(), root_arg, "run".to_owned()];
        cli::main_with(&args, thread_sys, &mut Vec::new())
    });
    let wait_for = |what: &str, done: &dyn Fn() -> bool| {
        let started = Instant::now();
        while !done() {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "timed out: {what}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    wait_for("first report", &|| !fake.reports().is_empty());
    assert!(root.paths.dropin().is_file());
    // The follower starts at the end of the log; give it its first look.
    std::thread::sleep(Duration::from_millis(1500));

    // The process behind the login the log is about to show; the second
    // login further down has none and is marked.
    common::fake_process(
        &root.paths,
        812,
        4242,
        "sshd",
        0,
        5_000,
        "sshd: deploy [priv]",
    );
    let line = "2026-12-09T10:11:12.000000+00:00 prod-01 sshd[812]: Accepted publickey for deploy from 172.17.0.1 port 41464 ssh2: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s ID alice@acme/laptop-1/1001 (serial 1001) CA ED25519 SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s\n";
    let mut file = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
    file.write_all(line.as_bytes()).unwrap();
    wait_for("the login event", &|| {
        fake.reports().iter().any(|r| !r.events.is_empty())
    });
    let events: Vec<SshdEvent> = fake.reports().into_iter().flat_map(|r| r.events).collect();
    assert_eq!(
        events,
        [SshdEvent {
            at: 1_796_811_072,
            kind: "accepted".into(),
            os_user: "deploy".into(),
            key_id: "alice@acme/laptop-1/1001".into(),
            serial: Some(1001),
            source_ip: "172.17.0.1".into(),
            reason: String::new(),
        }],
        "history from before the agent is not reported, the new login once"
    );
    // The live-session table on disk knows the login's process.
    let (spool, _) = Spool::open(root.paths.spool_file(), 100).unwrap();
    assert_eq!(spool.sessions().len(), 1);
    assert_eq!(spool.sessions()[0].start_ticks, Some(5_000));
    drop(spool);

    // A line nobody stands behind (`logger -t sshd` by a local user).
    let forged = line
        .replace("sshd[812]", "sshd[31337]")
        .replace("41464", "50000");
    file.write_all(forged.as_bytes()).unwrap();
    wait_for("the unverified login event", &|| {
        fake.reports()
            .iter()
            .flat_map(|r| r.events.iter())
            .any(|e| e.reason.starts_with("unverified log line"))
    });

    // Unenrol under a running service: it must not write the files back.
    assert_eq!(agent(&root, &sys, "unenroll").0, 0);
    assert!(!root.paths.dropin().exists() && !root.paths.state_file().exists());
    // Another login wakes the service; it must notice and stay away.
    let reports = fake.reports().len();
    file.write_all(line.replace("41464", "41465").as_bytes())
        .unwrap();
    std::thread::sleep(Duration::from_secs(4));
    assert!(!root.paths.dropin().exists() && !root.paths.state_file().exists());
    assert!(!root.paths.team_dir().exists());
    assert_eq!(fake.reports().len(), reports, "no report after unenroll");
}

// ───────────────────────── phase 2 ─────────────────────────

/// `sshd -T` as an sshd whose configuration holds only the team drop-in.
fn system_with_effective_settings(root: &Root) -> Arc<ScriptedSystem> {
    let paths = root.paths.clone();
    Arc::new(ScriptedSystem::new(move |program, args| {
        match (program, args.first().copied()) {
            ("sshd", Some("-V")) => Ok(CmdOutput {
                success: true,
                stdout: String::new(),
                stderr: "OpenSSH_9.7p1, OpenSSL 3.3.1 4 Jun 2024\n".into(),
            }),
            ("sshd", Some("-T")) => {
                let dropin = std::fs::read_to_string(paths.dropin()).unwrap_or_default();
                let mut out = dropin
                    .lines()
                    .filter(|l| !l.starts_with('#'))
                    .filter_map(|l| l.split_once(' '))
                    .map(|(k, v)| format!("{} {v}\n", k.to_ascii_lowercase()))
                    .collect::<String>();
                if !dropin.contains("PasswordAuthentication") {
                    out.push_str(
                        "pubkeyauthentication yes\npasswordauthentication yes\n\
                         kbdinteractiveauthentication no\nauthorizedkeysfile .ssh/authorized_keys\n",
                    );
                }
                Ok(CmdOutput::ok(&out))
            }
            ("sshd", Some("-t")) => Ok(CmdOutput::ok("")),
            ("kill", _) => {
                // A signalled process exits.
                common::remove_process(&paths, args[1].parse().unwrap());
                Ok(CmdOutput::ok(""))
            }
            ("date", _) => Ok(CmdOutput::ok("+0000\n")),
            _ => Err(io::Error::new(io::ErrorKind::NotFound, "not installed")),
        }
    }))
}

fn live_session(team: &Team, pid: u32, user: &str, serial: u64) -> OpenSession {
    use jafari_team_ca::CaSigner;
    OpenSession {
        ip: "10.0.0.7".into(),
        port: 40_000 + pid,
        os_user: user.into(),
        key_id: format!("{user}@acme/laptop/{serial}"),
        serial: Some(serial),
        at: 1_796_811_072,
        pid: Some(pid),
        key_fp: format!("SHA256:device-key-of-{serial}"),
        ca_fp: jafari_team_agent::krl::fingerprint(&team.user_ca.public_key().to_bytes().unwrap()),
        start_ticks: Some(u64::from(pid) * 10),
        closing: None,
        gone: false,
    }
}

fn all_events(fake: &Fake) -> Vec<SshdEvent> {
    fake.reports().into_iter().flat_map(|r| r.events).collect()
}

#[test]
fn a_revoked_certificate_ends_its_live_session_and_no_other() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system_with_effective_settings(&root);
    enrol(&root, &sys, port);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);

    // Three live sessions, as the follower recorded them, and the listener
    // (its pid is in sshd's pid file). The service is not running: what it
    // knows after the restart below, it knows from disk.
    common::fake_process(
        &root.paths,
        4242,
        1,
        "sshd",
        0,
        1,
        "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
    );
    for (pid, user) in [(200, "deploy"), (300, "intern"), (400, "ops")] {
        common::fake_process(
            &root.paths,
            pid,
            4242,
            "sshd",
            0,
            u64::from(pid) * 10,
            &format!("sshd: {user} [priv]"),
        );
    }
    let sessions = vec![
        live_session(&team, 200, "deploy", 1001),
        live_session(&team, 300, "intern", 1002),
        live_session(&team, 400, "ops", 1003),
    ];
    {
        let (mut spool, _) = Spool::open(root.paths.spool_file(), 100).unwrap();
        spool.commit(vec![], Cursor::None, sessions).unwrap();
    }
    // Nothing is revoked: nobody is signalled.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(sys.count("kill -TERM"), 0);
    let (_, out) = agent(&root, &sys, "status");
    assert!(
        out.contains("Live sessions:            3 (revoked, being handled: 0)"),
        "{out}"
    );

    // Serial 1001 is revoked.
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.krl_version = 2;
        bundle.krl = team.krl(2, &[1001]);
    }
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(
        sys.calls()
            .iter()
            .filter(|c| c.starts_with("kill -"))
            .collect::<Vec<_>>(),
        ["kill -HUP 4242", "kill -TERM 200"]
    );
    let terminated: Vec<SshdEvent> = all_events(&fake)
        .into_iter()
        .filter(|e| e.kind == "terminated")
        .collect();
    assert_eq!(terminated.len(), 1);
    assert_eq!(terminated[0].os_user, "deploy");
    assert_eq!(terminated[0].key_id, "deploy@acme/laptop/1001");
    assert_eq!(terminated[0].serial, Some(1001));
    assert_eq!(terminated[0].source_ip, "10.0.0.7");
    assert_eq!(
        terminated[0].reason,
        "certificate serial 1001 revoked; SIGTERM"
    );
    // Again and again: nothing more.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(sys.count("kill -TERM"), 1);
    assert_eq!(
        all_events(&fake)
            .iter()
            .filter(|e| e.kind == "terminated")
            .count(),
        1
    );

    // A cautious rollout: with --no-terminate a revoked session is reported
    // and left alone …
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.krl_version = 3;
        bundle.krl = team.krl(3, &[1001, 1002]);
    }
    assert_eq!(agent(&root, &sys, "run --once --no-terminate").0, 0);
    assert_eq!(sys.count("kill -TERM"), 1);
    let left: Vec<SshdEvent> = all_events(&fake)
        .into_iter()
        .filter(|e| e.kind == "revoked-active")
        .collect();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].os_user, "intern");
    assert!(
        left[0]
            .reason
            .ends_with("session not ended: termination is switched off (--no-terminate)")
    );
    // … until the agent runs without it.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(sys.count("kill -TERM 300"), 1);
    // The third session was never touched.
    assert_eq!(sys.count("kill -TERM 400"), 0);
    assert!(root.paths.at("/proc/400").is_dir() && root.paths.at("/proc/4242").is_dir());
}

#[test]
fn certificates_only_goes_from_pending_to_on_to_off() {
    let team = Team::new();
    let mut bundle = team.bundle(1, 1);
    bundle.enforce_certificates_only = true;
    let fake = Fake::new(bundle);
    let port = start(fake.clone(), None);
    let root = Root::new();
    // Nothing but the Include: no setting of the main file gets in the way.
    std::fs::write(
        root.paths.sshd_config(),
        "Include /etc/ssh/sshd_config.d/*.conf\n",
    )
    .unwrap();
    let sys = system_with_effective_settings(&root);
    enrol(&root, &sys, port);
    let dropin = || std::fs::read_to_string(root.paths.dropin()).unwrap();
    let enforcement = || -> Vec<String> {
        all_events(&fake)
            .into_iter()
            .filter(|e| e.kind == "enforcement")
            .map(|e| e.reason)
            .collect()
    };

    // No certificate login seen yet: pending, and the Team Server is told.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(!dropin().contains("PasswordAuthentication"));
    let report = fake.reports().pop().unwrap();
    assert!(
        report
            .error
            .starts_with("certificates only: pending: no login with a team certificate"),
        "{}",
        report.error
    );
    assert_eq!(enforcement().len(), 1);
    assert!(enforcement()[0].starts_with("pending: "));
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 2, "{out}");
    assert!(out.contains("Certificates only:        pending: "), "{out}");
    // Still pending, said once.
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert_eq!(enforcement().len(), 1);

    // The follower sees a login with a certificate of the team's CA.
    {
        use jafari_team_ca::CaSigner;
        let ca =
            jafari_team_agent::krl::fingerprint(&team.user_ca.public_key().to_bytes().unwrap());
        let (mut spool, _) = Spool::open(root.paths.spool_file(), 100).unwrap();
        spool.note_cert_logins(&[(ca, i64::MAX / 2)]);
        spool.commit(vec![], Cursor::None, vec![]).unwrap();
    }
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    // The agent asked for the whole bundle again to apply it.
    assert!(
        fake.requests()
            .iter()
            .rev()
            .take(3)
            .any(|r| r.contains("configVersion=0"))
    );
    for line in [
        "PasswordAuthentication no\n",
        "KbdInteractiveAuthentication no\n",
        "AuthorizedKeysFile none\n",
        "PubkeyAuthentication yes\n",
    ] {
        assert!(dropin().contains(line), "{line}");
    }
    assert_eq!(enforcement().last().unwrap(), "on");
    assert!(fake.reports().pop().unwrap().error.is_empty());
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("Certificates only:        on"), "{out}");
    let (_, json) = agent(&root, &sys, "status --json");
    let json: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["certificatesOnly"]["inEffect"], true);
    assert_eq!(json["certificatesOnly"]["state"], "on");
    let reloads = sys.count("kill -HUP");

    // Switched off in the Team Server.
    {
        let mut bundle = fake.bundle.lock().unwrap();
        bundle.config_version = 2;
        bundle.enforce_certificates_only = false;
    }
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(!dropin().contains("PasswordAuthentication"));
    assert!(dropin().contains("TrustedUserCAKeys "));
    assert_eq!(enforcement().last().unwrap(), "off");
    assert_eq!(sys.count("kill -HUP"), reloads + 1);
    assert_eq!(agent(&root, &sys, "status").0, 0);
}

#[test]
fn assume_cert_login_works_switches_enforcement_on_at_once() {
    let team = Team::new();
    let mut bundle = team.bundle(1, 1);
    bundle.enforce_certificates_only = true;
    let fake = Fake::new(bundle);
    let port = start(fake.clone(), None);
    let root = Root::new();
    // The main file of the test root says `PasswordAuthentication no`
    // after the Include: no conflict.
    let sys = system_with_effective_settings(&root);
    enrol(&root, &sys, port);
    assert_eq!(
        agent(&root, &sys, "run --once --assume-cert-login-works").0,
        0
    );
    assert!(
        std::fs::read_to_string(root.paths.dropin())
            .unwrap()
            .contains("AuthorizedKeysFile none\n")
    );
    assert_eq!(
        all_events(&fake)
            .into_iter()
            .filter(|e| e.kind == "enforcement")
            .map(|e| e.reason)
            .collect::<Vec<_>>(),
        ["on"]
    );
}

#[test]
fn the_enrolment_token_can_come_from_standard_input() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let enroll = |flag: &str, input: &str| {
        let root = Root::new();
        let mut args = vec!["--root".to_owned(), root.root_arg()];
        args.extend(
            format!("enroll --server http://127.0.0.1:{port} --insecure-http {flag}")
                .split_whitespace()
                .map(str::to_owned),
        );
        let mut out = Vec::new();
        let code = cli::main_io(&args, system(), &mut out, &mut input.as_bytes());
        (code, root)
    };
    // A trailing newline, as `echo` or a paste leaves it.
    let (code, root) = enroll("--token-stdin", &format!("{ENROLL_TOKEN}\n"));
    assert_eq!(code, 0);
    assert!(State::load(&root.paths).unwrap().unwrap().is_enrolled());
    assert_eq!(enroll("--token -", ENROLL_TOKEN).0, 0);
    assert_eq!(fake.enrolments.lock().unwrap().len(), 2);
    // Nothing on standard input, a wrong token, two sources at once.
    assert_eq!(enroll("--token-stdin", "").0, 1);
    assert_eq!(enroll("--token-stdin", "wrong\n").0, 1);
    assert_eq!(
        enroll(&format!("--token-stdin --token {ENROLL_TOKEN}"), "").0,
        64
    );
    assert_eq!(enroll("--token - --token-file /nonexistent", "").0, 64);
    assert_eq!(fake.enrolments.lock().unwrap().len(), 2);
}

#[test]
fn a_stale_revocation_list_fails_status_and_is_reported() {
    let team = Team::new();
    let fake = Fake::new(team.bundle(1, 1));
    let port = start(fake.clone(), None);
    let root = Root::new();
    let sys = system();
    enrol(&root, &sys, port);
    // Enrolled, never polled: not healthy.
    assert_eq!(agent(&root, &sys, "status").0, 2);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("Last successful poll:"), "{out}");
    assert!(out.contains("Revocation list applied:"), "{out}");
    assert!(!out.contains("STALE"), "{out}");

    // The last successful poll was 20 minutes ago.
    let mut state = State::load(&root.paths).unwrap().unwrap();
    let polled = state.last_poll_at.unwrap();
    state.last_poll_at = Some(polled - 1_200);
    state.save(&root.paths).unwrap();
    let (code, out) = agent(&root, &sys, "status");
    assert_eq!(code, 2, "{out}");
    assert!(out.contains("STALE (older than 300 s)"), "{out}");
    let (code, json) = agent(&root, &sys, "status --json");
    assert_eq!(code, 2);
    let json: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["stale"], true);
    assert_eq!(json["healthy"], false);
    assert!(json["pollAgeSecs"].as_i64().unwrap() >= 1_200);
    // A wider threshold accepts it; a narrower one does not.
    assert_eq!(agent(&root, &sys, "status --max-poll-age 3600").0, 0);
    assert_eq!(agent(&root, &sys, "status --max-poll-age 60").0, 2);
    assert_eq!(agent(&root, &sys, "status --max-poll-age 0").0, 64);

    // The bundle route fails while reports still get through: the agent
    // says how old its list is.
    fake.bundle_outage.store(503, Ordering::SeqCst);
    assert_eq!(agent(&root, &sys, "run --once").0, 1);
    let report = fake.reports().pop().unwrap();
    assert!(
        report
            .error
            .contains("revocation list version 1 was last confirmed by the Team Server 12"),
        "{}",
        report.error
    );
    let state = State::load(&root.paths).unwrap().unwrap();
    assert!(
        state.last_server_error.starts_with("bundle: "),
        "{}",
        state.last_server_error
    );
    assert_eq!(agent(&root, &sys, "status --max-poll-age 3600").0, 2);
    // Back: polled again, nothing to complain about.
    fake.bundle_outage.store(0, Ordering::SeqCst);
    assert_eq!(agent(&root, &sys, "run --once").0, 0);
    assert!(fake.reports().pop().unwrap().error.is_empty());
    assert_eq!(agent(&root, &sys, "status").0, 0);
}
