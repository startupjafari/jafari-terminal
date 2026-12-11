//! The agent's only network activity: HTTPS requests **to** the Team Server
//! (TD-012). hyper 1 over rustls, as in the rest of the repository
//! (ADR-0025); no OpenSSL, no listening socket, no redirects followed.
//!
//! The bearer token is sent in a header marked sensitive and never appears
//! in an error or a log line.

use std::fmt;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{self, HeaderValue};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use jafari_team_proto::{
    AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AgentReport, ApiError, routes,
};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

const USER_AGENT: &str = concat!("jafari-team-agent/", env!("CARGO_PKG_VERSION"));
const TIMEOUT: Duration = Duration::from_secs(30);
/// A bundle with a very large revocation list still fits.
const RESPONSE_MAX: usize = 48 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum HttpError {
    #[error("{0}")]
    Config(String),
    #[error("cannot reach the Team Server at {authority}: {reason}")]
    Connect { authority: String, reason: String },
    #[error("TLS with the Team Server failed: {0}")]
    Tls(String),
    #[error("no answer from the Team Server within {} s", TIMEOUT.as_secs())]
    Timeout,
    #[error("request to the Team Server failed: {0}")]
    Transport(String),
    #[error("the Team Server answered {status} {code}: {message}")]
    Api {
        status: u16,
        code: String,
        message: String,
    },
    #[error("unexpected answer from the Team Server: {0}")]
    Decode(String),
}

impl HttpError {
    /// The Team Server no longer knows this agent's token.
    pub fn is_unauthorized(&self) -> bool {
        matches!(
            self,
            Self::Api {
                status: 401 | 403,
                ..
            }
        )
    }
}

/// `https://host[:port][/base]` of the Team Server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerUrl {
    pub https: bool,
    pub host: String,
    pub port: u16,
    /// Path prefix without a trailing slash (empty for none).
    pub base: String,
}

impl ServerUrl {
    pub fn parse(url: &str) -> Result<Self, HttpError> {
        let bad =
            |why: &str| HttpError::Config(format!("invalid Team Server address {url:?}: {why}"));
        let (https, rest) = if let Some(rest) = url.strip_prefix("https://") {
            (true, rest)
        } else if let Some(rest) = url.strip_prefix("http://") {
            (false, rest)
        } else {
            return Err(bad("it must start with https://"));
        };
        if rest.contains(['?', '#', '@'])
            || rest.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(bad("it must be only scheme, host, port and path"));
        }
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, ""),
        };
        let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
            let (host, after) = v6.split_once(']').ok_or_else(|| bad("unclosed ["))?;
            (host, after.strip_prefix(':'))
        } else {
            match authority.rsplit_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (authority, None),
            }
        };
        if host.is_empty() {
            return Err(bad("no host"));
        }
        let port = match port {
            Some(p) => p.parse().map_err(|_| bad("bad port"))?,
            None if https => 443,
            None => 80,
        };
        Ok(Self {
            https,
            host: host.to_owned(),
            port,
            base: path.trim_end_matches('/').to_owned(),
        })
    }

    pub fn is_loopback(&self) -> bool {
        self.host == "localhost" || self.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    }

    /// `host:port` for the `Host` header and messages.
    pub fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

/// How the Team Server's certificate is verified.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trust<'a> {
    /// The operating system's root certificates.
    System,
    /// Only the CA certificates in this PEM file (a pinned private CA).
    Pinned(&'a Path),
}

fn tls_config(trust: &Trust<'_>) -> Result<ClientConfig, HttpError> {
    let mut roots = RootCertStore::empty();
    match trust {
        Trust::Pinned(path) => {
            let certs = CertificateDer::pem_file_iter(path)
                .and_then(Iterator::collect::<Result<Vec<_>, _>>)
                .map_err(|e| {
                    HttpError::Config(format!("cannot read CA file {}: {e}", path.display()))
                })?;
            let (added, _) = roots.add_parsable_certificates(certs);
            if added == 0 {
                return Err(HttpError::Config(format!(
                    "CA file {} has no usable certificate",
                    path.display()
                )));
            }
        }
        Trust::System => {
            let found = rustls_native_certs::load_native_certs();
            let (added, _) = roots.add_parsable_certificates(found.certs);
            if added == 0 {
                return Err(HttpError::Config(
                    "this server has no root certificates (install ca-certificates, or give the \
                     Team Server's CA with --ca-file)"
                        .into(),
                ));
            }
        }
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| HttpError::Tls(e.to_string()))?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Blocking client for one Team Server.
pub struct TeamClient {
    url: ServerUrl,
    tls: Option<Arc<ClientConfig>>,
    token: Option<HeaderValue>,
    runtime: tokio::runtime::Runtime,
}

impl fmt::Debug for TeamClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TeamClient")
            .field("url", &self.url)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .finish_non_exhaustive()
    }
}

