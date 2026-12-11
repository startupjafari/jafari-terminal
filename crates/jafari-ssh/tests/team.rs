//! Team servers (docs/teams/ARCHITECTURE.md §3): login by a user certificate
//! on the device key, and trust by host certificate only — against the
//! in-process server, no Docker.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use jafari_security::SecretString;
use jafari_ssh::testing::{HOST_KEY_1, HOST_KEY_2, TeamPki, TeamSetup, TestServer, device_key};
use jafari_ssh::{
    Auth, Connection, HostKeyVerifier, Options, PtyRequest, ServerKey, ShellEvent, SshError,
    Target, TeamHostReason, Verification,
};

/// A known-hosts store that must never be asked about a team server.
struct Known {
    trusted: Option<ServerKey>,
    asked: std::sync::atomic::AtomicUsize,
}

impl Known {
    fn new(trusted: Option<ServerKey>) -> Arc<Self> {
        Arc::new(Self {
            trusted,
            asked: Default::default(),
        })
    }

    fn asked(&self) -> usize {
        self.asked.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl HostKeyVerifier for Known {
    fn verify(&self, _host: &str, _port: u16, key: &ServerKey) -> Verification {
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        match &self.trusted {
            Some(k) if k.public_key == key.public_key => Verification::Trusted,
            _ => Verification::Unknown,
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn opts() -> Options {
    Options {
        connect_timeout: Duration::from_secs(5),
        keepalive_interval: None,
        keepalive_max: 3,
    }
}

const HOST: &str = "127.0.0.1";

struct Space {
    pki: TeamPki,
    device: (String, String),
}

impl Space {
    fn new() -> Self {
        Self {
            pki: TeamPki::new(),
            device: device_key(),
        }
    }

    /// A correctly prepared team server: host certificate for 127.0.0.1,
    /// `deploy` open to `env-prod`, `intern` to `env-dev`.
    fn setup(&self) -> TeamSetup {
        TeamSetup {
            host_certificate: Some(self.pki.host_certificate(HOST_KEY_1, &[HOST])),
            user_ca: Some(self.pki.user_ca_line()),
            principals: vec![
                ("deploy".into(), vec!["env-prod".into()]),
                ("intern".into(), vec!["env-dev".into()]),
            ],
            ..TeamSetup::default()
        }
    }

    fn target(&self, port: u16, user: &str, certificate: String) -> Target {
        Target {
            host: HOST.into(),
            port,
            username: user.into(),
            auth: Auth::TeamCertificate {
                device_key: SecretString::new(self.device.0.clone()),
                certificate,
                host_cas: vec![self.pki.host_ca_line()],
                gateway_ticket: None,
            },
        }
    }

    fn cert(&self, principals: &[&str]) -> String {
        self.pki.user_certificate(&self.device.1, 1001, principals)
    }
}

async fn open(target: &Target, known: Arc<Known>) -> Result<Connection, SshError> {
    Connection::open(target, None, &opts(), known).await
}

#[tokio::test]
async fn certificate_login_with_a_trusted_host_certificate() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    let known = Known::new(None);
    let conn = open(
        &space.target(server.port(), "deploy", space.cert(&["env-prod"])),
        known.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        known.asked(),
        0,
        "a team server is never looked up in known hosts"
    );
    assert_eq!(server.certificate_logins(), ["alice@acme/laptop-1/1001"]);
    // The rest of the engine works on such a connection as on any other.
    let mut shell = conn
        .shell(&PtyRequest {
            term: "xterm".into(),
            cols: 80,
            rows: 24,
        })
        .await
        .unwrap();
    shell.writer().write_all(b"hello\r").await.unwrap();
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !text.contains("OUT:hello") {
            if let ShellEvent::Data(d) = shell.next().await {
                text.push_str(&String::from_utf8_lossy(&d));
            }
        }
    })
    .await
    .unwrap();
    conn.close().await;
}

#[tokio::test]
async fn principals_decide_which_os_user_is_allowed() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    // An env-dev certificate cannot become `deploy` (needs env-prod)…
    let err = open(
        &space.target(server.port(), "deploy", space.cert(&["env-dev"])),
        Known::new(None),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "ssh.auth_failed", "{err:?}");
    // …but it is `intern`.
    open(
        &space.target(server.port(), "intern", space.cert(&["env-dev"])),
        Known::new(None),
    )
    .await
    .unwrap()
    .close()
    .await;
}

#[tokio::test]
async fn user_certificate_of_a_foreign_ca_is_refused() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    let foreign = TeamPki::new();
    let forged = foreign.user_certificate(&space.device.1, 7, &["env-prod"]);
    let err = open(
        &space.target(server.port(), "deploy", forged),
        Known::new(None),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "ssh.auth_failed", "{err:?}");
    assert!(server.certificate_logins().is_empty());
}

