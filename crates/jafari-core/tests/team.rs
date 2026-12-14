//! The team client against a small in-process Team Server (plain HTTP on
//! loopback) and the in-process SSH server: sign-in, device approval,
//! certificates (issue, renew, offline, expired), the catalog, connecting,
//! reporting, 401 and sign-out. No Docker, no network.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use jafari_core::flow::FrameSink;
use jafari_core::remote::audit::AuditEntry;
use jafari_core::security::KdfParams;
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::ssh::testing::{HOST_KEY_1, HOST_KEY_2, TeamPki, TeamSetup, TestServer};
use jafari_core::storage::SshProfileInput;
use jafari_core::team::{TeamCertificateState, TeamMode, TeamState, TeamStatus};
use jafari_core::{Core, CoreEvent, CoreOptions, Paths, SessionInfo, SessionKind, SessionState};
use jafari_team_proto as proto;
use jafari_team_proto::phase2 as p2;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

// ───────────────────────── the fake Team Server ─────────────────────────

struct Request {
    method: String,
    path: String,
    authorization: Option<String>,
    user_agent: Option<String>,
    body: String,
}

struct State {
    pki: TeamPki,
    api_version: u32,
    /// What `/auth/login/poll` answers, one per call; the last one repeats.
    poll: Vec<proto::LoginStatus>,
    logins_started: u32,
    token: String,
    session_valid: bool,
    require_approval: bool,
    register_conflicts: u32,
    devices: Vec<proto::Device>,
    registrations: u32,
    nonces: Vec<String>,
    serial: u64,
    /// Seconds from now the answer claims for `renewAfter` / `validBefore`.
    renew_in: i64,
    valid_for: i64,
    principals: Vec<String>,
    servers: Vec<proto::AccessibleServer>,
    paged_servers: bool,
    personal_servers_allowed: bool,
    events: Vec<proto::ClientEvents>,
    refuse_events: bool,
    presence: Vec<proto::PresenceReport>,
    logouts: u32,
    /// Every request seen: `METHOD path`.
    log: Vec<String>,
    user_agents: Vec<String>,
    /// Protected routes called without the right bearer token.
    unauthenticated: Vec<String>,
    /// The device the session is bound to (`Me.deviceId`, phase 2).
    bound_device: Option<String>,
    role: proto::Role,
    /// Phase 2 routes answer 404 (a phase 1 Team Server).
    phase1: bool,
    requestable: Vec<p2::RequestableAccess>,
    /// The member's own requests (newest first) and those awaiting them.
    requests: Vec<p2::AccessRequest>,
    inbox: Vec<p2::AccessRequest>,
    decisions: Vec<(String, bool, String)>,
    handoff_disabled: bool,
    tickets: u32,
    /// Phase 3: gateway routes (`None`: a Team Server older than phase 3).
    routes: Option<Vec<proto::gateway::GatewayRoute>>,
    /// Phase 3: `GET /access/capabilities` (`None`: 404).
    approver: Option<bool>,
    /// Running grants of others this member may end (`scope=granted`).
    granted: Vec<p2::AccessRequest>,
    ended: Vec<(String, String)>,
    /// TD-042: `POST /me/gateway-tickets` — `None`: 404 (an older Team
    /// Server), `Some(Err(status))`: that error, `Some(Ok(()))`: tickets.
    gateway_tickets: Option<Result<(), u16>>,
    /// Ticket requests seen, with the ticket answered.
    ticket_requests: Vec<(proto::gateway::GatewayTicketRequest, String)>,
}

struct Fake {
    port: u16,
    state: Arc<Mutex<State>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

fn api_error(status: u16, code: &str) -> (u16, String) {
    (
        status,
        json!({ "code": code, "message": format!("fake: {code}") }).to_string(),
    )
}

fn ok<T: serde::Serialize>(v: &T) -> (u16, String) {
    (200, serde_json::to_string(v).unwrap())
}

impl State {
    fn new() -> Self {
        Self {
            pki: TeamPki::new(),
            api_version: proto::API_VERSION,
            poll: vec![proto::LoginStatus::Approved],
            logins_started: 0,
            token: "tok-secret-1".into(),
            session_valid: true,
            require_approval: false,
            register_conflicts: 0,
            devices: Vec::new(),
            registrations: 0,
            nonces: Vec::new(),
            serial: 1000,
            renew_in: 1800,
            valid_for: 3600,
            principals: vec!["env-prod".into()],
            servers: Vec::new(),
            paged_servers: false,
            personal_servers_allowed: true,
            events: Vec::new(),
            refuse_events: false,
            presence: Vec::new(),
            logouts: 0,
            log: Vec::new(),
            user_agents: Vec::new(),
            unauthenticated: Vec::new(),
            bound_device: None,
            role: proto::Role::Admin,
            phase1: false,
            requestable: Vec::new(),
            requests: Vec::new(),
            inbox: Vec::new(),
            decisions: Vec::new(),
            handoff_disabled: false,
            tickets: 0,
            routes: None,
            approver: None,
            granted: Vec::new(),
            ended: Vec::new(),
            gateway_tickets: None,
            ticket_requests: Vec::new(),
        }
    }

    /// Labels of the grants in force and when the first of them ends.
    fn grants(&self) -> (Vec<String>, Option<i64>) {
        let t = now();
        let live: Vec<&p2::AccessRequest> = self
            .requests
            .iter()
            .filter(|r| {
                r.status == p2::AccessRequestStatus::Approved
                    && r.grant_expires_at.is_some_and(|e| e > t)
            })
            .collect();
        (
            live.iter().map(|r| r.principal.clone()).collect(),
            live.iter().filter_map(|r| r.grant_expires_at).min(),
        )
    }

    fn member(&self) -> proto::Member {
        proto::Member {
            id: "m-alice".into(),
            login: "alice".into(),
            email: "alice@acme.test".into(),
            display_name: "Alice A.".into(),
            role: self.role,
            active: true,
            idp_groups: vec![],
            created_at: 0,
            last_seen_at: None,
        }
    }

