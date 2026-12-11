//! HTTP client of the Team Server (wire contract: `jafari-team-proto`).
//!
//! Requests go through the core's own HTTP stack ([`crate::remote::net::http`],
//! ADR-0025: hyper over rustls with the system's roots) — no second TLS
//! implementation. Rules of this client (threat T8):
//! * `https://` only; plain `http://` is accepted for a loopback address
//!   alone (tests, a developer's local Team Server);
//! * certificate verification is never turned off and redirects are not
//!   followed, so the session token only ever goes to the host the user typed;
//! * the User-Agent is the neutral `JafariTerminal/<version>` — nothing
//!   about the user, the machine or its servers;
//! * every non-2xx answer becomes a typed [`TeamError`] by `ApiError.code`.

use jafari_security::SecretString;
use jafari_team_proto as proto;
use jafari_team_proto::phase2 as p2;
use jafari_team_proto::routes;
use serde::Serialize;
use serde::de::DeserializeOwned;
use url::Url;

use crate::CoreError;
use crate::remote::net::http::{
    AuthKind, BodyKind, HttpAuth, HttpBody, HttpMethod, HttpSpec, send_local,
};

/// A failed call to the Team Server.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum TeamError {
    #[error("not a Team Server address: {0}")]
    InvalidUrl(String),
    #[error("the Team Server address must start with https://")]
    InsecureUrl,
    /// No answer: DNS, refused, timeout, reset.
    #[error("the Team Server is unreachable: {0}")]
    Unreachable(String),
    #[error("the Team Server's TLS certificate was not accepted: {0}")]
    Tls(String),
    /// 401: the session is over (expired, revoked, member removed).
    #[error("the team session has ended; sign in again")]
    Unauthorized,
    #[error("the Team Server refused: {0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Conflict(String),
    #[error("this device is waiting for an administrator's approval")]
    DevicePending,
    #[error("this device was disabled by an administrator")]
    DeviceDisabled,
    /// The session is bound to another device of this member (phase 2):
    /// it cannot be used with this one; sign in again here.
    #[error("this team session belongs to another device; sign in again")]
    DeviceMismatch,
    /// The space switched off opening the web admin from the app.
    #[error("opening the team console from the app is switched off in this space")]
    HandoffDisabled,
    #[error("no access: {0}")]
    NoAccess(String),
    #[error("the Team Server rejected the device proof: {0}")]
    ProofRejected(String),
    #[error("too many requests; try again later")]
    RateLimited,
    #[error("the Team Server failed: {0}")]
    Server(String),
    /// The answer is not what API v1 promises.
    #[error("unexpected answer from the Team Server: {0}")]
    Protocol(String),
    #[error("the Team Server speaks API v{server}, this Jafari Terminal speaks v{client}")]
    ApiVersion { server: u32, client: u32 },
}