#[tokio::test]
async fn expired_user_certificate_is_refused() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    let expired =
        space
            .pki
            .user_certificate_at(&space.device.1, 9, &["env-prod"], now() - 7200, 3600);
    let err = open(
        &space.target(server.port(), "deploy", expired),
        Known::new(None),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "ssh.auth_failed", "{err:?}");
}

#[tokio::test]
async fn certificate_for_another_device_key_is_not_sent() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    let other = device_key();
    let cert = space.pki.user_certificate(&other.1, 3, &["env-prod"]);
    let err = open(
        &space.target(server.port(), "deploy", cert),
        Known::new(None),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "ssh.team_credential_invalid", "{err:?}");
}

async fn host_refusal(setup: TeamSetup, host_key: &str, space: &Space) -> (SshError, usize) {
    let server = TestServer::start_team(host_key, "pw", setup).await;
    // Even a key the user once trusted personally does not make a team
    // server trusted: only the certificate counts.
    let known = Known::new(Some(server.key.clone()));
    let err = open(
        &space.target(server.port(), "deploy", space.cert(&["env-prod"])),
        known.clone(),
    )
    .await
    .unwrap_err();
    assert!(
        server.certificate_logins().is_empty(),
        "no credential is offered to an untrusted host"
    );
    (err, known.asked())
}

fn reason(err: &SshError) -> TeamHostReason {
    let SshError::TeamHost { reason, .. } = err else {
        panic!("expected a team host error, got {err:?}");
    };
    assert_eq!(err.code(), "ssh.team_host_untrusted");
    assert!(!err.is_transient(), "never retried automatically");
    *reason
}

#[tokio::test]
async fn bare_host_key_is_refused_for_a_team_target_without_a_prompt() {
    let space = Space::new();
    let setup = TeamSetup {
        host_certificate: None,
        ..space.setup()
    };
    let (err, asked) = host_refusal(setup, HOST_KEY_1, &space).await;
    assert_eq!(reason(&err), TeamHostReason::NoCertificate);
    assert_eq!(asked, 0, "no known-hosts lookup, so no trust question");
    assert!(!matches!(err, SshError::HostKey(_)));
}

#[tokio::test]
async fn host_certificate_of_a_foreign_ca_is_refused() {
    let space = Space::new();
    let foreign = TeamPki::new();
    let setup = TeamSetup {
        host_certificate: Some(foreign.host_certificate(HOST_KEY_1, &[HOST])),
        ..space.setup()
    };
    let (err, asked) = host_refusal(setup, HOST_KEY_1, &space).await;
    assert_eq!(reason(&err), TeamHostReason::UnknownAuthority);
    assert_eq!(asked, 0);
}

#[tokio::test]
async fn expired_host_certificate_is_refused() {
    let space = Space::new();
    let setup = TeamSetup {
        host_certificate: Some(space.pki.host_certificate_at(
            HOST_KEY_1,
            &[HOST],
            now() - 7200,
            3600,
        )),
        ..space.setup()
    };
    let (err, _) = host_refusal(setup, HOST_KEY_1, &space).await;
    assert_eq!(reason(&err), TeamHostReason::Expired);
}

#[tokio::test]
async fn host_certificate_for_another_name_is_refused() {
    let space = Space::new();
    let setup = TeamSetup {
        host_certificate: Some(
            space
                .pki
                .host_certificate(HOST_KEY_1, &["prod-01.acme.internal"]),
        ),
        ..space.setup()
    };
    let (err, _) = host_refusal(setup, HOST_KEY_1, &space).await;
    assert_eq!(reason(&err), TeamHostReason::WrongHost);
    assert!(err.to_string().contains("another host name"), "{err}");
}

#[tokio::test]
async fn user_certificate_as_a_host_certificate_is_refused() {
    let space = Space::new();
    // A *user* certificate signed by the host CA over the host key.
    let host_pub = TestServer::start(HOST_KEY_1, "pw").await.key.public_key;
    let wrong_type = TeamPki {
        user_ca: jafari_team_ca::FileSigner::from_openssh(&space.pki.host_ca.to_openssh().unwrap())
            .unwrap(),
        host_ca: jafari_team_ca::FileSigner::generate("unused").unwrap(),
    }
    .user_certificate(&host_pub, 5, &[HOST]);
    let setup = TeamSetup {
        host_certificate: Some(wrong_type),
        ..space.setup()
    };
    let (err, _) = host_refusal(setup, HOST_KEY_1, &space).await;
    assert_eq!(reason(&err), TeamHostReason::NotHostCertificate);
}