    fn handle(&mut self, port: u16, req: &Request) -> (u16, String) {
        use proto::routes as r;
        let path = req.path.split('?').next().unwrap_or_default().to_owned();
        self.log.push(format!("{} {}", req.method, req.path));
        self.user_agents
            .push(req.user_agent.clone().unwrap_or_default());
        let public = [r::META, r::LOGIN_START, r::LOGIN_POLL].contains(&path.as_str());
        if !public {
            if req.authorization.as_deref() != Some(&format!("Bearer {}", self.token)) {
                self.unauthenticated.push(path.clone());
                return api_error(401, "unauthorized");
            }
            if !self.session_valid {
                return api_error(401, "unauthorized");
            }
        }
        let body: Value = serde_json::from_str(&req.body).unwrap_or(Value::Null);
        match (req.method.as_str(), path.as_str()) {
            ("GET", r::META) => ok(&proto::Meta {
                api_version: self.api_version,
                server_version: "0.0.0-fake".into(),
                space_id: "sp-acme".into(),
                space: "acme".into(),
                space_name: "Acme Corp".into(),
                oidc_enabled: false,
                local_login_enabled: true,
            }),
            ("POST", r::LOGIN_START) => {
                assert!(body["client"].is_string() && body["clientVersion"].is_string());
                self.logins_started += 1;
                ok(&proto::LoginStartResponse {
                    poll_token: format!("poll-secret-{}", self.logins_started),
                    verification_url: format!(
                        "http://127.0.0.1:{port}/login?login=l{}",
                        self.logins_started
                    ),
                    user_code: "WDJB-MJHT".into(),
                    expires_in_secs: 600,
                    poll_interval_secs: 1,
                })
            }
            ("POST", r::LOGIN_POLL) => {
                assert_eq!(
                    body["pollToken"],
                    format!("poll-secret-{}", self.logins_started)
                );
                let status = if self.poll.len() > 1 {
                    self.poll.remove(0)
                } else {
                    self.poll[0]
                };
                ok(&proto::LoginPollResponse {
                    status,
                    session: (status == proto::LoginStatus::Approved).then(|| proto::Session {
                        id: format!("sess-{}", self.logins_started),
                        token: self.token.clone(),
                        expires_at: now() + 86_400,
                    }),
                })
            }
            ("POST", r::LOGOUT) => {
                self.logouts += 1;
                self.session_valid = false;
                (200, "{}".into())
            }
            ("GET", r::ME) => ok(&proto::Me {
                member: self.member(),
                session_id: format!("sess-{}", self.logins_started),
                session_expires_at: now() + 86_400,
                personal_servers_allowed: self.personal_servers_allowed,
                device_id: self.bound_device.clone(),
            }),
            ("POST", r::DEVICES) => {
                if self.register_conflicts > 0 {
                    self.register_conflicts -= 1;
                    return api_error(409, "conflict");
                }
                self.registrations += 1;
                let public_key = body["publicKey"].as_str().unwrap().to_owned();
                assert!(public_key.starts_with("ssh-ed25519 "), "{public_key}");
                assert!(
                    !req.body.contains("PRIVATE"),
                    "a private key left the device"
                );
                let device = proto::Device {
                    id: format!("dev-{}", self.registrations),
                    member_id: "m-alice".into(),
                    name: body["name"].as_str().unwrap().to_owned(),
                    platform: body["platform"].as_str().unwrap().to_owned(),
                    public_key,
                    fingerprint: format!("SHA256:fake{}", self.registrations),
                    status: if self.require_approval {
                        proto::DeviceStatus::Pending
                    } else {
                        proto::DeviceStatus::Active
                    },
                    created_at: now(),
                    last_certificate_at: None,
                };
                self.devices.push(device.clone());
                ok(&device)
            }
            ("GET", r::DEVICES) => ok(&self.devices),
            ("POST", r::CERT_NONCE) => {
                let nonce = format!("nonce-{}", self.nonces.len() + 1);
                self.nonces.push(nonce.clone());
                ok(&proto::CertNonce {
                    nonce,
                    expires_in_secs: 60,
                })
            }
            ("POST", r::CERTIFICATES) => {
                let request: proto::CertificateRequest = serde_json::from_value(body).unwrap();
                let Some(device) = self.devices.iter().find(|d| d.id == request.device_id) else {
                    return api_error(404, "not_found");
                };
                match device.status {
                    proto::DeviceStatus::Pending => return api_error(403, "device_pending"),
                    proto::DeviceStatus::Disabled => return api_error(403, "device_disabled"),
                    proto::DeviceStatus::Active => {}
                }
                // Single-use nonce, and the proof must be by the device key
                // over (session, device, nonce).
                let Some(i) = self.nonces.iter().position(|n| n == &request.nonce) else {
                    return api_error(400, "proof_rejected");
                };
                self.nonces.remove(i);
                let key =
                    jafari_team_ca::ssh_key::PublicKey::from_openssh(&device.public_key).unwrap();
                if jafari_team_ca::verify_proof(
                    &key,
                    &format!("sess-{}", self.logins_started),
                    &request.device_id,
                    &request.nonce,
                    &request.proof,
                )
                .is_err()
                {
                    return api_error(400, "proof_rejected");
                }
                let (granted, grant_end) = self.grants();
                let all: Vec<String> = self.principals.iter().cloned().chain(granted).collect();
                if all.is_empty() {
                    return api_error(403, "no_access");
                }
                self.serial += 1;
                let principals: Vec<&str> = all.iter().map(String::as_str).collect();
                let t = now();
                // Clamped to the grant, as the Team Server does.
                let valid_before =
                    grant_end.map_or(t + self.valid_for, |e| e.min(t + self.valid_for));
                ok(&proto::IssuedCertificate {
                    certificate: self.pki.user_certificate_at(
                        &device.public_key,
                        self.serial,
                        &principals,
                        t as u64,
                        3600,
                    ),
                    serial: self.serial,
                    key_id: format!("alice@acme/{}/{}", device.name, self.serial),
                    principals: all.clone(),
                    valid_after: t - 60,
                    valid_before,
                    renew_after: (t + self.renew_in).min(valid_before),
                })
            }
            ("GET", r::SERVERS) => {
                if !self.paged_servers {
                    return ok(&self.servers);
                }
                // One server per page, cursor = index of the next one.
                let at: usize = req
                    .path
                    .split_once("cursor=")
                    .map_or(0, |(_, c)| c.parse().unwrap());
                ok(&proto::Page {
                    items: self.servers.iter().skip(at).take(1).cloned().collect(),
                    next: (at + 1 < self.servers.len()).then(|| (at + 1).to_string()),
                })
            }
            ("GET", r::TRUST) => ok(&proto::Trust {
                host_cas: vec![self.pki.host_ca_line()],
                user_cas: vec![self.pki.user_ca_line()],
                krl_version: 7,
            }),
            ("POST", r::EVENTS) => {
                if self.refuse_events {
                    return api_error(400, "invalid");
                }
                self.events.push(serde_json::from_value(body).unwrap());
                (200, "{}".into())
            }
            ("POST", r::PRESENCE) => {
                self.presence.push(serde_json::from_value(body).unwrap());
                (200, "{}".into())
            }
            _ if self.phase1 => api_error(404, "not_found"),
            ("GET", proto::gateway::routes::GATEWAY_ROUTES) => match &self.routes {
                Some(routes) => ok(routes),
                None => api_error(404, "not_found"),
            },
            ("GET", proto::phase3_client::routes::ACCESS_CAPABILITIES) => match self.approver {
                Some(approver) => ok(&proto::phase3_client::AccessCapabilities { approver }),
                None => api_error(404, "not_found"),
            },
            ("POST", p) if p.starts_with("/api/v1/access/requests/") && p.ends_with("/end") => {
                if self.approver.is_none() {
                    return api_error(404, "not_found");
                }
                let id = p.split('/').nth(5).unwrap().to_owned();
                let c: p2::CommentRequest = serde_json::from_value(body).unwrap();
                let Some(i) = self.granted.iter().position(|r| r.id == id) else {
                    return api_error(404, "not_found");
                };
                let mut r = self.granted.remove(i);
                r.grant_expires_at = Some(now());
                self.ended.push((id, c.comment));
                ok(&r)
            }
            ("GET", p2::routes::ACCESS_REQUESTABLE) => ok(&self.requestable),
            ("GET", p2::routes::ACCESS_REQUESTS) => {
                if req.path.ends_with("scope=approve") {
                    ok(&self.inbox)
                } else if req.path.ends_with("scope=granted") {
                    if self.approver.is_none() {
                        return api_error(400, "invalid");
                    }
                    ok(&self.granted)
                } else {
                    assert!(req.path.ends_with("scope=mine"), "{}", req.path);
                    ok(&self.requests)
                }
            }
            ("POST", p2::routes::ACCESS_REQUESTS) => {
                let input: p2::AccessRequestInput = serde_json::from_value(body).unwrap();
                let t = now();
                let request = p2::AccessRequest {
                    id: format!("req-{}", self.requests.len() + 1),
                    member_id: "m-alice".into(),
                    member_login: "alice".into(),
                    policy_id: "pol-jit".into(),
                    policy_name: "Staging on request".into(),
                    principal: "env-staging".into(),
                    environment: input.environment,
                    group_id: input.group_id,
                    duration_secs: input.duration_secs,
                    reason: input.reason,
                    status: p2::AccessRequestStatus::Pending,
                    created_at: t,
                    expires_at: t + 86_400,
                    decided_by_member_id: None,
                    decided_by_login: None,
                    decided_at: None,
                    comment: String::new(),
                    grant_expires_at: None,
                    group_name: None,
                };
                self.requests.insert(0, request.clone());
                ok(&request)
            }
            ("POST", p) if p.starts_with("/api/v1/access/requests/") && p.ends_with("/cancel") => {
                let id = p.split('/').nth(5).unwrap();
                let Some(r) = self.requests.iter_mut().find(|r| r.id == id) else {
                    return api_error(404, "not_found");
                };
                if r.status != p2::AccessRequestStatus::Pending {
                    return api_error(409, "conflict");
                }
                r.status = p2::AccessRequestStatus::Cancelled;
                ok(&r.clone())
            }
            ("POST", p) if p.starts_with("/api/v1/access/requests/") && p.ends_with("/decide") => {
                let id = p.split('/').nth(5).unwrap().to_owned();
                let decision: p2::AccessDecision = serde_json::from_value(body).unwrap();
                let Some(i) = self.inbox.iter().position(|r| r.id == id) else {
                    return api_error(404, "not_found");
                };
                let mut r = self.inbox.remove(i);
                r.status = if decision.approve {
                    p2::AccessRequestStatus::Approved
                } else {
                    p2::AccessRequestStatus::Denied
                };
                r.comment = decision.comment.clone();
                self.decisions
                    .push((id, decision.approve, decision.comment));
                ok(&r)
            }
            ("POST", proto::gateway::routes::MY_GATEWAY_TICKETS) => match self.gateway_tickets {
                None => api_error(404, "not_found"),
                Some(Err(status)) => api_error(status, "internal"),
                Some(Ok(())) => {
                    let request: proto::gateway::GatewayTicketRequest =
                        serde_json::from_value(body).unwrap();
                    let ticket = format!("jgt_ticket-{}", self.ticket_requests.len() + 1);
                    self.ticket_requests.push((request.clone(), ticket.clone()));
                    ok(&proto::gateway::GatewayTicket {
                        ticket,
                        ticket_id: "t".into(),
                        gateway_id: request.gateway_id.unwrap_or_default(),
                        gateway_name: "gw-1".into(),
                        gateway_address: String::new(),
                        username: format!("{}%{}", request.os_user, request.server_id),
                        expires_at: now() + 60,
                        expires_in_secs: 60,
                    })
                }
            },
            ("POST", proto::handoff::routes::HANDOFF_TICKET) => {
                if self.handoff_disabled {
                    return api_error(403, "handoff_disabled");
                }
                if self.role == proto::Role::Member {
                    return api_error(403, "forbidden");
                }
                self.tickets += 1;
                ok(&proto::handoff::HandoffTicket {
                    url: format!(
                        "http://127.0.0.1:{port}/auth/handoff?ticket=jth_secret{}",
                        self.tickets
                    ),
                    expires_in_secs: 30,
                })
            }
            _ => api_error(404, "not_found"),
        }
    }
}

async fn read_request(socket: &mut tokio::net::TcpStream) -> Option<Request> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.lines();
    let mut first = lines.next()?.split_whitespace();
    let (method, path) = (first.next()?.to_owned(), first.next()?.to_owned());
    let header = |name: &str| {
        head.lines().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_owned())
        })
    };
    let length: usize = header("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < head_end + length {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Some(Request {
        method,
        path,
        authorization: header("authorization"),
        user_agent: header("user-agent"),
        body: String::from_utf8_lossy(&buf[head_end..head_end + length]).into_owned(),
    })
}

impl Fake {
    async fn start() -> Self {
        Self::serve(0, Arc::new(Mutex::new(State::new()))).await
    }

    async fn serve(port: u16, state: Arc<Mutex<State>>) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = state.clone();
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let state = shared.clone();
                tokio::spawn(async move {
                    let Some(req) = read_request(&mut socket).await else {
                        return;
                    };
                    let (status, body) = state.lock().unwrap().handle(port, &req);
                    let answer = format!(
                        "HTTP/1.1 {status} Fake\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(answer.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        Self {
            port,
            state,
            task: Some(task),
        }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn st(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// The Team Server goes away (connections are refused).
    async fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
            let _ = task.await;
        }
    }

    /// …and comes back on the same address with the same state.
    async fn restart(&mut self) {
        let again = Self::serve(self.port, self.state.clone()).await;
        self.task = again.task;
    }

    fn requests(&self) -> usize {
        self.st().log.len()
    }

    fn count(&self, line: &str) -> usize {
        self.st().log.iter().filter(|l| l.as_str() == line).count()
    }

    fn all_events(&self) -> Vec<proto::ClientEvent> {
        self.st()
            .events
            .iter()
            .flat_map(|e| e.events.clone())
            .collect()
    }
}

// ───────────────────────── helpers ─────────────────────────

fn open_core(dir: &std::path::Path) -> Arc<Core> {
    let core = Core::open_with(
        Paths::under(dir),
        CoreOptions {
            use_keychain: false,
            vault_kdf: KdfParams::insecure_fast_for_tests(),
            team_keys_in_memory: true,
            ..Default::default()
        },
    )
    .unwrap();
    core.team().set_request_timeout(Duration::from_secs(3));
    core
}

fn core() -> (tempfile::TempDir, Arc<Core>) {
    let dir = tempfile::tempdir().unwrap();
    let core = open_core(dir.path());
    (dir, core)
}

async fn sign_in(core: &Core, fake: &Fake) -> TeamStatus {
    core.team().login_start(&fake.url()).await.unwrap();
    core.team().login_wait().await.unwrap()
}

fn server(id: &str, name: &str, port: u16, users: &[&str]) -> proto::AccessibleServer {
    proto::AccessibleServer {
        id: id.into(),
        name: name.into(),
        host: "127.0.0.1".into(),
        port,
        environment: proto::Environment::Production,
        group: Some("Billing".into()),
        os_users: users.iter().map(|u| (*u).to_owned()).collect(),
        notes: String::new(),
        access: proto::gateway::ServerAccess::Direct,
        recorded: false,
    }
}

struct Sink(mpsc::UnboundedSender<Vec<u8>>);
impl FrameSink for Sink {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0.send(frame).map_err(|_| "gone".to_owned())
    }
}