impl TeamError {
    /// Stable code for IPC and the CLI.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidUrl(_) => "team.invalid_url",
            Self::InsecureUrl => "team.insecure_url",
            Self::Unreachable(_) => "team.unreachable",
            Self::Tls(_) => "team.tls",
            // One code for "sign in again", whether the server just said so
            // or we already knew.
            Self::Unauthorized => "team.signed_out",
            Self::Forbidden(_) => "team.forbidden",
            Self::NotFound(_) => "team.not_found",
            Self::Invalid(_) => "team.invalid",
            Self::Conflict(_) => "team.conflict",
            Self::DevicePending => "team.device_pending",
            Self::DeviceDisabled => "team.device_disabled",
            Self::DeviceMismatch => "team.device_mismatch",
            Self::HandoffDisabled => "team.handoff_disabled",
            Self::NoAccess(_) => "team.no_access",
            Self::ProofRejected(_) => "team.proof_rejected",
            Self::RateLimited => "team.rate_limited",
            Self::Server(_) => "team.server_error",
            Self::Protocol(_) => "team.protocol",
            Self::ApiVersion { .. } => "team.api_version",
        }
    }

    /// The Team Server is not available (no answer, a broken TLS path, a
    /// failing or overloaded server, a captive portal's garbage) — as
    /// opposed to an answer that denies something. Cached state stays
    /// usable: a valid certificate works until it expires (threat T13).
    pub fn is_offline(&self) -> bool {
        matches!(
            self,
            Self::Unreachable(_)
                | Self::Tls(_)
                | Self::Server(_)
                | Self::RateLimited
                | Self::Protocol(_)
        )
    }

    /// Maps an `ApiError` (or a bare status) to a typed error.
    fn from_answer(status: u16, body: &str) -> Self {
        let api = serde_json::from_str::<proto::ApiError>(body).ok();
        let message = api
            .as_ref()
            .map(|a| bounded(&a.message))
            .unwrap_or_else(|| format!("HTTP {status}"));
        match (api.as_ref().map(|a| a.code.as_str()), status) {
            (Some("unauthorized"), _) | (None, 401) => Self::Unauthorized,
            (Some("forbidden"), _) | (None, 403) => Self::Forbidden(message),
            (Some("not_found"), _) | (None, 404) => Self::NotFound(message),
            (Some("invalid"), _) | (None, 400 | 422) => Self::Invalid(message),
            (Some("conflict"), _) | (None, 409) => Self::Conflict(message),
            (Some("device_pending"), _) => Self::DevicePending,
            (Some("device_disabled"), _) => Self::DeviceDisabled,
            (Some("device_mismatch"), _) => Self::DeviceMismatch,
            (Some("handoff_disabled"), _) => Self::HandoffDisabled,
            (Some("no_access"), _) => Self::NoAccess(message),
            (Some("proof_rejected"), _) => Self::ProofRejected(message),
            (Some("rate_limited"), _) | (None, 429) => Self::RateLimited,
            (Some("internal"), _) => Self::Server(message),
            // A code this build does not know: judge by the status.
            (Some(_), 401) => Self::Unauthorized,
            (Some(_), 403) => Self::Forbidden(message),
            (_, 500..=599) => Self::Server(message),
            (Some(code), _) => Self::Protocol(format!("{code}: {message}")),
            (None, _) => Self::Protocol(message),
        }
    }
}

impl From<TeamError> for CoreError {
    fn from(e: TeamError) -> Self {
        CoreError::domain(e.code(), e.to_string())
    }
}

pub type TeamResult<T> = Result<T, TeamError>;

/// Server text shown to the user is bounded and single-line.
fn bounded(s: &str) -> String {
    let flat: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect();
    flat.trim().to_owned()
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        None => false,
    }
}

/// Checks and normalises what the user typed as the Team Server address:
/// scheme, host and port only (a bare host gets `https://`).
pub fn normalize_server_url(raw: &str) -> TeamResult<Url> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
        return Err(TeamError::InvalidUrl("empty or malformed".into()));
    }
    let with_scheme = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let url = Url::parse(&with_scheme).map_err(|e| TeamError::InvalidUrl(e.to_string()))?;
    if url.host_str().is_none_or(str::is_empty) {
        return Err(TeamError::InvalidUrl("no host".into()));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(TeamError::InvalidUrl(
            "must not contain a user name or password".into(),
        ));
    }
    match url.scheme() {
        "https" => {}
        "http" if is_loopback(&url) => {}
        "http" => return Err(TeamError::InsecureUrl),
        other => return Err(TeamError::InvalidUrl(format!("scheme {other}"))),
    }
    // The API lives at the root: a path, query or fragment is dropped.
    let mut base = url.clone();
    base.set_path("/");
    base.set_query(None);
    base.set_fragment(None);
    Ok(base)
}

/// Whether a URL the server asked us to open in the browser is acceptable:
/// https (or http on loopback), no credentials inside.
pub fn browser_url_allowed(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|u| {
        u.username().is_empty()
            && u.password().is_none()
            && (u.scheme() == "https" || (u.scheme() == "http" && is_loopback(&u)))
    })
}

/// Which access requests to list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccessScope {
    /// The caller's own.
    Mine,
    /// Pending ones the caller may decide.
    Approve,
    /// Phase 3: running grants of others the caller may end early.
    Granted,
}

/// `{id}` of a route template, filled with an id the server gave us. Ids are
/// short and URL-safe; anything else is refused rather than escaped.
fn with_id(template: &str, id: &str) -> TeamResult<String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(TeamError::Invalid("not a valid request id".into()));
    }
    Ok(template.replace("{id}", id))
}

#[derive(Clone, Debug)]
pub struct TeamClient {
    base: Url,
    timeout_ms: u32,
}

/// Lists come either as a bare array or as a [`proto::Page`].
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Listing<T> {
    Page(proto::Page<T>),
    All(Vec<T>),
}

