//! Requests to the Team Server (proto `gateway.rs`). Outgoing HTTPS only;
//! plain `http://` only to a loopback address and only when asked
//! (`insecure_http`, for tests). Redirects are not followed. The gateway
//! token is never logged or shown in an error.

use std::fmt;
use std::net::IpAddr;
use std::path::Path;
use std::time::Duration;

use jafari_team_proto::ApiError as WireError;
use jafari_team_proto::gateway::{
    CHAIN_HEADER, GatewayConfig, GatewayEnrollRequest, GatewayEnrollResponse, GatewayHeartbeat,
    GatewayHeartbeatReply, GatewaySessionEnd, GatewaySessionEvent, GatewaySessionGrant,
    GatewaySessionRequest, RecordingChunkAck, routes,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

const USER_AGENT: &str = concat!("jafari-team-gateway/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("{0}")]
    Config(String),
    #[error("cannot reach the Team Server: {0}")]
    Unreachable(String),
    #[error("the Team Server answered {status} {code}: {message}")]
    Status {
        status: u16,
        code: String,
        message: String,
    },
    #[error("unexpected answer from the Team Server: {0}")]
    Decode(String),
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Status { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// The token is no longer accepted (the gateway was deleted).
    pub fn is_unauthorized(&self) -> bool {
        self.status() == Some(401)
    }

    /// Worth trying again later: the server could not be reached or had a
    /// temporary problem.
    pub fn is_temporary(&self) -> bool {
        match self {
            Self::Unreachable(_) => true,
            Self::Status { status, .. } => *status >= 500 || *status == 429,
            _ => false,
        }
    }
}

/// Client of one Team Server.
#[derive(Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
    token: Option<String>,
}

impl fmt::Debug for Api {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Api")
            .field("base", &self.base)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

fn is_loopback(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Only `[A-Za-z0-9_-]` may go into a URL path segment.
fn segment(id: &str) -> Result<&str, ApiError> {
    if !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(id)
    } else {
        Err(ApiError::Decode(format!("unexpected session id {id:?}")))
    }
}

impl Api {
    pub fn new(
        server: &str,
        ca_file: Option<&Path>,
        insecure_http: bool,
    ) -> Result<Self, ApiError> {
        let url = reqwest::Url::parse(server).map_err(|e| {
            ApiError::Config(format!("invalid Team Server address {server:?}: {e}"))
        })?;
        let host = url.host_str().unwrap_or_default().to_owned();
        match url.scheme() {
            "https" => {}
            "http" if insecure_http && is_loopback(&host) => {}
            "http" => {
                return Err(ApiError::Config(
                    "the Team Server address must be https:// (plain http only to a loopback \
                     address with insecure_http, for tests)"
                        .into(),
                ));
            }
            other => return Err(ApiError::Config(format!("unsupported scheme {other}"))),
        }
        if host.is_empty()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(ApiError::Config(format!(
                "invalid Team Server address {server:?}: only scheme, host, port and path"
            )));
        }
        let mut builder = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30));
        if let Some(path) = ca_file {
            let pem = std::fs::read(path)
                .map_err(|e| ApiError::Config(format!("cannot read {}: {e}", path.display())))?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem)
                .map_err(|e| ApiError::Config(format!("{}: {e}", path.display())))?;
            if certs.is_empty() {
                return Err(ApiError::Config(format!(
                    "{} holds no certificate",
                    path.display()
                )));
            }
            builder = builder.tls_certs_only(certs);
        }
        let http = builder
            .build()
            .map_err(|e| ApiError::Config(format!("HTTP client: {e}")))?;
        Ok(Self {
            http,
            base: server.trim_end_matches('/').to_owned(),
            token: None,
        })
    }

    pub fn with_token(mut self, token: &str) -> Self {
        self.token = Some(token.to_owned());
        self
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let mut r = self.http.request(method, format!("{}{path}", self.base));
        if let Some(t) = &self.token {
            r = r.bearer_auth(t);
        }
        r
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response, ApiError> {
        // The error text of reqwest names the URL, never the headers.
        let response = request
            .send()
            .await
            .map_err(|e| ApiError::Unreachable(e.without_url().to_string()))?;
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(response);
        }
        let body = response.bytes().await.unwrap_or_default();
        let wire: Option<WireError> = serde_json::from_slice(&body).ok();
        let (code, message) = wire.map_or_else(
            || (String::new(), "no error details".to_owned()),
            |e| (e.code, e.message.chars().take(300).collect()),
        );
        Err(ApiError::Status {
            status,
            code,
            message,
        })
    }

    async fn json<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, ApiError> {
        self.send(request)
            .await?
            .json()
            .await
            .map_err(|e| ApiError::Decode(e.without_url().to_string()))
    }

    async fn post<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ApiError> {
        self.json(self.request(reqwest::Method::POST, path).json(body))
            .await
    }

    pub async fn enroll(
        &self,
        request: &GatewayEnrollRequest,
    ) -> Result<GatewayEnrollResponse, ApiError> {
        self.post(routes::GATEWAY_ENROLL, request).await
    }

    pub async fn config(&self) -> Result<GatewayConfig, ApiError> {
        self.json(self.request(reqwest::Method::GET, routes::GATEWAY_CONFIG))
            .await
    }

    pub async fn authorize(
        &self,
        request: &GatewaySessionRequest,
    ) -> Result<GatewaySessionGrant, ApiError> {
        self.post(routes::GATEWAY_SESSIONS, request).await
    }

    pub async fn chunk(
        &self,
        session: &str,
        seq: u64,
        data: Vec<u8>,
        chain: &str,
    ) -> Result<RecordingChunkAck, ApiError> {
        let path = routes::GATEWAY_SESSION_CHUNK
            .replace("{id}", segment(session)?)
            .replace("{seq}", &seq.to_string());
        self.json(
            self.request(reqwest::Method::PUT, &path)
                .header(CHAIN_HEADER, chain)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(data),
        )
        .await
    }

    pub async fn end(&self, session: &str, end: &GatewaySessionEnd) -> Result<(), ApiError> {
        let path = routes::GATEWAY_SESSION_END.replace("{id}", segment(session)?);
        self.send(self.request(reqwest::Method::POST, &path).json(end))
            .await
            .map(|_| ())
    }

    pub async fn event(&self, session: &str, event: &GatewaySessionEvent) -> Result<(), ApiError> {
        let path = routes::GATEWAY_SESSION_EVENTS.replace("{id}", segment(session)?);
        self.send(self.request(reqwest::Method::POST, &path).json(event))
            .await
            .map(|_| ())
    }

    pub async fn heartbeat(
        &self,
        heartbeat: &GatewayHeartbeat,
    ) -> Result<GatewayHeartbeatReply, ApiError> {
        self.post(routes::GATEWAY_HEARTBEAT, heartbeat).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_only_to_loopback_and_only_when_asked() {
        assert!(Api::new("http://127.0.0.1:9", None, false).is_err());
        assert!(Api::new("http://team.example", None, true).is_err());
        assert!(Api::new("http://127.0.0.1:9", None, true).is_ok());
        assert!(Api::new("http://[::1]:9", None, true).is_ok());
        assert!(Api::new("https://team.example/base/", None, false).is_ok());
        for bad in [
            "ftp://x",
            "https://user:pw@team.example",
            "https://team.example/?x=1",
            "team.example",
        ] {
            assert!(Api::new(bad, None, false).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_token_stays_out_of_debug_and_errors() {
        let api = Api::new("http://127.0.0.1:9", None, true)
            .unwrap()
            .with_token("jtg_secret_123");
        assert!(!format!("{api:?}").contains("jtg_secret_123"));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = rt.block_on(api.config()).unwrap_err();
        assert!(matches!(error, ApiError::Unreachable(_)), "{error}");
        assert!(error.is_temporary());
        assert!(!error.to_string().contains("jtg_secret_123"));
    }

    #[test]
    fn ids_in_paths_are_plain() {
        assert!(segment("0193b3c2-77aa_x").is_ok());
        for bad in ["", "../x", "a/b", "a?b", "a b"] {
            assert!(segment(bad).is_err(), "{bad}");
        }
    }
}