fn sink() -> (Box<Sink>, mpsc::UnboundedReceiver<Vec<u8>>) {
    let (tx, rx) = mpsc::unbounded_channel();
    (Box::new(Sink(tx)), rx)
}

/// Waits until session `id` reaches a state matching `pred`.
async fn session_state(
    core: &Core,
    events: &mut broadcast::Receiver<CoreEvent>,
    id: &str,
    pred: impl Fn(&SessionInfo) -> bool,
) -> SessionInfo {
    if let Ok(now) = core.sessions().get(id)
        && pred(&now)
    {
        return now;
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match events.recv().await {
                Ok(CoreEvent::SessionChanged { session }) if session.id == id && pred(&session) => {
                    return *session;
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(e) => panic!("{e}"),
            }
        }
    })
    .await
    .expect("session state")
}

fn code(e: &jafari_core::CoreError) -> &'static str {
    e.code()
}

fn action(at_ms: i64, target: &str, preview: &str) -> AuditEntry {
    AuditEntry {
        at: at_ms,
        target: target.into(),
        environment: "production".into(),
        command: "service.restart".into(),
        preview: preview.into(),
        sudo: true,
        outcome: "ok".into(),
        exit_code: Some(0),
        duration_ms: 12,
    }
}

// ───────────────────────── tests ─────────────────────────

#[tokio::test]
async fn personal_mode_contacts_nobody_and_reports_nothing() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    core.team().start_background();
    let status = core.team().status().await.unwrap();
    assert_eq!(status.mode, TeamMode::Personal);
    assert_eq!(status.state, TeamState::SignedOut);
    assert!(status.space.is_none() && status.member.is_none() && status.device.is_none());
    assert!(status.personal_servers_allowed);
    assert!(status.available, "tests keep team keys in memory");

    core.team().tick().await;
    assert_eq!(
        code(&core.team().servers(false).await.unwrap_err()),
        "team.not_signed_in"
    );
    assert_eq!(
        code(&core.team().refresh().await.unwrap_err()),
        "team.not_signed_in"
    );
    assert_eq!(
        code(&core.team().flush_outbox().await.unwrap_err()),
        "team.not_signed_in"
    );
    assert_eq!(
        code(&core.team().login_wait().await.unwrap_err()),
        "team.login_not_started"
    );
    // An action on a personal server — even one whose profile id looks
    // like a team one — is never queued without a space.
    let p = core
        .create_profile(SshProfileInput::new("Home", "home.example.com", "me"))
        .await
        .unwrap();
    for profile_id in [p.id.as_str(), "team:srv-1:deploy"] {
        core.remote()
            .audit()
            .record(profile_id, action(1, "me@home.example.com:22", "uptime"))
            .await
            .unwrap();
    }
    core.team().tick().await;
    assert_eq!(core.team().status().await.unwrap().pending_events, 0);
    assert_eq!(
        core.audit_recent(10).await.unwrap().len(),
        2,
        "local log works"
    );
    // Signing out of nothing is harmless.
    assert_eq!(core.team_logout().await.unwrap().mode, TeamMode::Personal);
    assert_eq!(
        fake.requests(),
        0,
        "personal mode never calls a Team Server"
    );
}

#[tokio::test]
async fn refuses_bad_addresses_and_other_api_versions() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    for (url, want) in [
        ("http://team.example.com", "team.insecure_url"),
        ("ftp://team.example.com", "team.invalid_url"),
        ("", "team.invalid_url"),
        // Nobody listens there.
        ("http://127.0.0.1:1", "team.unreachable"),
    ] {
        let e = core.team().login_start(url).await.unwrap_err();
        assert_eq!(code(&e), want, "{url}");
    }
    assert_eq!(fake.requests(), 0);
    fake.st().api_version = 2;
    let e = core.team().login_start(&fake.url()).await.unwrap_err();
    assert_eq!(code(&e), "team.api_version");
    assert_eq!(fake.count("POST /api/v1/auth/login/start"), 0);
    assert_eq!(
        core.team().status().await.unwrap().state,
        TeamState::SignedOut
    );
}

#[tokio::test]
async fn sign_in_registers_the_device_and_brings_catalog_trust_and_certificate() {
    let fake = Fake::start().await;
    {
        let mut st = fake.st();
        st.poll = vec![
            proto::LoginStatus::Pending,
            proto::LoginStatus::Pending,
            proto::LoginStatus::Approved,
        ];
        st.servers = vec![
            server("srv-web", "web-01", 22, &["deploy", "root"]),
            server("srv-db", "db-01", 2222, &["postgres"]),
        ];
        st.paged_servers = true;
        st.personal_servers_allowed = false;
    }
    let (_dir, core) = core();
    let mut events = core.events().subscribe();

    let login = core.team().login_start(&fake.url()).await.unwrap();
    assert_eq!(login.user_code, "WDJB-MJHT");
    assert!(login.verification_url.contains("/login?login=l1"));
    assert_eq!(login.space_name, "Acme Corp");
    assert_eq!(login.poll_interval_secs, 1);
    let status = core.team().status().await.unwrap();
    assert_eq!(status.state, TeamState::SigningIn);
    assert_eq!(status.mode, TeamMode::Personal, "not in a space yet");
    assert!(
        !serde_json::to_string(&status)
            .unwrap()
            .contains("poll-secret"),
        "the poll token never reaches the UI"
    );

    let status = core.team().login_wait().await.unwrap();
    assert_eq!(fake.count("POST /api/v1/auth/login/poll"), 3);
    assert_eq!(status.mode, TeamMode::Team);
    assert_eq!(status.state, TeamState::SignedIn);
    assert!(status.login.is_none());
    let space = status.space.clone().unwrap();
    assert_eq!(space.server_url, format!("http://127.0.0.1:{}/", fake.port));
    assert_eq!(
        (space.space.as_str(), space.space_name.as_str()),
        ("acme", "Acme Corp")
    );
    let member = status.member.clone().unwrap();
    assert_eq!(
        (member.login.as_str(), member.role),
        ("alice", proto::Role::Admin)
    );
    let device = status.device.clone().unwrap();
    assert_eq!(
        (device.id.as_str(), device.status),
        ("dev-1", proto::DeviceStatus::Active)
    );
    let cert = status.certificate.clone().unwrap();
    assert_eq!(cert.serial, 1001);
    assert_eq!(cert.principals, ["env-prod"]);
    assert_eq!(cert.state, TeamCertificateState::Valid);
    assert!(!status.personal_servers_allowed);
    assert_eq!(status.online, Some(true));
    assert!(status.last_sync_at.is_some() && status.last_error.is_none());
    let json = serde_json::to_string(&status).unwrap();
    assert!(!json.contains("tok-secret") && !json.contains("PRIVATE"));

    // The catalog came page by page and is served from the cache.
    let before = fake.requests();
    let catalog = core.team().servers(false).await.unwrap();
    assert_eq!(fake.requests(), before, "cached: no request");
    let names: Vec<_> = catalog.servers.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["web-01", "db-01"]);
    assert_eq!(catalog.servers[1].os_users, ["postgres"]);
    assert_eq!(catalog.synced_at, status.last_sync_at);

    // The UI was told.
    let mut saw_status = false;
    let mut saw_catalog = false;
    while let Ok(ev) = events.try_recv() {
        match ev {
            CoreEvent::TeamStatusChanged { status } => {
                saw_status |= status.state == TeamState::SigningIn;
            }
            CoreEvent::TeamCatalogChanged => saw_catalog = true,
            _ => {}
        }
    }
    assert!(saw_status && saw_catalog);

    // How the client behaved on the wire.
    let st = fake.st();
    assert!(st.unauthenticated.is_empty(), "{:?}", st.unauthenticated);
    assert!(
        st.user_agents
            .iter()
            .all(|ua| ua == &format!("JafariTerminal/{}", env!("CARGO_PKG_VERSION"))),
        "a neutral User-Agent on every request: {:?}",
        st.user_agents
    );
    assert_eq!(st.registrations, 1);
    assert!(st.nonces.is_empty(), "the nonce was used once");
    drop(st);

    // Nothing secret is in the database file.
    let db = std::fs::read(core.paths().database()).unwrap();
    let db = String::from_utf8_lossy(&db);
    assert!(!db.contains("tok-secret-1"), "session token in SQLite");
    assert!(!db.contains("OPENSSH PRIVATE KEY"), "device key in SQLite");
    assert!(
        !db.contains("ssh-ed25519-cert-v01"),
        "certificate in SQLite"
    );
}

#[tokio::test]
async fn login_can_be_denied_expire_or_be_cancelled() {
    let fake = Fake::start().await;
    let (_dir, core) = core();

    fake.st().poll = vec![proto::LoginStatus::Pending, proto::LoginStatus::Denied];
    core.team().login_start(&fake.url()).await.unwrap();
    let e = core.team().login_wait().await.unwrap_err();
    assert_eq!(code(&e), "team.login_denied");

    fake.st().poll = vec![proto::LoginStatus::Expired];
    core.team().login_start(&fake.url()).await.unwrap();
    let e = core.team().login_wait().await.unwrap_err();
    assert_eq!(code(&e), "team.login_expired");

    fake.st().poll = vec![proto::LoginStatus::Pending];
    core.team().login_start(&fake.url()).await.unwrap();
    let waiter = {
        let core = core.clone();
        tokio::spawn(async move { core.team().login_wait().await })
    };
    tokio::time::sleep(Duration::from_millis(150)).await;
    // A second waiter for the same login is refused.
    assert_eq!(
        code(&core.team().login_wait().await.unwrap_err()),
        "conflict"
    );
    let started = std::time::Instant::now();
    core.team().login_cancel().await;
    let e = waiter.await.unwrap().unwrap_err();
    assert_eq!(code(&e), "team.login_cancelled");
    assert!(
        started.elapsed() < Duration::from_millis(800),
        "cancel does not wait for the poll interval"
    );

    let status = core.team().status().await.unwrap();
    assert_eq!(status.state, TeamState::SignedOut);
    assert_eq!(status.mode, TeamMode::Personal);
    assert!(status.login.is_none());
    assert_eq!(fake.st().registrations, 0, "no device without a session");
    assert_eq!(
        code(&core.team().login_wait().await.unwrap_err()),
        "team.login_not_started"
    );
}