impl TeamClient {
    /// `insecure_http` permits `http://`, and only to a loopback address.
    pub fn new(url: &str, trust: &Trust<'_>, insecure_http: bool) -> Result<Self, HttpError> {
        let url = ServerUrl::parse(url)?;
        let tls = if url.https {
            Some(Arc::new(tls_config(trust)?))
        } else if !insecure_http {
            return Err(HttpError::Config(
                "the Team Server address must be https:// (plain http is for local tests: \
                 --insecure-http with a loopback address)"
                    .into(),
            ));
        } else if !url.is_loopback() {
            return Err(HttpError::Config(
                "--insecure-http is allowed only for a loopback address (127.0.0.1, ::1, localhost)"
                    .into(),
            ));
        } else {
            None
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(|e| HttpError::Config(format!("cannot start the I/O runtime: {e}")))?;
        Ok(Self {
            url,
            tls,
            token: None,
            runtime,
        })
    }

    /// Sets the agent token sent with every request after enrolment.
    pub fn with_token(mut self, token: &str) -> Result<Self, HttpError> {
        let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
            HttpError::Config("the stored agent token is not a valid header value".into())
        })?;
        value.set_sensitive(true);
        self.token = Some(value);
        Ok(self)
    }

    pub fn url(&self) -> &ServerUrl {
        &self.url
    }

    fn request(
        &self,
        method: Method,
        path: &str,
        json: Option<Vec<u8>>,
    ) -> Result<Response, HttpError> {
        let uri = format!("{}{path}", self.url.base);
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, self.url.authority())
            .header(header::USER_AGENT, USER_AGENT)
            .header(header::ACCEPT, "application/json")
            .header(header::CONNECTION, "close");
        if let Some(token) = &self.token {
            builder = builder.header(header::AUTHORIZATION, token.clone());
        }
        if json.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let request = builder
            .body(Full::new(Bytes::from(json.unwrap_or_default())))
            .map_err(|e| HttpError::Transport(e.to_string()))?;
        self.runtime.block_on(async {
            tokio::time::timeout(TIMEOUT, self.send(request))
                .await
                .map_err(|_| HttpError::Timeout)?
        })
    }

    async fn send(&self, request: Request<Full<Bytes>>) -> Result<Response, HttpError> {
        let authority = self.url.authority();
        let tcp = TcpStream::connect((self.url.host.as_str(), self.url.port))
            .await
            .map_err(|e| HttpError::Connect {
                authority: authority.clone(),
                reason: e.to_string(),
            })?;
        let _ = tcp.set_nodelay(true);
        match &self.tls {
            Some(config) => {
                let name = ServerName::try_from(self.url.host.clone())
                    .map_err(|e| HttpError::Tls(e.to_string()))?;
                let stream = tokio_rustls::TlsConnector::from(config.clone())
                    .connect(name, tcp)
                    .await
                    .map_err(|e| HttpError::Tls(e.to_string()))?;
                exchange(stream, request).await
            }
            None => exchange(tcp, request).await,
        }
    }

    fn json<T: serde::de::DeserializeOwned>(response: &Response) -> Result<T, HttpError> {
        serde_json::from_slice(&response.body).map_err(|e| HttpError::Decode(e.to_string()))
    }

    fn expect_success(response: Response) -> Result<Response, HttpError> {
        if (200..300).contains(&response.status) {
            return Ok(response);
        }
        let api: Option<ApiError> = serde_json::from_slice(&response.body).ok();
        let (code, message) = api.map_or_else(
            || (String::new(), "no error details".to_owned()),
            |e| (e.code, e.message.chars().take(300).collect()),
        );
        Err(HttpError::Api {
            status: response.status,
            code,
            message,
        })
    }

    /// `POST /api/v1/agent/enroll` with the one-time enrolment token.
    pub fn enroll(&self, request: &AgentEnrollRequest) -> Result<AgentEnrollResponse, HttpError> {
        let body = serde_json::to_vec(request).map_err(|e| HttpError::Decode(e.to_string()))?;
        let response = self.request(Method::POST, routes::AGENT_ENROLL, Some(body))?;
        Self::json(&Self::expect_success(response)?)
    }

    /// `GET /api/v1/agent/bundle`; `None` when the Team Server answers 304
    /// (both versions are current).
    pub fn bundle(
        &self,
        config_version: u64,
        krl_version: u64,
    ) -> Result<Option<AgentBundle>, HttpError> {
        let path = format!(
            "{}?configVersion={config_version}&krlVersion={krl_version}",
            routes::AGENT_BUNDLE
        );
        let response = self.request(Method::GET, &path, None)?;
        if response.status == 304 {
            return Ok(None);
        }
        Self::json(&Self::expect_success(response)?).map(Some)
    }

    /// `POST /api/v1/agent/events`: events and the agent's status.
    pub fn report(&self, report: &AgentReport) -> Result<(), HttpError> {
        let body = serde_json::to_vec(report).map_err(|e| HttpError::Decode(e.to_string()))?;
        let response = self.request(Method::POST, routes::AGENT_EVENTS, Some(body))?;
        Self::expect_success(response).map(|_| ())
    }
}