#[tokio::test]
async fn a_space_without_host_cas_connects_nowhere() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_1, "pw", space.setup()).await;
    let mut target = space.target(server.port(), "deploy", space.cert(&["env-prod"]));
    if let Auth::TeamCertificate { host_cas, .. } = &mut target.auth {
        host_cas.clear();
    }
    let err = open(&target, Known::new(None)).await.unwrap_err();
    assert_eq!(err.code(), "ssh.team_credential_invalid", "{err:?}");
}

/// Personal mode is untouched: the same server, reached as a personal
/// target, is judged by the known-hosts store and never by its certificate.
#[tokio::test]
async fn personal_target_ignores_host_certificates() {
    let space = Space::new();
    let server = TestServer::start_team(HOST_KEY_2, "pw", {
        let mut s = space.setup();
        s.host_certificate = Some(space.pki.host_certificate(HOST_KEY_2, &[HOST]));
        s
    })
    .await;
    let personal = Target {
        host: HOST.into(),
        port: server.port(),
        username: "tester".into(),
        auth: Auth::Password(Some(SecretString::new("pw"))),
    };
    // Unknown key → the usual question, with the plain key for the dialog.
    let known = Known::new(None);
    let err = open(&personal, known.clone()).await.unwrap_err();
    let SshError::HostKey(problem) = &err else {
        panic!("expected the usual host key error, got {err:?}");
    };
    assert_eq!(err.code(), "ssh.hostkey_unknown");
    assert_eq!(problem.key, server.key);
    assert_eq!(known.asked(), 1);
    // Trusted key → connects with a password, as before.
    open(&personal, Known::new(Some(server.key.clone())))
        .await
        .unwrap()
        .close()
        .await;
    assert!(server.certificate_logins().is_empty());
}

/// A team gateway (TD-042): the certificate is the first step, the engine
/// answers the gateway's ticket prompt by itself with the ticket it holds.
#[tokio::test]
async fn through_a_gateway_the_ticket_is_answered_automatically() {
    let space = Space::new();
    let ticket = "jgt_the-one-time-ticket";
    let gateway = TestServer::start_team(
        HOST_KEY_1,
        "pw",
        TeamSetup {
            gateway_ticket: Some(ticket.into()),
            principals: vec![("deploy%web".into(), vec!["env-prod".into()])],
            ..space.setup()
        },
    )
    .await;
    let with = |t: Option<&str>| {
        let mut target = space.target(gateway.port(), "deploy%web", space.cert(&["env-prod"]));
        if let Auth::TeamCertificate { gateway_ticket, .. } = &mut target.auth {
            *gateway_ticket = t.map(SecretString::new);
        }
        target
    };

    let conn = open(&with(Some(ticket)), Known::new(None)).await.unwrap();
    assert_eq!(gateway.ticket_answers(), [ticket]);
    assert_eq!(gateway.certificate_logins(), ["alice@acme/laptop-1/1001"]);
    conn.close().await;

    // A ticket the gateway (the Team Server) does not take.
    let e = open(&with(Some("jgt_used-already")), Known::new(None))
        .await
        .unwrap_err();
    assert!(matches!(e, SshError::GatewayTicket(_)), "{e:?}");
    assert_eq!(e.code(), "ssh.gateway_ticket_refused");
    // No ticket at all: the certificate alone does not get in.
    let e = open(&with(None), Known::new(None)).await.unwrap_err();
    assert_eq!(e.code(), "ssh.auth_failed");
    assert_eq!(
        gateway.ticket_answers().len(),
        2,
        "nothing was sent without a ticket"
    );
}

/// The ticket goes only to the gateway's own question: a server that asks
/// something else after the certificate gets no answer at all.
#[tokio::test]
async fn the_ticket_is_not_given_to_another_question() {
    let space = Space::new();
    let server = TestServer::start_team(
        HOST_KEY_1,
        "pw",
        TeamSetup {
            gateway_ticket: Some("jgt_x".into()),
            gateway_prompt_name: Some("Password".into()),
            ..space.setup()
        },
    )
    .await;
    let mut target = space.target(server.port(), "deploy", space.cert(&["env-prod"]));
    if let Auth::TeamCertificate { gateway_ticket, .. } = &mut target.auth {
        *gateway_ticket = Some(SecretString::new("jgt_x"));
    }
    let e = open(&target, Known::new(None)).await.unwrap_err();
    assert_eq!(e.code(), "ssh.gateway_ticket_refused");
    assert!(server.ticket_answers().is_empty());
}