#[tokio::test]
async fn a_device_waits_for_approval_and_can_be_disabled() {
    let fake = Fake::start().await;
    {
        let mut st = fake.st();
        st.require_approval = true;
        st.register_conflicts = 1;
        st.servers = vec![server("srv-web", "web-01", 22, &["deploy"])];
    }
    let (_dir, core) = core();
    // Signed in, but nothing can be opened yet.
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.state, TeamState::SignedIn);
    let device = status.device.unwrap();
    assert_eq!(device.status, proto::DeviceStatus::Pending);
    assert!(status.certificate.is_none());
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert_eq!(
        fake.count("POST /api/v1/devices"),
        2,
        "name conflict retried"
    );
    assert_eq!(fake.count("POST /api/v1/certificates"), 0);
    assert_eq!(core.team().servers(false).await.unwrap().servers.len(), 1);

    let (s, _rx) = sink();
    let mut events = core.events().subscribe();
    let info = core
        .team_connect("srv-web".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let failed = session_state(&core, &mut events, &info.id, |s| {
        s.state == SessionState::Error
    })
    .await;
    assert_eq!(failed.error.unwrap().code, "team.device_pending");
    core.sessions().close(&info.id).await.unwrap();

    // The administrator approves: the next sync brings a certificate.
    fake.st().devices[0].status = proto::DeviceStatus::Active;
    let status = core.team().refresh().await.unwrap();
    assert_eq!(status.device.unwrap().status, proto::DeviceStatus::Active);
    assert_eq!(status.certificate.unwrap().serial, 1001);
    assert_eq!(fake.st().registrations, 1, "the same device, not a new one");

    // The administrator disables the device: no new certificate.
    fake.st().devices[0].status = proto::DeviceStatus::Disabled;
    let e = core.team().renew_certificate().await.unwrap_err();
    assert_eq!(code(&e), "team.device_disabled");
    let status = core.team().status().await.unwrap();
    assert_eq!(status.device.unwrap().status, proto::DeviceStatus::Disabled);
    assert_eq!(status.state, TeamState::SignedIn);

    // No policy grants this member anything.
    fake.st().devices[0].status = proto::DeviceStatus::Active;
    fake.st().principals.clear();
    let e = core.team().renew_certificate().await.unwrap_err();
    assert_eq!(code(&e), "team.no_access");
    // …and the certificate in hand is not offered any more.
    let status = core.team().status().await.unwrap();
    assert!(status.certificate.is_none());
}

#[tokio::test]
async fn certificates_are_cached_renewed_and_work_offline_until_they_expire() {
    let mut fake = Fake::start().await;
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.certificate.unwrap().serial, 1001);

    // Fresh: a round of background work asks for nothing new.
    core.team().tick().await;
    assert_eq!(fake.count("POST /api/v1/certificates"), 1);

    // On demand.
    let status = core.team().renew_certificate().await.unwrap();
    assert_eq!(status.certificate.unwrap().serial, 1002);

    // `renewAfter` passed: the background renews ahead of expiry.
    {
        let mut st = fake.st();
        st.renew_in = -1;
        // Long enough for the offline steps below: on Windows a refused
        // connection to a stopped local port takes about 2 s (SYN retries),
        // and a 3 s certificate expired before it was even checked.
        st.valid_for = 10;
    }
    let status = core.team().renew_certificate().await.unwrap();
    let due = status.certificate.unwrap();
    assert_eq!(due.serial, 1003);
    assert!(due.renew_after <= now());
    core.team().tick().await;
    let status = core.team().status().await.unwrap();
    assert_eq!(status.certificate.clone().unwrap().serial, 1004);
    assert_eq!(status.online, Some(true));

    // The Team Server goes away. The certificate in hand keeps working…
    fake.stop().await;
    let offline = core.team().renew_certificate().await.unwrap();
    let cert = offline.certificate.unwrap();
    let valid_before = cert.valid_before;
    assert_eq!(cert.serial, 1004, "the cached certificate stays");
    assert_eq!(cert.state, TeamCertificateState::Valid);
    assert_eq!(offline.online, Some(false));
    assert_eq!(
        offline.state,
        TeamState::SignedIn,
        "an outage is not a sign-out"
    );
    let e = core.team().refresh().await.unwrap_err();
    assert_eq!(code(&e), "team.unreachable");
    let status = core.team().status().await.unwrap();
    assert_eq!(status.last_error.unwrap().code, "team.unreachable");
    assert_eq!(
        core.team().servers(false).await.unwrap().synced_at,
        status.last_sync_at,
        "the cached catalog is still served"
    );

    // …until it expires: then the error says exactly that. Wait for its own
    // end (whole seconds) rather than a fixed time.
    let left = (valid_before - now()).max(0) as u64;
    tokio::time::sleep(Duration::from_millis(left * 1000 + 1200)).await;
    let e = core.team().renew_certificate().await.unwrap_err();
    assert_eq!(code(&e), "team.certificate_expired");
    assert!(e.to_string().contains("expired"), "{e}");
    let status = core.team().status().await.unwrap();
    assert_eq!(
        status.certificate.unwrap().state,
        TeamCertificateState::Expired
    );
    assert_eq!(status.state, TeamState::SignedIn);

    // The server is back: one sync and everything is fine again.
    fake.st().valid_for = 3600;
    fake.st().renew_in = 1800;
    fake.restart().await;
    let status = core.team().refresh().await.unwrap();
    let cert = status.certificate.unwrap();
    assert_eq!(cert.serial, 1005);
    assert_eq!(cert.state, TeamCertificateState::Valid);
    assert_eq!(status.online, Some(true));
    assert!(status.last_error.is_none());
}

/// D-46: the user CA was rotated and the old one retired at once (its key
/// leaked). The certificate in hand is still young, but servers refuse it:
/// the next sync sees the new trust list and asks for a new certificate
/// instead of offering the old one.
#[tokio::test]
async fn a_certificate_of_a_retired_authority_is_replaced_at_the_next_sync() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.certificate.unwrap().serial, 1001);

    // Same authority: a sync keeps the young certificate.
    core.team().refresh().await.unwrap();
    assert_eq!(fake.count("POST /api/v1/certificates"), 1);

    // The space now trusts (and signs with) only a new user CA.
    fake.st().pki.user_ca = jafari_team_ca::FileSigner::generate("new user CA").unwrap();
    let status = core.team().refresh().await.unwrap();
    let cert = status.certificate.unwrap();
    assert_eq!(cert.serial, 1002, "a new certificate, not an error");
    assert_eq!(cert.state, TeamCertificateState::Valid);
    assert!(status.last_error.is_none());
    assert_eq!(fake.count("POST /api/v1/certificates"), 2);

    // The new one is trusted: nothing more is asked for.
    core.team().refresh().await.unwrap();
    assert_eq!(fake.count("POST /api/v1/certificates"), 2);
}

#[tokio::test]
async fn a_rejected_session_means_sign_in_again_and_keeps_personal_data() {
    let fake = Fake::start().await;
    fake.st().servers = vec![server("srv-web", "web-01", 22, &["deploy"])];
    let (dir, core) = core();
    let personal = core
        .create_profile(SshProfileInput::new("Home", "home.example.com", "me"))
        .await
        .unwrap();
    sign_in(&core, &fake).await;
    let mut events = core.events().subscribe();

    // The administrator ended the session (or it expired).
    fake.st().session_valid = false;
    let e = core.team().refresh().await.unwrap_err();
    assert_eq!(code(&e), "team.signed_out");
    let status = core.team().status().await.unwrap();
    assert_eq!(
        status.mode,
        TeamMode::Team,
        "still this space's installation"
    );
    assert_eq!(status.state, TeamState::NeedsSignIn);
    assert!(
        status.certificate.is_none(),
        "no certificate without a session"
    );
    assert!(status.session_expires_at.is_none());
    assert_eq!(status.last_error.unwrap().code, "team.signed_out");
    assert!(status.space.is_some());
    let mut told = false;
    while let Ok(ev) = events.try_recv() {
        if let CoreEvent::TeamStatusChanged { status } = ev {
            told |= status.state == TeamState::NeedsSignIn;
        }
    }
    assert!(told, "the UI hears about it");

    // Team servers are closed for use; nothing is asked of the server.
    let before = fake.requests();
    for e in [
        core.team().servers(false).await.unwrap_err(),
        core.team().renew_certificate().await.unwrap_err(),
        core.team_connect("srv-web".into(), "deploy".into(), 80, 24, sink().0)
            .await
            .unwrap_err(),
    ] {
        assert_eq!(code(&e), "team.signed_out");
    }
    core.team().tick().await;
    assert_eq!(fake.requests(), before);
    // Personal data is untouched.
    assert_eq!(core.list_profiles().await.unwrap(), vec![personal.clone()]);

    // Another space cannot be joined on top of this one…
    let other = Fake::start().await;
    let e = core.team().login_start(&other.url()).await.unwrap_err();
    assert_eq!(code(&e), "team.already_signed_in");
    assert_eq!(other.requests(), 0);

    // …but the same member signs in again and keeps the device.
    fake.st().session_valid = true;
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.state, TeamState::SignedIn);
    assert_eq!(status.device.unwrap().id, "dev-1");
    assert_eq!(fake.st().registrations, 1, "no second device");
    assert_eq!(status.certificate.unwrap().serial, 1002);
    assert!(status.last_error.is_none());
    let e = core.team().login_start(&fake.url()).await.unwrap_err();
    assert_eq!(code(&e), "team.already_signed_in");

    // The state survives a restart of the application (same data folder);
    // keys held in memory by the test do not, which reads as "sign in again".
    drop(core);
    let again = open_core(dir.path());
    let status = again.team().status().await.unwrap();
    assert_eq!(status.mode, TeamMode::Team);
    assert_eq!(status.space.unwrap().space, "acme");
    assert_eq!(again.list_profiles().await.unwrap(), vec![personal]);
}