async fn exchange<I>(io: I, request: Request<Full<Bytes>>) -> Result<Response, HttpError>
where
    I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let transport = |e: hyper::Error| HttpError::Transport(e.to_string());
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(io))
        .await
        .map_err(transport)?;
    let driver = tokio::spawn(connection);
    let response = sender.send_request(request).await.map_err(transport)?;
    let status = response.status().as_u16();
    let body = Limited::new(response.into_body(), RESPONSE_MAX)
        .collect()
        .await
        .map_err(|e| HttpError::Transport(e.to_string()))?
        .to_bytes()
        .to_vec();
    driver.abort();
    Ok(Response { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_urls() {
        let u = ServerUrl::parse("https://team.acme.internal").unwrap();
        assert_eq!(
            (u.https, u.host.as_str(), u.port, u.base.as_str()),
            (true, "team.acme.internal", 443, "")
        );
        let u = ServerUrl::parse("https://team.acme.internal:8443/teams/").unwrap();
        assert_eq!((u.port, u.base.as_str()), (8443, "/teams"));
        assert_eq!(u.authority(), "team.acme.internal:8443");
        let u = ServerUrl::parse("http://[::1]:9000").unwrap();
        assert_eq!((u.https, u.host.as_str(), u.port), (false, "::1", 9000));
        assert!(u.is_loopback());
        assert_eq!(u.authority(), "[::1]:9000");
        assert!(
            ServerUrl::parse("http://127.0.0.1:1")
                .unwrap()
                .is_loopback()
        );
        assert!(ServerUrl::parse("http://localhost").unwrap().is_loopback());
        assert!(!ServerUrl::parse("http://10.0.0.5").unwrap().is_loopback());
        for bad in [
            "team.acme.internal",
            "ftp://x",
            "https://",
            "https://user:pw@host",
            "https://host/path?x=1",
            "https://host:port",
            "https://ho st",
            "https://[::1",
        ] {
            assert!(ServerUrl::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn plain_http_only_to_loopback_and_only_when_asked() {
        let no_https = TeamClient::new("http://127.0.0.1:9", &Trust::System, false).unwrap_err();
        assert!(no_https.to_string().contains("https://"));
        let remote =
            TeamClient::new("http://team.acme.internal", &Trust::System, true).unwrap_err();
        assert!(remote.to_string().contains("loopback"));
        assert!(TeamClient::new("http://127.0.0.1:9", &Trust::System, true).is_ok());
        assert!(TeamClient::new("http://[::1]:9", &Trust::System, true).is_ok());
    }

    #[test]
    fn the_token_is_not_in_debug_output_and_a_bad_ca_file_is_an_error() {
        let client = TeamClient::new("http://127.0.0.1:9", &Trust::System, true)
            .unwrap()
            .with_token("agent-secret-123")
            .unwrap();
        assert!(!format!("{client:?}").contains("agent-secret-123"));
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("ca.pem");
        std::fs::write(&empty, "not a certificate").unwrap();
        assert!(TeamClient::new("https://team.example", &Trust::Pinned(&empty), false).is_err());
        let missing = dir.path().join("missing.pem");
        assert!(TeamClient::new("https://team.example", &Trust::Pinned(&missing), false).is_err());
    }

    #[test]
    fn an_unreachable_server_is_an_error_without_the_token() {
        // Port 9 (discard) on loopback: nothing listens.
        let client = TeamClient::new("http://127.0.0.1:9", &Trust::System, true)
            .unwrap()
            .with_token("agent-secret-123")
            .unwrap();
        let error = client.bundle(0, 0).unwrap_err();
        assert!(matches!(error, HttpError::Connect { .. }), "{error}");
        assert!(!error.to_string().contains("agent-secret-123"));
    }
}