const MAX_PAGES: usize = 200;

impl TeamClient {
    pub fn new(server_url: &str) -> TeamResult<Self> {
        Ok(Self {
            base: normalize_server_url(server_url)?,
            timeout_ms: 20_000,
        })
    }

    /// Shorter timeout (tests of the offline path).
    pub fn with_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.timeout_ms = u32::try_from(timeout.as_millis())
            .unwrap_or(u32::MAX)
            .max(1);
        self
    }

    /// The normalised address (`https://host[:port]/`).
    pub fn server_url(&self) -> &str {
        self.base.as_str()
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base.as_str().trim_end_matches('/'), path)
    }

    async fn call(
        &self,
        method: HttpMethod,
        path: &str,
        token: Option<&SecretString>,
        body: Option<String>,
    ) -> TeamResult<String> {
        let spec = HttpSpec {
            method,
            url: self.url(path),
            body: match body {
                Some(text) => HttpBody {
                    kind: BodyKind::Json,
                    text,
                    ..HttpBody::default()
                },
                None => HttpBody::default(),
            },
            auth: match token {
                Some(t) => HttpAuth {
                    kind: AuthKind::Bearer,
                    token: t.expose().to_owned(),
                    ..HttpAuth::default()
                },
                None => HttpAuth::default(),
            },
            timeout_ms: self.timeout_ms,
            follow_redirects: false,
            verify_tls: true,
            ..HttpSpec::default()
        };
        let resp = send_local(&spec).await;
        if let Some(f) = resp.failure {
            return Err(match f.code.as_str() {
                "tls" => TeamError::Tls(bounded(&f.message)),
                "protocol" | "failed" => TeamError::Protocol(bounded(&f.message)),
                _ => TeamError::Unreachable(bounded(&f.message)),
            });
        }
        let status = resp
            .status
            .ok_or_else(|| TeamError::Protocol("no status".into()))?;
        if resp.body_truncated || resp.body_binary {
            return Err(TeamError::Protocol(
                "the answer is too large or not text".into(),
            ));
        }
        if (200..300).contains(&status) {
            Ok(resp.body)
        } else {
            Err(TeamError::from_answer(status, &resp.body))
        }
    }

    async fn json<T: DeserializeOwned>(
        &self,
        method: HttpMethod,
        path: &str,
        token: Option<&SecretString>,
        body: Option<String>,
    ) -> TeamResult<T> {
        let text = self.call(method, path, token, body).await?;
        serde_json::from_str(&text)
            .map_err(|e| TeamError::Protocol(format!("{path}: {}", bounded(&e.to_string()))))
    }

    fn body<B: Serialize>(b: &B) -> TeamResult<Option<String>> {
        serde_json::to_string(b)
            .map(Some)
            .map_err(|e| TeamError::Protocol(e.to_string()))
    }

    async fn list<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &SecretString,
    ) -> TeamResult<Vec<T>> {
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let page_path = match &cursor {
                Some(c) => {
                    let q: String = url::form_urlencoded::Serializer::new(String::new())
                        .append_pair("cursor", c)
                        .finish();
                    let sep = if path.contains('?') { '&' } else { '?' };
                    format!("{path}{sep}{q}")
                }
                None => path.to_owned(),
            };
            match self
                .json::<Listing<T>>(HttpMethod::Get, &page_path, Some(token), None)
                .await?
            {
                Listing::All(items) => {
                    all.extend(items);
                    return Ok(all);
                }
                Listing::Page(p) => {
                    all.extend(p.items);
                    match p.next {
                        Some(next) if !next.is_empty() => cursor = Some(next),
                        _ => return Ok(all),
                    }
                }
            }
        }
        Err(TeamError::Protocol(format!("{path}: the list never ends")))
    }

    /// `GET /api/v1/meta` (no session), refusing another API version.
    pub async fn meta(&self) -> TeamResult<proto::Meta> {
        let meta: proto::Meta = self.json(HttpMethod::Get, routes::META, None, None).await?;
        if meta.api_version != proto::API_VERSION {
            return Err(TeamError::ApiVersion {
                server: meta.api_version,
                client: proto::API_VERSION,
            });
        }
        Ok(meta)
    }

    pub async fn login_start(&self, client: &str) -> TeamResult<proto::LoginStartResponse> {
        let req = proto::LoginStartRequest {
            client: client.to_owned(),
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
        };
        self.json(
            HttpMethod::Post,
            routes::LOGIN_START,
            None,
            Self::body(&req)?,
        )
        .await
    }

    pub async fn login_poll(
        &self,
        poll_token: &SecretString,
    ) -> TeamResult<proto::LoginPollResponse> {
        let req = proto::LoginPollRequest {
            poll_token: poll_token.expose().to_owned(),
        };
        self.json(
            HttpMethod::Post,
            routes::LOGIN_POLL,
            None,
            Self::body(&req)?,
        )
        .await
    }

    pub async fn logout(&self, token: &SecretString) -> TeamResult<()> {
        self.call(HttpMethod::Post, routes::LOGOUT, Some(token), None)
            .await
            .map(|_| ())
    }

    pub async fn me(&self, token: &SecretString) -> TeamResult<proto::Me> {
        self.json(HttpMethod::Get, routes::ME, Some(token), None)
            .await
    }

    pub async fn register_device(
        &self,
        token: &SecretString,
        req: &proto::RegisterDeviceRequest,
    ) -> TeamResult<proto::Device> {
        self.json(
            HttpMethod::Post,
            routes::DEVICES,
            Some(token),
            Self::body(req)?,
        )
        .await
    }

    /// The member's own devices.
    pub async fn devices(&self, token: &SecretString) -> TeamResult<Vec<proto::Device>> {
        self.list(routes::DEVICES, token).await
    }

    pub async fn cert_nonce(
        &self,
        token: &SecretString,
        device_id: &str,
    ) -> TeamResult<proto::CertNonce> {
        let body = serde_json::json!({ "deviceId": device_id }).to_string();
        self.json(
            HttpMethod::Post,
            routes::CERT_NONCE,
            Some(token),
            Some(body),
        )
        .await
    }

    pub async fn certificate(
        &self,
        token: &SecretString,
        req: &proto::CertificateRequest,
    ) -> TeamResult<proto::IssuedCertificate> {
        self.json(
            HttpMethod::Post,
            routes::CERTIFICATES,
            Some(token),
            Self::body(req)?,
        )
        .await
    }

    pub async fn servers(&self, token: &SecretString) -> TeamResult<Vec<proto::AccessibleServer>> {
        self.list(routes::SERVERS, token).await
    }

    pub async fn trust(&self, token: &SecretString) -> TeamResult<proto::Trust> {
        self.json(HttpMethod::Get, routes::TRUST, Some(token), None)
            .await
    }

    pub async fn events(
        &self,
        token: &SecretString,
        events: &proto::ClientEvents,
    ) -> TeamResult<()> {
        self.call(
            HttpMethod::Post,
            routes::EVENTS,
            Some(token),
            Self::body(events)?,
        )
        .await
        .map(|_| ())
    }

    // ---- phase 2: access on request -------------------------------------------

    /// What the member may ask for.
    pub async fn access_requestable(
        &self,
        token: &SecretString,
    ) -> TeamResult<Vec<p2::RequestableAccess>> {
        self.list(p2::routes::ACCESS_REQUESTABLE, token).await
    }

    /// `mine` (own requests) or `approve` (pending ones the caller decides).
    pub async fn access_requests(
        &self,
        token: &SecretString,
        scope: AccessScope,
    ) -> TeamResult<Vec<p2::AccessRequest>> {
        let scope = match scope {
            AccessScope::Mine => "mine",
            AccessScope::Approve => "approve",
            AccessScope::Granted => "granted",
        };
        self.list(
            &format!("{}?scope={scope}", p2::routes::ACCESS_REQUESTS),
            token,
        )
        .await
    }

    pub async fn access_request_create(
        &self,
        token: &SecretString,
        input: &p2::AccessRequestInput,
    ) -> TeamResult<p2::AccessRequest> {
        self.json(
            HttpMethod::Post,
            p2::routes::ACCESS_REQUESTS,
            Some(token),
            Self::body(input)?,
        )
        .await
    }

    pub async fn access_request_cancel(
        &self,
        token: &SecretString,
        id: &str,
    ) -> TeamResult<p2::AccessRequest> {
        let path = with_id(p2::routes::ACCESS_REQUEST_CANCEL, id)?;
        self.json(HttpMethod::Post, &path, Some(token), None).await
    }

    pub async fn access_request_decide(
        &self,
        token: &SecretString,
        id: &str,
        decision: &p2::AccessDecision,
    ) -> TeamResult<p2::AccessRequest> {
        let path = with_id(p2::routes::ACCESS_REQUEST_DECIDE, id)?;
        self.json(HttpMethod::Post, &path, Some(token), Self::body(decision)?)
            .await
    }

    /// A one-time pass into the web admin (`jafari_team_proto::handoff`).
    /// The URL inside is a secret for its few seconds of life.
    pub async fn handoff_ticket(
        &self,
        token: &SecretString,
    ) -> TeamResult<jafari_team_proto::handoff::HandoffTicket> {
        self.json(
            HttpMethod::Post,
            jafari_team_proto::handoff::routes::HANDOFF_TICKET,
            Some(token),
            None,
        )
        .await
    }

    // ---- phase 3 ----------------------------------------------------------------

    /// A one-time connection ticket for one connection through a gateway
    /// (TD-042). A secret until used: never logged (`404` from a Team
    /// Server older than tickets).
    pub async fn gateway_ticket(
        &self,
        token: &SecretString,
        request: &proto::gateway::GatewayTicketRequest,
    ) -> TeamResult<proto::gateway::GatewayTicket> {
        self.json(
            HttpMethod::Post,
            proto::gateway::routes::MY_GATEWAY_TICKETS,
            Some(token),
            Self::body(request)?,
        )
        .await
    }

    /// The member's servers reachable through a gateway (`404` from a
    /// Team Server older than phase 3).
    pub async fn gateway_routes(
        &self,
        token: &SecretString,
    ) -> TeamResult<Vec<proto::gateway::GatewayRoute>> {
        self.list(proto::gateway::routes::GATEWAY_ROUTES, token)
            .await
    }

    /// Whether the caller decides access requests (server truth).
    pub async fn access_capabilities(
        &self,
        token: &SecretString,
    ) -> TeamResult<proto::phase3_client::AccessCapabilities> {
        self.json(
            HttpMethod::Get,
            proto::phase3_client::routes::ACCESS_CAPABILITIES,
            Some(token),
            None,
        )
        .await
    }

    /// An approver ends somebody's running grant early.
    pub async fn access_request_end(
        &self,
        token: &SecretString,
        id: &str,
        comment: &p2::CommentRequest,
    ) -> TeamResult<p2::AccessRequest> {
        let path = with_id(proto::phase3_client::routes::ACCESS_REQUEST_END, id)?;
        self.json(HttpMethod::Post, &path, Some(token), Self::body(comment)?)
            .await
    }

    /// Every server of the catalog, as an administrator sees it.
    pub async fn admin_servers(&self, token: &SecretString) -> TeamResult<Vec<proto::TeamServer>> {
        self.list(routes::ADMIN_SERVERS, token).await
    }

    /// What a server without the agent needs (admin, owner).
    pub async fn server_preparation(
        &self,
        token: &SecretString,
        server_id: &str,
    ) -> TeamResult<proto::phase3_client::ServerPreparation> {
        let path = with_id(
            proto::phase3_client::routes::ADMIN_SERVER_PREPARE,
            server_id,
        )?;
        self.json(HttpMethod::Get, &path, Some(token), None).await
    }

    /// Signs the host key of a server without the agent (admin, owner).
    pub async fn host_certificate(
        &self,
        token: &SecretString,
        server_id: &str,
        req: &proto::gateway::HostCertificateRequest,
    ) -> TeamResult<proto::gateway::HostCertificateIssued> {
        let path = with_id(
            proto::gateway::routes::ADMIN_SERVER_HOST_CERTIFICATE,
            server_id,
        )?;
        self.json(HttpMethod::Post, &path, Some(token), Self::body(req)?)
            .await
    }

    pub async fn presence(
        &self,
        token: &SecretString,
        report: &proto::PresenceReport,
    ) -> TeamResult<()> {
        self.call(
            HttpMethod::Post,
            routes::PRESENCE,
            Some(token),
            Self::body(report)?,
        )
        .await
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_addresses_are_normalised_and_https_is_required() {
        let ok = |raw: &str| normalize_server_url(raw).unwrap().to_string();
        assert_eq!(ok("team.acme.internal"), "https://team.acme.internal/");
        assert_eq!(
            ok(" https://team.acme.internal:8443/ui?x=1#f "),
            "https://team.acme.internal:8443/"
        );
        assert_eq!(ok("http://127.0.0.1:8080"), "http://127.0.0.1:8080/");
        assert_eq!(ok("http://localhost:8080/x"), "http://localhost:8080/");
        assert_eq!(ok("http://[::1]:8080"), "http://[::1]:8080/");
        assert_eq!(
            normalize_server_url("http://team.acme.internal").unwrap_err(),
            TeamError::InsecureUrl
        );
        assert_eq!(
            normalize_server_url("http://127.0.0.1.evil.example").unwrap_err(),
            TeamError::InsecureUrl
        );
        for bad in [
            "",
            "   ",
            "ftp://x",
            "https://",
            "https://user:pw@team.acme",
            "a\nb",
        ] {
            assert!(
                matches!(normalize_server_url(bad), Err(TeamError::InvalidUrl(_))),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn request_ids_fill_route_templates_only_when_safe() {
        assert_eq!(
            with_id("/a/{id}/cancel", "r-1_x").unwrap(),
            "/a/r-1_x/cancel"
        );
        for bad in ["", "../x", "a/b", "a?b", "a b", &"x".repeat(129)] {
            assert!(with_id("/a/{id}", bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn browser_urls_are_https_or_loopback() {
        assert!(browser_url_allowed(
            "https://team.acme.internal/login?login=abc"
        ));
        assert!(browser_url_allowed("http://127.0.0.1:9000/login?login=abc"));
        assert!(!browser_url_allowed("http://team.acme.internal/login"));
        assert!(!browser_url_allowed("file:///etc/passwd"));
        assert!(!browser_url_allowed("javascript:alert(1)"));
        assert!(!browser_url_allowed("https://u:p@team.acme.internal/"));
    }

    #[test]
    fn api_errors_map_to_typed_errors() {
        let e = |status, code: &str| {
            TeamError::from_answer(
                status,
                &serde_json::json!({ "code": code, "message": "why\nnot" }).to_string(),
            )
        };
        assert_eq!(e(401, "unauthorized"), TeamError::Unauthorized);
        assert_eq!(e(403, "forbidden").code(), "team.forbidden");
        assert_eq!(e(404, "not_found").code(), "team.not_found");
        assert_eq!(e(400, "invalid").code(), "team.invalid");
        assert_eq!(e(409, "conflict").code(), "team.conflict");
        assert_eq!(e(403, "device_pending"), TeamError::DevicePending);
        assert_eq!(e(403, "device_disabled"), TeamError::DeviceDisabled);
        assert_eq!(e(403, "device_mismatch"), TeamError::DeviceMismatch);
        assert_eq!(e(403, "handoff_disabled"), TeamError::HandoffDisabled);
        assert_eq!(TeamError::DeviceMismatch.code(), "team.device_mismatch");
        assert_eq!(e(403, "no_access"), TeamError::NoAccess("why not".into()));
        assert_eq!(e(400, "proof_rejected").code(), "team.proof_rejected");
        assert_eq!(e(429, "rate_limited"), TeamError::RateLimited);
        assert_eq!(e(500, "internal").code(), "team.server_error");
        // Unknown code: the status decides.
        assert_eq!(e(401, "session_gone"), TeamError::Unauthorized);
        assert_eq!(e(503, "busy").code(), "team.server_error");
        assert_eq!(e(418, "teapot").code(), "team.protocol");
        // No ApiError body at all (a proxy answered).
        assert_eq!(
            TeamError::from_answer(401, "<html>"),
            TeamError::Unauthorized
        );
        assert_eq!(
            TeamError::from_answer(502, "Bad Gateway").code(),
            "team.server_error"
        );
        assert!(TeamError::Unreachable("x".into()).is_offline());
        assert!(TeamError::Server("x".into()).is_offline());
        assert!(TeamError::Tls("x".into()).is_offline());
        // A denial is an answer, never "offline".
        for denial in [
            TeamError::Unauthorized,
            TeamError::DevicePending,
            TeamError::DeviceDisabled,
            TeamError::DeviceMismatch,
            TeamError::HandoffDisabled,
            TeamError::NoAccess("x".into()),
            TeamError::Forbidden("x".into()),
            TeamError::ProofRejected("x".into()),
        ] {
            assert!(!denial.is_offline(), "{denial:?}");
        }
        assert_eq!(TeamError::Unauthorized.code(), "team.signed_out");
    }
}