#[tokio::test]
async fn sign_out_wipes_the_team_and_only_the_team() {
    let fake = Fake::start().await;
    fake.st().servers = vec![server("srv-web", "web-01", 22, &["deploy"])];
    let (dir, core) = core();
    let personal = core
        .create_profile(SshProfileInput::new("Home", "home.example.com", "me"))
        .await
        .unwrap();
    sign_in(&core, &fake).await;
    // Something still waiting in the outbox goes out before the goodbye.
    core.remote()
        .audit()
        .record("team:srv-web:deploy", action(5000, "deploy@web-01:22", "x"))
        .await
        .unwrap();
    assert_eq!(core.team().status().await.unwrap().pending_events, 1);

    let mut events = core.events().subscribe();
    let status = core.team_logout().await.unwrap();
    assert_eq!(status.mode, TeamMode::Personal);
    assert_eq!(status.state, TeamState::SignedOut);
    assert!(status.space.is_none() && status.member.is_none() && status.device.is_none());
    assert!(status.certificate.is_none() && status.last_sync_at.is_none());
    assert_eq!(status.pending_events, 0);
    assert_eq!(status.online, None);
    {
        let st = fake.st();
        assert_eq!(st.logouts, 1, "the server was told");
        assert_eq!(st.events.len(), 1, "queued events were delivered first");
        assert!(st.unauthenticated.is_empty());
    }
    let mut told = (false, false);
    while let Ok(ev) = events.try_recv() {
        match ev {
            CoreEvent::TeamStatusChanged { status } => {
                told.0 |= status.mode == TeamMode::Personal;
            }
            CoreEvent::TeamCatalogChanged => told.1 = true,
            _ => {}
        }
    }
    assert_eq!(told, (true, true));

    // Nothing of the team is left: not in the API, not in the file.
    assert_eq!(
        code(&core.team().servers(false).await.unwrap_err()),
        "team.not_signed_in"
    );
    let before = fake.requests();
    core.team().tick().await;
    assert_eq!(fake.requests(), before, "personal again: no requests");
    drop(core);
    let again = open_core(dir.path());
    assert_eq!(
        again.team().status().await.unwrap().mode,
        TeamMode::Personal
    );
    assert_eq!(again.list_profiles().await.unwrap(), vec![personal]);
    let raw = std::fs::read(again.paths().database()).unwrap();
    let wal =
        std::fs::read(again.paths().database().with_extension("sqlite-wal")).unwrap_or_default();
    for file in [raw, wal] {
        let text = String::from_utf8_lossy(&file);
        assert!(!text.contains("tok-secret-1"));
        assert!(!text.contains("OPENSSH PRIVATE KEY"));
    }

    // Sign-out works even when the Team Server is gone.
    let mut fake = fake;
    fake.st().session_valid = true;
    sign_in(&again, &fake).await;
    fake.stop().await;
    let status = again.team_logout().await.unwrap();
    assert_eq!(status.mode, TeamMode::Personal);
}

/// The whole path: catalog entry → certificate → SSH server that trusts
/// the team's CAs → events and presence in the space's log. And next to it
/// a personal server, about which the space hears nothing.
#[tokio::test]
async fn connecting_to_a_team_server_and_reporting_only_team_activity() {
    let fake = Fake::start().await;
    let (host_cert, user_ca) = {
        let st = fake.st();
        (
            st.pki.host_certificate(HOST_KEY_1, &["127.0.0.1"]),
            st.pki.user_ca_line(),
        )
    };
    let team_server = TestServer::start_team(
        HOST_KEY_1,
        "unused",
        TeamSetup {
            host_certificate: Some(host_cert),
            user_ca: Some(user_ca.clone()),
            principals: vec![("deploy".into(), vec!["env-prod".into()])],
            ..TeamSetup::default()
        },
    )
    .await;
    // A server that claims to be of the team but shows a bare host key.
    let impostor = TestServer::start_team(
        HOST_KEY_2,
        "unused",
        TeamSetup {
            host_certificate: None,
            user_ca: Some(user_ca),
            principals: vec![("deploy".into(), vec!["env-prod".into()])],
            ..TeamSetup::default()
        },
    )
    .await;
    let personal_server = TestServer::start(HOST_KEY_2, "pw").await;
    fake.st().servers = vec![
        server("srv-web", "web-01", team_server.port(), &["deploy"]),
        server("srv-bad", "impostor", impostor.port(), &["deploy"]),
    ];

    let (_dir, core) = core();
    sign_in(&core, &fake).await;
    let mut events = core.events().subscribe();

    // What the catalog does not allow fails before any connection.
    for (server_id, user, want) in [
        ("srv-web", "root", "team.os_user_not_allowed"),
        ("srv-nope", "deploy", "team.server_not_found"),
    ] {
        let e = core
            .team_connect(server_id.into(), user.into(), 80, 24, sink().0)
            .await
            .unwrap_err();
        assert_eq!(code(&e), want);
    }

    // Connect: certificate login, host trusted by certificate, no prompt.
    let (s, mut rx) = sink();
    let info = core
        .team_connect("srv-web".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let SessionKind::Ssh {
        profile_id,
        profile_name,
        team_server_id,
        username,
        ..
    } = &info.kind
    else {
        panic!("not an SSH session");
    };
    assert_eq!(profile_id, "team:srv-web:deploy");
    assert_eq!(profile_name, "web-01");
    assert_eq!(team_server_id.as_deref(), Some("srv-web"));
    assert_eq!(username, "deploy");
    let connected = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(
        connected.state,
        SessionState::Connected,
        "{:?}",
        connected.error
    );
    assert_eq!(team_server.certificate_logins().len(), 1);
    assert!(team_server.certificate_logins()[0].starts_with("alice@acme/"));
    // The terminal works like any other.
    core.sessions()
        .write(&info.id, b"hello\r".to_vec())
        .await
        .unwrap();
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !text.contains("OUT:hello") {
            let frame = rx.recv().await.expect("output");
            core.ack(&info.id, frame.len() as u64);
            text.push_str(&String::from_utf8_lossy(&frame));
        }
    })
    .await
    .unwrap();
    // The server tools see the catalog's environment (production asks to confirm).
    let target = core
        .remote()
        .target(core.sessions(), &info.id)
        .await
        .unwrap();
    assert_eq!(
        target.environment,
        jafari_core::storage::Environment::Production
    );
    // No personal traces: no known host, no history row, no profile.
    assert!(core.list_known_hosts().await.unwrap().is_empty());
    assert!(core.list_history(10).await.unwrap().is_empty());
    assert!(core.list_profiles().await.unwrap().is_empty());

    // An impostor with a plain host key: refused, and not offered for trust.
    let (s, _rx2) = sink();
    let bad = core
        .team_connect("srv-bad".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let failed = session_state(&core, &mut events, &bad.id, |s| {
        s.state == SessionState::Error
    })
    .await;
    let error = failed.error.unwrap();
    assert_eq!(error.code, "ssh.team_host_untrusted");
    let details = error.details.unwrap();
    assert_eq!(details["reason"], "noCertificate");
    assert!(details.get("token").is_none(), "nothing to trust by hand");
    assert!(impostor.certificate_logins().is_empty());
    core.sessions().close(&bad.id).await.unwrap();
    assert!(core.list_known_hosts().await.unwrap().is_empty());

    // A personal server in the same application: password, trust on first
    // use, local history — as always.
    let mut input = SshProfileInput::new("Home", "127.0.0.1", "me");
    input.port = personal_server.port();
    let home = core.create_profile(input).await.unwrap();
    let personal_session = async |core: &Core, events: &mut broadcast::Receiver<CoreEvent>| {
        let (s, rx) = sink();
        let info = core
            .sessions()
            .open_ssh(
                SshSpawn {
                    profile_id: home.id.clone(),
                    cols: 80,
                    rows: 24,
                    creds: SshCredentials {
                        password: Some(jafari_core::security::SecretString::new("pw")),
                        ..Default::default()
                    },
                },
                s,
            )
            .await
            .unwrap();
        let state = session_state(core, events, &info.id, |s| {
            matches!(s.state, SessionState::Connected | SessionState::Error)
        })
        .await;
        (state, rx)
    };
    let (first, _rx3) = personal_session(&core, &mut events).await;
    let error = first.error.unwrap();
    assert_eq!(error.code, "ssh.hostkey_unknown", "the usual question");
    core.trust_host_key(error.details.unwrap()["token"].as_str().unwrap())
        .await
        .unwrap();
    core.sessions().close(&first.id).await.unwrap();
    let (second, _rx4) = personal_session(&core, &mut events).await;
    assert_eq!(second.state, SessionState::Connected, "{:?}", second.error);
    assert!(matches!(
        &second.kind,
        SessionKind::Ssh {
            team_server_id: None,
            ..
        }
    ));

    // Actions: one on each server, with a secret in the preview.
    let secret = "mysql --password=hunter2";
    core.remote()
        .audit()
        .record(
            profile_id,
            action(now() * 1000, "deploy@127.0.0.1:22", secret),
        )
        .await
        .unwrap();
    core.remote()
        .audit()
        .record(
            &home.id,
            action(now() * 1000, "me@127.0.0.1:22", "personal-thing"),
        )
        .await
        .unwrap();
    assert_eq!(
        core.audit_recent(10).await.unwrap().len(),
        2,
        "both are in the local log"
    );

    // Deliver: the space hears about the team server only.
    assert_eq!(core.team().flush_outbox().await.unwrap(), 2);
    core.team().send_presence().await.unwrap();
    {
        let st = fake.st();
        assert!(st.events.iter().all(|e| e.device_id == "dev-1"));
        let presence = st.presence.last().unwrap();
        assert_eq!(presence.device_id, "dev-1");
        assert_eq!(
            presence.sessions.len(),
            1,
            "the personal session is not present"
        );
        assert_eq!(
            (
                presence.sessions[0].server_id.as_str(),
                presence.sessions[0].os_user.as_str()
            ),
            ("srv-web", "deploy")
        );
    }
    let sent = fake.all_events();
    let kinds: Vec<_> = sent.iter().map(|e| e.kind.as_str()).collect();
    assert_eq!(kinds, ["session.open", "action"]);
    assert!(
        sent.iter()
            .all(|e| e.server_id == "srv-web" && e.os_user == "deploy")
    );
    let reported = &sent[1];
    assert_eq!(reported.command, "service.restart");
    assert_eq!(
        (reported.sudo, reported.outcome.as_str(), reported.exit_code),
        (true, "ok", Some(0))
    );
    assert!((reported.at - now()).abs() < 5, "seconds, not milliseconds");
    let wire = serde_json::to_string(&fake.st().events).unwrap();
    assert!(!wire.contains("hunter2"), "the preview is scrubbed: {wire}");
    assert!(!wire.contains("personal-thing") && !wire.contains(&home.id));
    assert_eq!(core.team().status().await.unwrap().pending_events, 0);
    assert_eq!(core.team().status().await.unwrap().open_sessions, 1);

    // A refused batch does not block the queue forever.
    fake.st().refuse_events = true;
    core.remote()
        .audit()
        .record(
            profile_id,
            action(now() * 1000, "deploy@127.0.0.1:22", "bad"),
        )
        .await
        .unwrap();
    for _ in 0..5 {
        assert_eq!(
            code(&core.team().flush_outbox().await.unwrap_err()),
            "team.invalid"
        );
    }
    assert_eq!(core.team().status().await.unwrap().pending_events, 0);
    fake.st().refuse_events = false;

    // Sign-out closes the team session (its end is reported) and leaves the
    // personal one running.
    core.team_logout().await.unwrap();
    assert!(
        core.sessions().get(&info.id).is_err(),
        "the team session is closed"
    );
    assert_eq!(
        core.sessions().get(&second.id).unwrap().state,
        SessionState::Connected
    );
    let sent = fake.all_events();
    let last = sent.last().unwrap();
    assert_eq!(
        (last.kind.as_str(), last.server_id.as_str()),
        ("session.close", "srv-web")
    );
    assert!(fake.st().presence.last().unwrap().sessions.is_empty());
    assert_eq!(fake.st().logouts, 1);
    assert_eq!(
        core.list_history(10).await.unwrap().len(),
        1,
        "only the personal connection"
    );
    core.sessions().close(&second.id).await.unwrap();
}

// ───────────────────────── phase 2 ─────────────────────────

/// Drains the events seen so far: (access changed, catalog changed).
fn heard(events: &mut broadcast::Receiver<CoreEvent>) -> (bool, bool) {
    let mut told = (false, false);
    while let Ok(ev) = events.try_recv() {
        match ev {
            CoreEvent::TeamAccessChanged => told.0 = true,
            CoreEvent::TeamCatalogChanged => told.1 = true,
            _ => {}
        }
    }
    told
}

fn staging_input(reason: &str) -> p2::AccessRequestInput {
    p2::AccessRequestInput {
        environment: Some(proto::Environment::Staging),
        group_id: None,
        duration_secs: 3600,
        reason: reason.into(),
    }
}

#[tokio::test]
async fn an_approved_request_is_followed_without_a_manual_step() {
    let fake = Fake::start().await;
    {
        let mut st = fake.st();
        st.role = proto::Role::Member;
        st.servers = vec![server("srv-web", "web-01", 22, &["deploy"])];
        st.requestable = vec![p2::RequestableAccess {
            policy_id: "pol-jit".into(),
            policy_name: "Staging on request".into(),
            environments: vec![proto::Environment::Staging],
            groups: vec![],
            max_duration_secs: 4 * 3600,
        }];
    }
    let (_dir, core) = core();
    core.team()
        .set_access_poll_interval(Duration::from_millis(100));
    let status = sign_in(&core, &fake).await;
    assert!(status.capabilities.request_access);
    assert!(!status.capabilities.open_admin && !status.capabilities.approve_access);
    assert!(
        status.access.checked_at.is_some(),
        "looked at during sign-in"
    );
    assert_eq!(status.access.pending_mine, 0);
    assert_eq!(fake.count("GET /api/v1/access/requests?scope=approve"), 1);

    let offer = core.team().access_requestable().await.unwrap();
    assert_eq!(offer[0].environments, vec![proto::Environment::Staging]);

    // Checked here before anything is sent.
    let before = fake.requests();
    for bad in [
        p2::AccessRequestInput {
            group_id: Some("grp-1".into()),
            ..staging_input("both")
        },
        p2::AccessRequestInput {
            environment: None,
            ..staging_input("neither")
        },
        staging_input("   "),
        staging_input(&"x".repeat(501)),
    ] {
        let e = core.team().access_request(bad).await.unwrap_err();
        assert_eq!(code(&e), "validation.invalid");
    }
    assert_eq!(fake.requests(), before);

    let mut events = core.events().subscribe();
    let asked = core
        .team()
        .access_request(staging_input("  INC-42: deploy fix  "))
        .await
        .unwrap();
    assert_eq!(asked.status, p2::AccessRequestStatus::Pending);
    assert_eq!(fake.st().requests[0].reason, "INC-42: deploy fix");
    assert!(heard(&mut events).0);
    assert_eq!(core.team().status().await.unwrap().access.pending_mine, 1);

    // Nothing changes on the server: the background asks, hears nothing new.
    tokio::time::sleep(Duration::from_millis(150)).await;
    core.team().tick().await;
    assert_eq!(fake.count("GET /api/v1/access/requests?scope=mine"), 2);
    assert_eq!(heard(&mut events), (false, false));
    let serial = core
        .team()
        .status()
        .await
        .unwrap()
        .certificate
        .unwrap()
        .serial;

    // An approver says yes. The next round of background work brings the
    // new server and a certificate with the granted label — no refresh.
    let grant_end = now() + 3600;
    {
        let mut st = fake.st();
        let r = &mut st.requests[0];
        r.status = p2::AccessRequestStatus::Approved;
        r.decided_at = Some(now());
        r.grant_expires_at = Some(grant_end);
        let mut staging = server("srv-stg", "stg-01", 22, &["deploy"]);
        staging.environment = proto::Environment::Staging;
        st.servers.push(staging);
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    core.team().tick().await;
    let status = core.team().status().await.unwrap();
    let cert = status.certificate.unwrap();
    assert!(cert.serial > serial, "a new certificate");
    assert!(cert.principals.contains(&"env-staging".to_owned()));
    assert!(cert.valid_before <= grant_end, "not beyond the grant");
    assert_eq!(status.access.active_grants, 1);
    assert_eq!(status.access.pending_mine, 0);
    assert_eq!(status.access.next_grant_end, Some(grant_end));
    assert_eq!(core.team().servers(false).await.unwrap().servers.len(), 2);
    assert_eq!(heard(&mut events), (true, true));

    // While the grant runs the requests keep being looked at; when it ends
    // (here: revoked early) the label and the server go again.
    {
        let mut st = fake.st();
        st.requests[0].status = p2::AccessRequestStatus::Revoked;
        st.servers.pop();
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    core.team().tick().await;
    let status = core.team().status().await.unwrap();
    assert!(
        !status
            .certificate
            .unwrap()
            .principals
            .contains(&"env-staging".to_owned())
    );
    assert_eq!(status.access.active_grants, 0);
    assert_eq!(core.team().servers(false).await.unwrap().servers.len(), 1);
    assert_eq!(heard(&mut events), (true, true));

    // Nothing pending, nothing granted: the background stops asking.
    let asked_before = fake.count("GET /api/v1/access/requests?scope=mine");
    tokio::time::sleep(Duration::from_millis(150)).await;
    core.team().tick().await;
    assert_eq!(
        fake.count("GET /api/v1/access/requests?scope=mine"),
        asked_before
    );

    // A pending request can be withdrawn.
    let second = core
        .team()
        .access_request(staging_input("again"))
        .await
        .unwrap();
    let cancelled = core.team().access_cancel(&second.id).await.unwrap();
    assert_eq!(cancelled.status, p2::AccessRequestStatus::Cancelled);
    assert_eq!(core.team().status().await.unwrap().access.pending_mine, 0);
    let mine = core.team().access_requests().await.unwrap();
    assert_eq!(mine.len(), 2);
    assert_eq!(
        code(&core.team().access_cancel("../admin").await.unwrap_err()),
        "team.invalid"
    );
}

#[tokio::test]
async fn a_grant_that_runs_out_is_noticed_without_the_server() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    core.team()
        .set_access_poll_interval(Duration::from_secs(3600));
    {
        let mut st = fake.st();
        st.requests = vec![p2::AccessRequest {
            id: "req-1".into(),
            member_id: "m-alice".into(),
            member_login: "alice".into(),
            policy_id: "pol-jit".into(),
            policy_name: "Staging on request".into(),
            environment: Some(proto::Environment::Staging),
            group_id: None,
            principal: "env-staging".into(),
            duration_secs: 3,
            reason: "short".into(),
            status: p2::AccessRequestStatus::Approved,
            created_at: now(),
            expires_at: now() + 600,
            decided_by_member_id: Some("m-bob".into()),
            decided_by_login: Some("bob".into()),
            decided_at: Some(now()),
            comment: String::new(),
            grant_expires_at: Some(now() + 2),
            group_name: None,
        }];
    }
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.access.active_grants, 1);
    let cert = status.certificate.unwrap();
    assert!(cert.principals.contains(&"env-staging".to_owned()));
    assert!(cert.valid_before <= now() + 2);

    // The grant's end is due even though the next look is an hour away.
    tokio::time::sleep(Duration::from_millis(2300)).await;
    core.team().tick().await;
    let status = core.team().status().await.unwrap();
    assert_eq!(status.access.active_grants, 0);
    let cert = status.certificate.unwrap();
    assert!(!cert.principals.contains(&"env-staging".to_owned()));
    assert_eq!(cert.state, TeamCertificateState::Valid);
}

#[tokio::test]
async fn a_grant_revoked_early_takes_the_certificate_with_it() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    core.team()
        .set_access_poll_interval(Duration::from_millis(100));
    {
        let mut st = fake.st();
        // Nothing but the grant gives this member access.
        st.principals.clear();
        st.requests = vec![p2::AccessRequest {
            id: "req-1".into(),
            member_id: "m-alice".into(),
            member_login: "alice".into(),
            policy_id: "pol-jit".into(),
            policy_name: "Staging on request".into(),
            environment: Some(proto::Environment::Staging),
            group_id: None,
            principal: "env-staging".into(),
            duration_secs: 3600,
            reason: "incident".into(),
            status: p2::AccessRequestStatus::Approved,
            created_at: now(),
            expires_at: now() + 600,
            decided_by_member_id: Some("m-bob".into()),
            decided_by_login: Some("bob".into()),
            decided_at: Some(now()),
            comment: String::new(),
            grant_expires_at: Some(now() + 3600),
            group_name: None,
        }];
    }
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.access.active_grants, 1);
    assert_eq!(status.certificate.unwrap().principals, ["env-staging"]);

    // An administrator ends the grant early: the next look at the requests
    // notices, the renewal is refused, and the certificate is gone.
    fake.st().requests[0].status = p2::AccessRequestStatus::Revoked;
    tokio::time::sleep(Duration::from_millis(150)).await;
    core.team().tick().await;
    let status = core.team().status().await.unwrap();
    assert_eq!(status.access.active_grants, 0);
    assert!(status.certificate.is_none(), "{:?}", status.certificate);
    assert_eq!(status.last_error.unwrap().code, "team.no_access");
}

#[tokio::test]
async fn an_approver_sees_and_decides_requests() {
    let fake = Fake::start().await;
    let pending = p2::AccessRequest {
        id: "req-bob".into(),
        member_id: "m-bob".into(),
        member_login: "bob".into(),
        policy_id: "pol-jit".into(),
        policy_name: "Prod on request".into(),
        environment: Some(proto::Environment::Production),
        group_id: None,
        principal: "env-prod".into(),
        duration_secs: 1800,
        reason: "INC-7".into(),
        status: p2::AccessRequestStatus::Pending,
        created_at: now(),
        expires_at: now() + 86_400,
        decided_by_member_id: None,
        decided_by_login: None,
        decided_at: None,
        comment: String::new(),
        grant_expires_at: None,
        group_name: None,
    };
    fake.st().inbox = vec![pending];
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert!(status.capabilities.approve_access && status.capabilities.open_admin);
    assert_eq!(status.access.awaiting_my_decision, 1);

    let inbox = core.team().access_inbox().await.unwrap();
    assert_eq!(inbox[0].member_login, "bob");
    assert_eq!(
        code(
            &core
                .team()
                .access_decide("req-bob", true, "x".repeat(501))
                .await
                .unwrap_err()
        ),
        "validation.invalid"
    );
    let mut events = core.events().subscribe();
    let decided = core
        .team()
        .access_decide("req-bob", true, " ok for 30 min ".into())
        .await
        .unwrap();
    assert_eq!(decided.status, p2::AccessRequestStatus::Approved);
    assert_eq!(
        fake.st().decisions,
        vec![("req-bob".to_owned(), true, "ok for 30 min".to_owned())]
    );
    assert!(heard(&mut events).0);
    assert_eq!(
        core.team()
            .status()
            .await
            .unwrap()
            .access
            .awaiting_my_decision,
        0
    );

    // A member a policy names as approver is recognised by their inbox.
    let fake2 = Fake::start().await;
    {
        let mut st = fake2.st();
        st.role = proto::Role::Member;
        st.inbox = vec![decided.clone()];
        st.inbox[0].status = p2::AccessRequestStatus::Pending;
    }
    let dir2 = tempfile::tempdir().unwrap();
    let member = open_core(dir2.path());
    let status = sign_in(&member, &fake2).await;
    assert!(status.capabilities.approve_access);
    assert!(!status.capabilities.open_admin);
}

#[tokio::test]
async fn a_phase_1_team_server_offers_no_access_requests() {
    let fake = Fake::start().await;
    fake.st().phase1 = true;
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert!(status.last_error.is_none(), "{:?}", status.last_error);
    assert!(!status.capabilities.request_access);
    assert_eq!(status.certificate.unwrap().serial, 1001);
    for e in [
        core.team().access_requests().await.unwrap_err(),
        core.team().access_requestable().await.unwrap_err(),
        core.team().access_inbox().await.unwrap_err(),
    ] {
        assert_eq!(code(&e), "team.access_unsupported");
    }
    // The background does not keep asking.
    let before = fake.requests();
    core.team().tick().await;
    assert_eq!(fake.requests(), before);
    // Nor is there a console pass: the plain address opens instead.
    let link = core.team().admin_link().await.unwrap();
    assert!(!link.opened.signed_in);
    assert_eq!(
        link.opened.reason.as_deref(),
        Some("team.handoff_unsupported")
    );
}

#[tokio::test]
async fn the_team_console_opens_with_a_one_time_pass_or_its_sign_in_page() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    assert_eq!(
        code(&core.team().admin_link().await.unwrap_err()),
        "team.not_signed_in"
    );
    sign_in(&core, &fake).await;

    let link = core.team().admin_link().await.unwrap();
    assert!(link.opened.signed_in && link.opened.reason.is_none());
    assert!(
        link.url
            .expose()
            .contains("/auth/handoff?ticket=jth_secret1")
    );
    // What reaches the UI holds no address at all.
    let shown = serde_json::to_string(&link.opened).unwrap();
    assert!(
        !shown.contains("ticket") && !shown.contains("http"),
        "{shown}"
    );
    assert!(!format!("{link:?}").contains("jth_"));

    fake.st().handoff_disabled = true;
    let link = core.team().admin_link().await.unwrap();
    assert!(!link.opened.signed_in);
    assert_eq!(link.opened.reason.as_deref(), Some("team.handoff_disabled"));
    assert_eq!(link.url.expose(), format!("{}/", fake.url()));

    // A member has no console: nothing is asked of the server.
    fake.st().role = proto::Role::Member;
    core.team().refresh().await.unwrap();
    assert!(!core.team().status().await.unwrap().capabilities.open_admin);
    let asked = fake.count("POST /auth/handoff");
    let tickets = fake.count("POST /api/v1/auth/handoff");
    let link = core.team().admin_link().await.unwrap();
    assert_eq!(link.opened.reason.as_deref(), Some("team.forbidden"));
    assert_eq!(fake.count("POST /api/v1/auth/handoff"), tickets);
    assert_eq!(asked, 0);

    // After the session ended: the sign-in page.
    fake.st().role = proto::Role::Owner;
    fake.st().session_valid = false;
    core.team().refresh().await.unwrap_err();
    let link = core.team().admin_link().await.unwrap();
    assert_eq!(link.opened.reason.as_deref(), Some("team.signed_out"));
}

#[tokio::test]
async fn a_session_of_another_device_means_sign_in_again() {
    let fake = Fake::start().await;
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert!(status.certificate.is_some());
    fake.st().bound_device = Some("dev-somewhere-else".into());
    let e = core.team().refresh().await.unwrap_err();
    assert_eq!(code(&e), "team.device_mismatch");
    let status = core.team().status().await.unwrap();
    assert_eq!(status.state, TeamState::NeedsSignIn);
    assert!(status.certificate.is_none());
    assert_eq!(status.last_error.unwrap().code, "team.device_mismatch");
    assert!(!status.capabilities.open_admin);
}

#[tokio::test]
async fn a_disabled_device_loses_its_certificate_and_is_told_after_signing_in_again() {
    let mut fake = Fake::start().await;
    fake.st().servers = vec![server("srv-web", "web-01", 22, &["deploy"])];
    let (_dir, core) = core();
    let status = sign_in(&core, &fake).await;
    assert!(status.certificate.is_some());

    // Disabled while the session still works: the certificate in hand goes,
    // and is not served from the cache even with the server gone.
    fake.st().devices[0].status = proto::DeviceStatus::Disabled;
    let e = core.team().refresh().await.unwrap_err();
    assert_eq!(code(&e), "team.device_disabled");
    let status = core.team().status().await.unwrap();
    assert!(status.certificate.is_none());
    assert_eq!(status.device.unwrap().status, proto::DeviceStatus::Disabled);
    assert_eq!(status.last_error.unwrap().code, "team.device_disabled");
    fake.stop().await;
    let e = core.team().renew_certificate().await.unwrap_err();
    assert_eq!(code(&e), "team.device_disabled");
    fake.restart().await;

    // The Team Server also ends the device's sessions: first a plain 401 …
    fake.st().session_valid = false;
    let e = core.team().refresh().await.unwrap_err();
    assert_eq!(code(&e), "team.signed_out");
    assert_eq!(
        core.team().status().await.unwrap().state,
        TeamState::NeedsSignIn
    );
    // … and the reason shows after signing in again.
    fake.st().session_valid = true;
    let status = sign_in(&core, &fake).await;
    assert_eq!(status.state, TeamState::SignedIn);
    assert_eq!(status.device.unwrap().status, proto::DeviceStatus::Disabled);
    assert!(status.certificate.is_none());
    assert_eq!(status.last_error.unwrap().code, "team.device_disabled");
    assert_eq!(
        fake.st().registrations,
        1,
        "no new device behind the admin's back"
    );
    let e = core.team().renew_certificate().await.unwrap_err();
    assert_eq!(code(&e), "team.device_disabled");

    // Enabled again: the next sync brings a certificate.
    fake.st().devices[0].status = proto::DeviceStatus::Active;
    let status = core.team().refresh().await.unwrap();
    assert!(status.certificate.is_some());
    assert!(status.last_error.is_none());
}

/// Counts TCP connections, to prove nobody dialled a server directly.
async fn tripwire() -> (u16, Arc<Mutex<u32>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(Mutex::new(0));
    let counter = hits.clone();
    let task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            *counter.lock().unwrap() += 1;
            drop(socket);
        }
    });
    (port, hits, task)
}

fn gateway_route(
    server_id: &str,
    name: &str,
    access: proto::gateway::ServerAccess,
    gateway_port: u16,
) -> proto::gateway::GatewayRoute {
    proto::gateway::GatewayRoute {
        server_id: server_id.into(),
        server_name: name.into(),
        environment: proto::Environment::Production,
        access,
        recorded: true,
        os_users: vec!["deploy".into()],
        usernames: vec![format!("deploy%{name}")],
        gateways: vec![proto::gateway::GatewayEndpoint {
            id: "gw-id-1".into(),
            name: "gw-1".into(),
            address: format!("127.0.0.1:{gateway_port}"),
        }],
        allow_sftp: false,
    }
}

#[tokio::test]
async fn a_gateway_only_server_is_reached_through_the_gateway_and_never_directly() {
    use proto::gateway::ServerAccess;
    let fake = Fake::start().await;
    let (host_cert, user_ca) = {
        let st = fake.st();
        (
            st.pki.host_certificate(HOST_KEY_1, &["127.0.0.1"]),
            st.pki.user_ca_line(),
        )
    };
    // The gateway: it accepts `deploy%<server>` with the team certificate.
    let gateway = TestServer::start_team(
        HOST_KEY_1,
        "unused",
        TeamSetup {
            host_certificate: Some(host_cert),
            user_ca: Some(user_ca.clone()),
            principals: vec![
                ("deploy%vault".into(), vec!["env-prod".into()]),
                ("deploy%web-01".into(), vec!["env-prod".into()]),
            ],
            ..TeamSetup::default()
        },
    )
    .await;
    // The servers' own addresses: whoever connects there trips the wire.
    let (vault_port, vault_hits, vault_task) = tripwire().await;
    let direct_cert = fake.st().pki.host_certificate(HOST_KEY_2, &["127.0.0.1"]);
    let direct = TestServer::start_team(
        HOST_KEY_2,
        "unused",
        TeamSetup {
            host_certificate: Some(direct_cert),
            user_ca: Some(user_ca),
            principals: vec![("deploy".into(), vec!["env-prod".into()])],
            ..TeamSetup::default()
        },
    )
    .await;
    {
        let mut st = fake.st();
        let mut vault = server("srv-vault", "vault", vault_port, &["deploy"]);
        vault.access = ServerAccess::Gateway;
        vault.recorded = true;
        let mut web = server("srv-web", "web-01", direct.port(), &["deploy"]);
        web.access = ServerAccess::Both;
        web.recorded = true;
        st.servers = vec![vault, web];
        st.routes = Some(vec![
            gateway_route("srv-vault", "vault", ServerAccess::Gateway, gateway.port()),
            gateway_route("srv-web", "web-01", ServerAccess::Both, gateway.port()),
        ]);
    }

    let (_dir, core) = core();
    sign_in(&core, &fake).await;
    let mut events = core.events().subscribe();

    // The catalog says how each server is reached and that it is recorded.
    let catalog = core.team().servers(false).await.unwrap();
    assert_eq!(catalog.routes.len(), 2);
    let vault = catalog
        .servers
        .iter()
        .find(|s| s.id == "srv-vault")
        .unwrap();
    assert_eq!(vault.access, ServerAccess::Gateway);
    assert!(vault.recorded);
    let json = serde_json::to_value(&catalog).unwrap();
    assert_eq!(json["routes"][0]["usernames"][0], "deploy%vault");

    // Asking for a direct connection to a gateway-only server: refused.
    let e = core
        .team_connect_via(
            "srv-vault".into(),
            "deploy".into(),
            jafari_core::team::TeamVia::Direct,
            80,
            24,
            sink().0,
        )
        .await
        .unwrap_err();
    assert_eq!(code(&e), "team.gateway_only");

    // The plain connect goes through the gateway as `deploy%vault`.
    let (s, mut rx) = sink();
    let info = core
        .team_connect("srv-vault".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let SessionKind::Ssh {
        team_gateway,
        team_recorded,
        host,
        username,
        ..
    } = &info.kind
    else {
        panic!("not an SSH session");
    };
    assert_eq!(team_gateway.as_deref(), Some("gw-1"));
    assert!(*team_recorded);
    // The tab names the server, not the gateway.
    assert_eq!(host, "127.0.0.1");
    assert_eq!(username, "deploy");
    let wire = serde_json::to_value(&info.kind).unwrap();
    assert_eq!(wire["teamRecorded"], true);
    assert_eq!(wire["teamGateway"], "gw-1");
    let connected = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(
        connected.state,
        SessionState::Connected,
        "{:?}",
        connected.error
    );
    assert_eq!(gateway.certificate_logins().len(), 1);
    core.sessions()
        .write(&info.id, b"hello\r".to_vec())
        .await
        .unwrap();
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !text.contains("OUT:hello") {
            let frame = rx.recv().await.expect("output");
            core.ack(&info.id, frame.len() as u64);
            text.push_str(&String::from_utf8_lossy(&frame));
        }
    })
    .await
    .unwrap();
    // The route does not allow file transfer: refused before trying.
    let e = core.sftp_open(&info.id).await.unwrap_err();
    assert_eq!(code(&e), "team.sftp_not_allowed");
    core.sessions().close(&info.id).await.unwrap();
    assert_eq!(*vault_hits.lock().unwrap(), 0, "no direct attempt");

    // `both`: direct by default, the gateway when picked.
    let (s, _rx) = sink();
    let info = core
        .team_connect("srv-web".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    assert!(matches!(
        &info.kind,
        SessionKind::Ssh {
            team_gateway: None,
            team_recorded: false,
            ..
        }
    ));
    let done = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(done.state, SessionState::Connected, "{:?}", done.error);
    assert_eq!(direct.certificate_logins().len(), 1);
    core.sessions().close(&info.id).await.unwrap();
    let (s, _rx) = sink();
    let info = core
        .team_connect_via(
            "srv-web".into(),
            "deploy".into(),
            jafari_core::team::TeamVia::Gateway,
            80,
            24,
            s,
        )
        .await
        .unwrap();
    let done = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(done.state, SessionState::Connected, "{:?}", done.error);
    assert_eq!(gateway.certificate_logins().len(), 2);
    assert_eq!(direct.certificate_logins().len(), 1);
    core.sessions().close(&info.id).await.unwrap();

    // Offline, the cached route still decides: the gateway-only server
    // stays gateway-only even after the route disappears from the server.
    fake.st().routes = Some(Vec::new());
    core.team().refresh().await.unwrap();
    let e = core
        .team_connect("srv-vault".into(), "deploy".into(), 80, 24, sink().0)
        .await
        .unwrap_err();
    assert_eq!(code(&e), "team.gateway_unavailable");
    assert_eq!(*vault_hits.lock().unwrap(), 0, "no direct attempt");
    vault_task.abort();
}

#[tokio::test]
async fn approvers_are_known_from_the_server_and_end_grants_early() {
    let fake = Fake::start().await;
    {
        let mut st = fake.st();
        st.role = proto::Role::Member;
        st.approver = Some(true);
    }
    let (_dir, core) = core();
    // Nothing awaits them yet: the Team Server's answer is what counts.
    let status = sign_in(&core, &fake).await;
    assert!(status.capabilities.approve_access);
    assert!(!status.capabilities.open_admin);

    let running = p2::AccessRequest {
        id: "req-bob".into(),
        member_id: "m-bob".into(),
        member_login: "bob".into(),
        policy_id: "pol-jit".into(),
        policy_name: "Prod on request".into(),
        environment: Some(proto::Environment::Production),
        group_id: None,
        principal: "env-prod".into(),
        duration_secs: 1800,
        reason: "INC-7".into(),
        status: p2::AccessRequestStatus::Approved,
        created_at: now(),
        expires_at: now() + 86_400,
        decided_by_member_id: Some("m-alice".into()),
        decided_by_login: Some("alice".into()),
        decided_at: Some(now()),
        comment: String::new(),
        grant_expires_at: Some(now() + 1800),
        group_name: None,
    };
    fake.st().granted = vec![running];
    let granted = core.team().access_granted().await.unwrap();
    assert_eq!(granted.len(), 1);
    let e = core
        .team()
        .access_end_grant("req-bob", "bad\u{7}".into())
        .await
        .unwrap_err();
    assert_eq!(code(&e), "validation.invalid");
    let ended = core
        .team()
        .access_end_grant("req-bob", " done ".into())
        .await
        .unwrap();
    assert!(ended.grant_expires_at.unwrap() <= now());
    assert_eq!(
        fake.st().ended,
        vec![("req-bob".to_owned(), "done".to_owned())]
    );

    // The Team Server says no: not an approver, whatever the role guess.
    let fake2 = Fake::start().await;
    {
        let mut st = fake2.st();
        st.role = proto::Role::Member;
        st.approver = Some(false);
    }
    let dir2 = tempfile::tempdir().unwrap();
    let member = open_core(dir2.path());
    let status = sign_in(&member, &fake2).await;
    assert!(!status.capabilities.approve_access);

    // An older Team Server: ending early is not offered.
    let fake3 = Fake::start().await;
    fake3.st().role = proto::Role::Member;
    let dir3 = tempfile::tempdir().unwrap();
    let old = open_core(dir3.path());
    sign_in(&old, &fake3).await;
    let e = old.team().access_granted().await.unwrap_err();
    assert_eq!(code(&e), "team.end_grant_unsupported");
    let e = old
        .team()
        .access_end_grant("req-bob", String::new())
        .await
        .unwrap_err();
    assert_eq!(code(&e), "team.end_grant_unsupported");
}

/// TD-042: every connection through the gateway takes a fresh one-time
/// ticket from the Team Server for exactly that server, OS user and
/// gateway, and the engine answers the gateway's prompt with it. Without a
/// ticket there is no connection, and the error says why.
#[tokio::test]
async fn a_gateway_connection_takes_a_fresh_ticket_and_answers_the_prompt() {
    use proto::gateway::ServerAccess;
    let fake = Fake::start().await;
    let (host_cert, user_ca) = {
        let st = fake.st();
        (
            st.pki.host_certificate(HOST_KEY_1, &["127.0.0.1"]),
            st.pki.user_ca_line(),
        )
    };
    // A gateway that wants the first ticket the Fake hands out.
    let gateway = TestServer::start_team(
        HOST_KEY_1,
        "unused",
        TeamSetup {
            host_certificate: Some(host_cert),
            user_ca: Some(user_ca),
            principals: vec![("deploy%vault".into(), vec!["env-prod".into()])],
            gateway_ticket: Some("jgt_ticket-1".into()),
            ..TeamSetup::default()
        },
    )
    .await;
    let (vault_port, vault_hits, vault_task) = tripwire().await;
    {
        let mut st = fake.st();
        let mut vault = server("srv-vault", "vault", vault_port, &["deploy"]);
        vault.access = ServerAccess::Gateway;
        st.servers = vec![vault];
        st.routes = Some(vec![gateway_route(
            "srv-vault",
            "vault",
            ServerAccess::Gateway,
            gateway.port(),
        )]);
        st.gateway_tickets = Some(Ok(()));
    }
    let (_dir, core) = core();
    sign_in(&core, &fake).await;
    core.team().servers(false).await.unwrap();
    let mut events = core.events().subscribe();

    let (s, _rx) = sink();
    let info = core
        .team_connect("srv-vault".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let done = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(done.state, SessionState::Connected, "{:?}", done.error);
    assert_eq!(gateway.ticket_answers(), ["jgt_ticket-1"]);
    {
        let st = fake.st();
        assert_eq!(st.ticket_requests.len(), 1);
        let (request, _) = &st.ticket_requests[0];
        assert_eq!(request.server_id, "srv-vault");
        assert_eq!(request.os_user, "deploy");
        assert_eq!(request.gateway_id.as_deref(), Some("gw-id-1"));
    }
    core.sessions().close(&info.id).await.unwrap();

    // The next connection gets a new ticket; this gateway only knows the
    // first one, so the Team Server's "no" reaches the person in words.
    let (s, _rx) = sink();
    let info = core
        .team_connect("srv-vault".into(), "deploy".into(), 80, 24, s)
        .await
        .unwrap();
    let done = session_state(&core, &mut events, &info.id, |s| {
        matches!(s.state, SessionState::Connected | SessionState::Error)
    })
    .await;
    assert_eq!(done.state, SessionState::Error);
    assert_eq!(
        done.error.as_ref().map(|e| e.code.as_str()),
        Some("ssh.gateway_ticket_refused")
    );
    assert_eq!(gateway.ticket_answers(), ["jgt_ticket-1", "jgt_ticket-2"]);
    core.sessions().close(&info.id).await.ok();

    // The Team Server cannot give a ticket: nothing is dialled at all.
    fake.st().gateway_tickets = Some(Err(503));
    let e = core
        .team_connect("srv-vault".into(), "deploy".into(), 80, 24, sink().0)
        .await;
    let code_of = match &e {
        Ok(info) => session_state(&core, &mut events, &info.id, |s| {
            matches!(s.state, SessionState::Connected | SessionState::Error)
        })
        .await
        .error
        .map(|e| e.code)
        .unwrap_or_default(),
        Err(e) => code(e).to_owned(),
    };
    assert_eq!(code_of, "team.gateway_ticket_unavailable");
    assert_eq!(
        gateway.ticket_answers().len(),
        2,
        "the gateway was not asked"
    );
    assert_eq!(*vault_hits.lock().unwrap(), 0, "never directly");
    vault_task.abort();
}
