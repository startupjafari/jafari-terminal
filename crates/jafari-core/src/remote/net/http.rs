//! HTTP / API client (ТЗ §11): the request a user builds, its checks, and
//! sending it from **this computer** — hyper over a TCP connection of our
//! own, so every stage (DNS, TCP, TLS, waiting, download) is timed and the
//! TLS session is described. Sending from the server is in [`super::curl`].
//!
//! Secrets of a request (bearer token, Basic password, proxy password, key
//! passphrase, headers marked secret) never go to the history, an export
//! (unless asked) or a log; saved requests keep them in the secret store.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use ts_rs::TS;
use url::Url;

use super::local::io_failure;
use super::tls::{self, TlsReport};
use super::{NetFailure, NetSource, base64_encode, ms};
use crate::{CoreError, CoreResult};

/// Body bytes kept for display.
pub const BODY_KEEP: usize = 2 * 1024 * 1024;
/// Bytes read at most (the size is reported, the rest is not downloaded).
const BODY_READ_MAX: u64 = 256 * 1024 * 1024;
/// Request body accepted (files of a multipart form included).
pub const REQUEST_BODY_MAX: usize = 32 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;
pub const USER_AGENT: &str = concat!("JafariTerminal/", env!("CARGO_PKG_VERSION"));

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "UPPERCASE")]
#[ts(export)]
pub enum HttpMethod {
    #[default]
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
    Options,
}

impl HttpMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
            Self::Head => "HEAD",
            Self::Options => "OPTIONS",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s.to_ascii_uppercase().as_str() {
            "GET" => Self::Get,
            "POST" => Self::Post,
            "PUT" => Self::Put,
            "PATCH" => Self::Patch,
            "DELETE" => Self::Delete,
            "HEAD" => Self::Head,
            "OPTIONS" => Self::Options,
            _ => return None,
        })
    }
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HttpHeader {
    pub name: String,
    pub value: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Kept in the secret store, masked in the history and exports.
    #[serde(default)]
    pub secret: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum BodyKind {
    #[default]
    None,
    Json,
    /// XML and SOAP (the content type tells them apart).
    Xml,
    Text,
    /// `application/x-www-form-urlencoded`.
    Form,
    /// `multipart/form-data`, with files.
    Multipart,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FormField {
    pub name: String,
    /// The text, or for a file the absolute path on the machine that sends.
    pub value: String,
    #[serde(default)]
    pub file: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct HttpBody {
    pub kind: BodyKind,
    pub text: String,
    /// Overrides the kind's content type (`application/soap+xml` …).
    pub content_type: Option<String>,
    pub fields: Vec<FormField>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum AuthKind {
    #[default]
    None,
    Bearer,
    Basic,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct HttpAuth {
    pub kind: AuthKind,
    /// Secret.
    pub token: String,
    pub username: String,
    /// Secret.
    pub password: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct HttpProxy {
    /// `http://host:port` (from the server also `https://`, `socks5://`, `socks5h://`).
    pub url: String,
    pub username: String,
    /// Secret.
    pub password: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct HttpSpec {
    pub method: HttpMethod,
    pub url: String,
    pub headers: Vec<HttpHeader>,
    pub body: HttpBody,
    pub auth: HttpAuth,
    pub timeout_ms: u32,
    pub follow_redirects: bool,
    /// Off only on explicit request; the response still says what was wrong.
    pub verify_tls: bool,
    /// Client certificate and key (PEM), paths on the machine that sends.
    pub client_cert: Option<String>,
    pub client_key: Option<String>,
    /// Secret; for an encrypted key (sending from the server only).
    pub key_passphrase: String,
    pub proxy: Option<HttpProxy>,
}

impl Default for HttpSpec {
    fn default() -> Self {
        Self {
            method: HttpMethod::Get,
            url: String::new(),
            headers: Vec::new(),
            body: HttpBody::default(),
            auth: HttpAuth::default(),
            timeout_ms: 30_000,
            follow_redirects: true,
            verify_tls: true,
            client_cert: None,
            client_key: None,
            key_passphrase: String::new(),
            proxy: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HttpSendRequest {
    pub source: NetSource,
    pub session_id: Option<String>,
    pub spec: HttpSpec,
    /// A saved request: its stored secrets fill what the form left empty.
    pub saved_id: Option<String>,
    #[serde(default)]
    pub record_history: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NameValue {
    pub name: String,
    pub value: String,
}

/// Time spent in each stage, milliseconds (the last hop of a redirect chain).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HttpTimings {
    pub dns_ms: Option<f64>,
    pub connect_ms: Option<f64>,
    pub tls_ms: Option<f64>,
    /// From the request sent to the first byte of the answer.
    pub wait_ms: Option<f64>,
    pub download_ms: Option<f64>,
    /// The whole exchange, redirects included.
    pub total_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HttpResponse {
    /// No response: why (DNS, refused, timeout, TLS, proxy …).
    pub failure: Option<NetFailure>,
    pub status: Option<u16>,
    pub reason: Option<String>,
    pub http_version: Option<String>,
    pub headers: Vec<NameValue>,
    /// UTF-8 text of the body (the first [`BODY_KEEP`] bytes).
    pub body: String,
    /// Not text: shown by size only.
    pub body_binary: bool,
    pub body_truncated: bool,
    /// Bytes received.
    #[ts(type = "number")]
    pub body_bytes: u64,
    pub content_type: Option<String>,
    pub timings: HttpTimings,
    pub remote_address: Option<String>,
    pub tls: Option<TlsReport>,
    /// Addresses redirected through, in order.
    pub redirects: Vec<String>,
    pub effective_url: String,
    /// How the connection was set up, step by step (no secrets).
    pub log: Vec<String>,
    /// The utility (`curl`) or `hyper`.
    pub engine: String,
}

// ---- validation ------------------------------------------------------------------------

fn bad(field: &str, why: &str) -> CoreError {
    CoreError::invalid(field.to_owned(), why.to_owned())
}

/// A header name: RFC 9110 token characters.
fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn no_breaks(s: &str) -> bool {
    !s.contains(['\r', '\n', '\0'])
}

/// The URL: http(s), a host, no login inside (Basic auth is the place for
/// it), no line breaks.
pub fn parse_url(raw: &str) -> CoreResult<Url> {
    let t = raw.trim();
    if t.is_empty() {
        return Err(bad("url", "is empty"));
    }
    if t.len() > 16 * 1024 || !no_breaks(t) || t.contains(' ') {
        return Err(bad("url", "contains spaces or line breaks"));
    }
    let with_scheme = if t.contains("://") {
        t.to_owned()
    } else {
        format!("http://{t}")
    };
    let u = Url::parse(&with_scheme).map_err(|e| bad("url", &e.to_string()))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err(bad("url", "only http:// and https://"));
    }
    if u.host_str().is_none_or(str::is_empty) {
        return Err(bad("url", "has no host"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(bad(
            "url",
            "a login inside the address is not sent: use Basic authentication",
        ));
    }
    Ok(u)
}

/// Everything checked before anything is sent.
pub fn validate(spec: &HttpSpec) -> CoreResult<Url> {
    let url = parse_url(&spec.url)?;
    if !(1_000..=120_000).contains(&spec.timeout_ms) {
        return Err(bad("timeoutMs", "must be 1–120 s"));
    }
    if spec.headers.len() > 100 {
        return Err(bad("headers", "at most 100 headers"));
    }
    for h in spec.headers.iter().filter(|h| h.enabled) {
        if !is_token(h.name.trim()) {
            return Err(bad("headers", &format!("bad header name {:?}", h.name)));
        }
        if !no_breaks(&h.value) || h.value.len() > 64 * 1024 {
            return Err(bad("headers", &format!("bad value of {}", h.name)));
        }
    }
    if spec.body.text.len() > REQUEST_BODY_MAX {
        return Err(bad("body", "is larger than 32 MiB"));
    }
    if let Some(ct) = &spec.body.content_type
        && (!no_breaks(ct) || ct.len() > 512)
    {
        return Err(bad("contentType", "contains line breaks"));
    }
    for f in spec.body.fields.iter().filter(|f| f.enabled) {
        if f.name.is_empty() || !no_breaks(&f.name) || !no_breaks(&f.value) && f.file {
            return Err(bad("fields", "every field needs a name; no line breaks"));
        }
        if f.file && spec.body.kind == BodyKind::Multipart && !is_absolute(&f.value) {
            return Err(bad("fields", "a file field needs an absolute path"));
        }
    }
    let a = &spec.auth;
    if !no_breaks(&a.token) || !no_breaks(&a.username) || !no_breaks(&a.password) {
        return Err(bad("auth", "contains line breaks"));
    }
    if a.kind == AuthKind::Basic && a.username.contains(':') {
        return Err(bad("auth", "a Basic user name cannot contain ':'"));
    }
    match (&spec.client_cert, &spec.client_key) {
        (Some(c), Some(k)) => {
            if !is_absolute(c) || !is_absolute(k) || !no_breaks(c) || !no_breaks(k) {
                return Err(bad("clientCert", "absolute paths to the PEM files"));
            }
        }
        (None, None) => {}
        _ => return Err(bad("clientCert", "both the certificate and its key")),
    }
    if !no_breaks(&spec.key_passphrase) {
        return Err(bad("keyPassphrase", "contains line breaks"));
    }
    if let Some(p) = &spec.proxy {
        let u = Url::parse(p.url.trim()).map_err(|e| bad("proxy", &e.to_string()))?;
        if !matches!(u.scheme(), "http" | "https" | "socks5" | "socks5h") || u.host_str().is_none()
        {
            return Err(bad(
                "proxy",
                "http://, https://, socks5:// or socks5h:// with a host",
            ));
        }
        if !u.username().is_empty() || u.password().is_some() {
            return Err(bad("proxy", "put the proxy login in its own fields"));
        }
        if !no_breaks(&p.username) || !no_breaks(&p.password) || p.username.contains(':') {
            return Err(bad("proxy", "bad proxy login"));
        }
    }
    Ok(url)
}

fn is_absolute(p: &str) -> bool {
    // A POSIX path (server, macOS, Linux) or a Windows one (this computer).
    p.starts_with('/') || std::path::Path::new(p).is_absolute()
}

// ---- request body --------------------------------------------------------------------------

/// The body bytes and their content type. `read_file` loads a multipart
/// file (local only; the server's curl reads its own).
pub(crate) fn build_body(body: &HttpBody) -> Result<(Vec<u8>, Option<String>), NetFailure> {
    let ct = |default: &str| {
        Some(
            body.content_type
                .clone()
                .unwrap_or_else(|| default.to_owned()),
        )
    };
    Ok(match body.kind {
        BodyKind::None => (Vec::new(), body.content_type.clone()),
        BodyKind::Json => (body.text.clone().into_bytes(), ct("application/json")),
        BodyKind::Xml => (body.text.clone().into_bytes(), ct("application/xml")),
        BodyKind::Text => (
            body.text.clone().into_bytes(),
            ct("text/plain; charset=utf-8"),
        ),
        BodyKind::Form => {
            let mut s = url::form_urlencoded::Serializer::new(String::new());
            for f in body.fields.iter().filter(|f| f.enabled) {
                s.append_pair(&f.name, &f.value);
            }
            (
                s.finish().into_bytes(),
                ct("application/x-www-form-urlencoded"),
            )
        }
        BodyKind::Multipart => {
            let boundary = format!("----JafariTerminal{}", uuid::Uuid::new_v4().simple());
            let mut out: Vec<u8> = Vec::new();
            let quote = |s: &str| s.replace('"', "%22");
            for f in body.fields.iter().filter(|f| f.enabled) {
                out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                if f.file {
                    let path = std::path::Path::new(&f.value);
                    let meta = std::fs::metadata(path)
                        .map_err(|e| NetFailure::new("io", format!("{}: {e}", f.value)))?;
                    if meta.len() > REQUEST_BODY_MAX as u64 {
                        return Err(NetFailure::new(
                            "io",
                            format!("{}: larger than 32 MiB", f.value),
                        ));
                    }
                    let data = std::fs::read(path)
                        .map_err(|e| NetFailure::new("io", format!("{}: {e}", f.value)))?;
                    let file_name = path
                        .file_name()
                        .map_or_else(|| "file".to_owned(), |n| n.to_string_lossy().into_owned());
                    out.extend_from_slice(
                        format!(
                            "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",
                            quote(&f.name),
                            quote(&file_name)
                        )
                        .as_bytes(),
                    );
                    out.extend_from_slice(&data);
                } else {
                    out.extend_from_slice(
                        format!(
                            "Content-Disposition: form-data; name=\"{}\"\r\n\r\n",
                            quote(&f.name)
                        )
                        .as_bytes(),
                    );
                    out.extend_from_slice(f.value.as_bytes());
                }
                out.extend_from_slice(b"\r\n");
                if out.len() > REQUEST_BODY_MAX {
                    return Err(NetFailure::new("io", "the form is larger than 32 MiB"));
                }
            }
            out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
            (
                out,
                Some(format!("multipart/form-data; boundary={boundary}")),
            )
        }
    })
}

/// The `Authorization` header value, if any.
pub(crate) fn authorization(auth: &HttpAuth) -> Option<String> {
    match auth.kind {
        AuthKind::None => None,
        AuthKind::Bearer if !auth.token.is_empty() => Some(format!("Bearer {}", auth.token)),
        AuthKind::Bearer => None,
        AuthKind::Basic => Some(format!(
            "Basic {}",
            base64_encode(format!("{}:{}", auth.username, auth.password).as_bytes())
        )),
    }
}

fn has_header(spec: &HttpSpec, name: &str) -> bool {
    spec.headers
        .iter()
        .any(|h| h.enabled && h.name.trim().eq_ignore_ascii_case(name))
}

// ---- local send ----------------------------------------------------------------------------

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

struct Hop {
    status: u16,
    location: Option<String>,
}

/// Sends `spec` (validated) from this computer.
pub async fn send_local(spec: &HttpSpec) -> HttpResponse {
    let mut resp = HttpResponse {
        engine: "hyper".to_owned(),
        effective_url: spec.url.clone(),
        ..HttpResponse::default()
    };
    let started = Instant::now();
    let deadline = Duration::from_millis(u64::from(spec.timeout_ms));
    let r = tokio::time::timeout(deadline, exchange_all(spec, &mut resp)).await;
    resp.timings.total_ms = Some(ms(started.elapsed()));
    match r {
        Ok(Ok(())) => {}
        Ok(Err(f)) => resp.failure = Some(f),
        Err(_) => {
            resp.failure = Some(NetFailure::new(
                "timeout",
                format!("no complete answer within {} s", deadline.as_secs()),
            ));
        }
    }
    resp
}

async fn exchange_all(spec: &HttpSpec, resp: &mut HttpResponse) -> Result<(), NetFailure> {
    let mut url = parse_url(&spec.url).map_err(|e| NetFailure::new("failed", e.to_string()))?;
    let (mut body, content_type) = build_body(&spec.body)?;
    let mut method = spec.method;
    let first_host = url.host_str().map(str::to_owned);
    for _ in 0..=MAX_REDIRECTS {
        resp.effective_url = url.to_string();
        // Credentials only to the host they were given for.
        let same_host = url.host_str().map(str::to_owned) == first_host;
        let hop = exchange(
            spec,
            &url,
            method,
            &body,
            content_type.as_deref(),
            same_host,
            resp,
        )
        .await?;
        let Some(loc) = hop
            .location
            .filter(|_| spec.follow_redirects && matches!(hop.status, 301 | 302 | 303 | 307 | 308))
        else {
            return Ok(());
        };
        let next = url
            .join(&loc)
            .map_err(|e| NetFailure::new("protocol", format!("bad redirect {loc:?}: {e}")))?;
        if !matches!(next.scheme(), "http" | "https") {
            return Err(NetFailure::new(
                "protocol",
                format!("redirect to {next} is not followed"),
            ));
        }
        resp.redirects.push(next.to_string());
        resp.log.push(format!("→ {} {next}", hop.status));
        if hop.status == 303 || (matches!(hop.status, 301 | 302) && method == HttpMethod::Post) {
            method = HttpMethod::Get;
            body.clear();
        }
        url = next;
    }
    Err(NetFailure::new("protocol", "more than 10 redirects"))
}

/// Host and port to connect to: the proxy's, or the URL's.
fn connect_target(spec: &HttpSpec, url: &Url) -> Result<(String, u16, bool), NetFailure> {
    if let Some(p) = &spec.proxy {
        let pu = Url::parse(p.url.trim()).map_err(|e| NetFailure::new("proxy", e.to_string()))?;
        if pu.scheme() != "http" {
            return Err(NetFailure::new(
                "proxy",
                "from this computer only http:// proxies are supported (send from the server for https/socks5)",
            ));
        }
        let host = pu
            .host_str()
            .ok_or_else(|| NetFailure::new("proxy", "proxy has no host"))?
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        return Ok((host, pu.port_or_known_default().unwrap_or(8080), true));
    }
    let host = url
        .host_str()
        .ok_or_else(|| NetFailure::new("failed", "URL has no host"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    Ok((host, url.port_or_known_default().unwrap_or(80), false))
}

fn proxy_auth(spec: &HttpSpec) -> Option<String> {
    let p = spec.proxy.as_ref()?;
    (!p.username.is_empty()).then(|| {
        format!(
            "Basic {}",
            base64_encode(format!("{}:{}", p.username, p.password).as_bytes())
        )
    })
}

#[allow(clippy::too_many_lines)]
async fn exchange(
    spec: &HttpSpec,
    url: &Url,
    method: HttpMethod,
    body: &[u8],
    content_type: Option<&str>,
    send_credentials: bool,
    resp: &mut HttpResponse,
) -> Result<Hop, NetFailure> {
    let https = url.scheme() == "https";
    let (host, port, via_proxy) = connect_target(spec, url)?;
    resp.timings = HttpTimings {
        total_ms: resp.timings.total_ms,
        ..HttpTimings::default()
    };

    // DNS.
    let t = Instant::now();
    let addrs: Vec<SocketAddr> = if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|e| NetFailure::new("dns", format!("{host}: {e}")))?
            .collect()
    };
    if addrs.is_empty() {
        return Err(NetFailure::new("dns", format!("{host}: no addresses")));
    }
    resp.timings.dns_ms = Some(ms(t.elapsed()));
    resp.log.push(format!(
        "DNS {host} → {}",
        addrs
            .iter()
            .map(|a| a.ip().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ));

    // TCP.
    let t = Instant::now();
    let mut last_err = None;
    let mut tcp = None;
    for a in &addrs {
        match TcpStream::connect(a).await {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => {
                resp.log.push(format!("TCP {a}: {e}"));
                last_err = Some(e);
            }
        }
    }
    let Some(mut tcp) = tcp else {
        let e = last_err.unwrap_or_else(|| std::io::Error::other("no address"));
        let mut f = io_failure(&e);
        if via_proxy {
            f = NetFailure::new("proxy", format!("proxy {host}:{port}: {e}"));
        }
        return Err(f);
    };
    let _ = tcp.set_nodelay(true);
    resp.timings.connect_ms = Some(ms(t.elapsed()));
    let peer = tcp.peer_addr().ok().map(|a| a.to_string());
    resp.log.push(format!(
        "TCP connected to {}{}",
        peer.as_deref().unwrap_or("?"),
        if via_proxy { " (proxy)" } else { "" }
    ));
    resp.remote_address = peer;

    let target_host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    let target_port = url.port_or_known_default().unwrap_or(443);

    // An HTTPS request through an HTTP proxy: a CONNECT tunnel first.
    if via_proxy && https {
        let authority = if target_host.contains(':') {
            format!("[{target_host}]:{target_port}")
        } else {
            format!("{target_host}:{target_port}")
        };
        let mut req = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
        if let Some(a) = proxy_auth(spec) {
            req.push_str(&format!("Proxy-Authorization: {a}\r\n"));
        }
        req.push_str("\r\n");
        tcp.write_all(req.as_bytes())
            .await
            .map_err(|e| NetFailure::new("proxy", e.to_string()))?;
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            let n = tcp
                .read(&mut byte)
                .await
                .map_err(|e| NetFailure::new("proxy", e.to_string()))?;
            if n == 0 || head.len() > 16 * 1024 {
                return Err(NetFailure::new(
                    "proxy",
                    "the proxy closed the tunnel request",
                ));
            }
            head.push(byte[0]);
        }
        let first = String::from_utf8_lossy(&head);
        let status_line = first.lines().next().unwrap_or("").to_owned();
        if status_line.split_whitespace().nth(1) != Some("200") {
            return Err(NetFailure::new(
                "proxy",
                format!("the proxy refused the tunnel: {status_line}"),
            ));
        }
        resp.log
            .push(format!("Proxy tunnel to {authority}: {status_line}"));
    }

    // TLS.
    let stream: Box<dyn Io> = if https {
        let identity = match (&spec.client_cert, &spec.client_key) {
            (Some(c), Some(k)) => Some(tls::client_identity(c, k)?),
            _ => None,
        };
        let (cfg, recorder) = tls::client_config(!spec.verify_tls, &[b"http/1.1"], identity)?;
        let name = tls::server_name(&target_host)?;
        let mut report = TlsReport {
            host: target_host.clone(),
            port: target_port,
            server_name: target_host
                .parse::<std::net::IpAddr>()
                .is_err()
                .then(|| target_host.clone()),
            address: resp.remote_address.clone(),
            ..TlsReport::default()
        };
        let t = Instant::now();
        let r = tokio_rustls::TlsConnector::from(Arc::new(cfg))
            .connect(name, tcp)
            .await;
        resp.timings.tls_ms = Some(ms(t.elapsed()));
        report.handshake_ms = resp.timings.tls_ms;
        report.chain = recorder.chain();
        report.verify_error = recorder.error().map(|e| tls::describe(&e));
        match r {
            Ok(s) => {
                tls::negotiated(s.get_ref().1, &mut report);
                report.verified = report.verify_error.is_none();
                resp.log.push(format!(
                    "TLS {} {}{}",
                    report.protocol.as_deref().unwrap_or("?"),
                    report.cipher.as_deref().unwrap_or("?"),
                    match &report.verify_error {
                        None => ", certificate verified".to_owned(),
                        Some(e) => format!(", certificate NOT verified: {e}"),
                    }
                ));
                resp.tls = Some(report);
                Box::new(s)
            }
            Err(e) => {
                let msg = report.verify_error.clone().unwrap_or_else(|| e.to_string());
                resp.tls = Some(report);
                return Err(NetFailure::new("tls", msg));
            }
        }
    } else {
        Box::new(tcp)
    };

    // HTTP/1.1.
    let (mut sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(stream))
        .await
        .map_err(|e| NetFailure::new("protocol", e.to_string()))?;
    let driver = tokio::spawn(conn);
    let host_header = match url.port() {
        Some(p) => format!("{}:{p}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_owned(),
    };
    // Through a plain HTTP proxy the request line carries the whole URL.
    let uri = if via_proxy && !https {
        url.as_str().to_owned()
    } else {
        match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_owned(),
        }
    };
    let mut b = hyper::Request::builder()
        .method(method.as_str())
        .uri(uri)
        .header(hyper::header::HOST, host_header);
    if !has_header(spec, "user-agent") {
        b = b.header(hyper::header::USER_AGENT, USER_AGENT);
    }
    if !has_header(spec, "accept") {
        b = b.header(hyper::header::ACCEPT, "*/*");
    }
    if let Some(ct) = content_type
        && !body.is_empty()
        && !has_header(spec, "content-type")
    {
        b = b.header(hyper::header::CONTENT_TYPE, ct);
    }
    if send_credentials
        && let Some(a) = authorization(&spec.auth)
        && !has_header(spec, "authorization")
    {
        b = b.header(hyper::header::AUTHORIZATION, a);
    }
    if via_proxy
        && !https
        && let Some(a) = proxy_auth(spec)
    {
        b = b.header(hyper::header::PROXY_AUTHORIZATION, a);
    }
    for h in spec.headers.iter().filter(|h| h.enabled) {
        if h.secret && !send_credentials {
            continue;
        }
        let name = hyper::header::HeaderName::from_bytes(h.name.trim().as_bytes())
            .map_err(|e| NetFailure::new("failed", format!("{}: {e}", h.name)))?;
        let value = hyper::header::HeaderValue::from_bytes(h.value.as_bytes())
            .map_err(|e| NetFailure::new("failed", format!("{}: {e}", h.name)))?;
        b = b.header(name, value);
    }
    let req = b
        .body(Full::new(Bytes::copy_from_slice(body)))
        .map_err(|e| NetFailure::new("failed", e.to_string()))?;
    resp.log.push(format!(
        "{} {} ({} bytes sent)",
        method.as_str(),
        redact_url(url.as_str()),
        body.len()
    ));
    let t = Instant::now();
    let res = sender.send_request(req).await.map_err(|e| {
        let text = e.to_string();
        let code = if e.is_timeout() {
            "timeout"
        } else {
            "protocol"
        };
        NetFailure::new(code, text)
    })?;
    resp.timings.wait_ms = Some(ms(t.elapsed()));
    let status = res.status();
    resp.status = Some(status.as_u16());
    resp.reason = status.canonical_reason().map(str::to_owned);
    resp.http_version = Some(format!("{:?}", res.version()));
    resp.headers = res
        .headers()
        .iter()
        .map(|(k, v)| NameValue {
            name: k.as_str().to_owned(),
            value: String::from_utf8_lossy(v.as_bytes()).into_owned(),
        })
        .collect();
    resp.content_type = res
        .headers()
        .get(hyper::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let location = res
        .headers()
        .get(hyper::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    resp.log.push(format!(
        "← {} {}",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    ));

    // Body.
    let t = Instant::now();
    let mut kept: Vec<u8> = Vec::new();
    let mut total: u64 = 0;
    let mut truncated = false;
    let mut body_in = res.into_body();
    loop {
        match body_in.frame().await {
            Some(Ok(f)) => {
                if let Some(d) = f.data_ref() {
                    total += d.len() as u64;
                    let room = BODY_KEEP.saturating_sub(kept.len());
                    if d.len() > room {
                        truncated = true;
                    }
                    kept.extend_from_slice(&d[..d.len().min(room)]);
                    if total >= BODY_READ_MAX {
                        truncated = true;
                        resp.log.push("Body cut: larger than 256 MiB".to_owned());
                        break;
                    }
                }
            }
            Some(Err(e)) => {
                driver.abort();
                return Err(NetFailure::new("reset", format!("body: {e}")));
            }
            None => break,
        }
    }
    driver.abort();
    resp.timings.download_ms = Some(ms(t.elapsed()));
    resp.body_bytes = total;
    resp.body_truncated = truncated;
    set_body(resp, kept);
    Ok(Hop {
        status: status.as_u16(),
        location,
    })
}

/// Text when it is text (a body cut mid-character still is).
pub(crate) fn set_body(resp: &mut HttpResponse, bytes: Vec<u8>) {
    let text_like = match std::str::from_utf8(&bytes) {
        Ok(_) => true,
        // A multibyte character cut by the limit at the very end.
        Err(e) => e.error_len().is_none() && bytes.len() - e.valid_up_to() < 4,
    };
    if text_like && !bytes.contains(&0) {
        resp.body = String::from_utf8_lossy(&bytes).into_owned();
        resp.body_binary = false;
    } else {
        resp.body = String::new();
        resp.body_binary = true;
    }
}

/// The URL with the values of credential-looking query parameters masked
/// (history, logs).
pub fn redact_url(raw: &str) -> String {
    const SECRET_PARAMS: &[&str] = &[
        "token",
        "access_token",
        "refresh_token",
        "id_token",
        "api_key",
        "apikey",
        "key",
        "password",
        "passwd",
        "secret",
        "client_secret",
        "signature",
        "sig",
        "auth",
        "code",
    ];
    let Ok(mut u) = Url::parse(raw) else {
        return raw.to_owned();
    };
    if u.query().is_none() {
        return raw.to_owned();
    }
    let pairs: Vec<(String, String)> = u
        .query_pairs()
        .map(|(k, v)| {
            let masked = SECRET_PARAMS.contains(&k.to_ascii_lowercase().as_str())
                || k.to_ascii_lowercase().ends_with("_token")
                || k.to_ascii_lowercase().ends_with("password");
            (
                k.into_owned(),
                if masked {
                    "***".to_owned()
                } else {
                    v.into_owned()
                },
            )
        })
        .collect();
    if !pairs.iter().any(|(_, v)| v == "***") {
        return raw.to_owned();
    }
    u.query_pairs_mut().clear().extend_pairs(pairs);
    u.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    fn spec(url: &str) -> HttpSpec {
        HttpSpec {
            url: url.to_owned(),
            timeout_ms: 5_000,
            ..HttpSpec::default()
        }
    }

    #[test]
    fn urls_and_specs_are_checked() {
        assert!(parse_url("https://example.com/a?b=1").is_ok());
        assert_eq!(parse_url("example.com").unwrap().scheme(), "http");
        assert!(parse_url("ftp://x").is_err());
        assert!(parse_url("https://user:pw@example.com").is_err());
        assert!(parse_url("http://a\r\nHost: evil").is_err());
        assert!(parse_url("").is_err());
        let mut s = spec("http://x");
        s.headers.push(HttpHeader {
            name: "X-Ok".into(),
            value: "1".into(),
            enabled: true,
            secret: false,
        });
        assert!(validate(&s).is_ok());
        s.headers[0].value = "a\r\nInjected: 1".into();
        assert!(validate(&s).is_err());
        s.headers[0].value = "1".into();
        s.headers[0].name = "Bad Name".into();
        assert!(validate(&s).is_err());
        s.headers[0].enabled = false;
        assert!(validate(&s).is_ok(), "disabled headers are not checked");
        s.timeout_ms = 10;
        assert!(validate(&s).is_err());
        let mut s = spec("http://x");
        s.client_cert = Some("/a.pem".into());
        assert!(validate(&s).is_err(), "a key is needed too");
        s.client_key = Some("relative.pem".into());
        assert!(validate(&s).is_err());
        let mut s = spec("http://x");
        s.proxy = Some(HttpProxy {
            url: "ftp://p".into(),
            ..HttpProxy::default()
        });
        assert!(validate(&s).is_err());
        s.proxy = Some(HttpProxy {
            url: "socks5h://p:1080".into(),
            ..HttpProxy::default()
        });
        assert!(validate(&s).is_ok());
    }

    #[test]
    fn bodies_and_auth() {
        let (b, ct) = build_body(&HttpBody {
            kind: BodyKind::Form,
            fields: vec![
                FormField {
                    name: "a b".into(),
                    value: "1&2".into(),
                    file: false,
                    enabled: true,
                },
                FormField {
                    name: "off".into(),
                    value: "x".into(),
                    file: false,
                    enabled: false,
                },
            ],
            ..HttpBody::default()
        })
        .unwrap();
        assert_eq!(String::from_utf8(b).unwrap(), "a+b=1%262");
        assert_eq!(ct.as_deref(), Some("application/x-www-form-urlencoded"));
        let (_, ct) = build_body(&HttpBody {
            kind: BodyKind::Xml,
            text: "<a/>".into(),
            content_type: Some("application/soap+xml".into()),
            ..HttpBody::default()
        })
        .unwrap();
        assert_eq!(ct.as_deref(), Some("application/soap+xml"));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("f.bin");
        std::fs::write(&file, b"\x00\x01data").unwrap();
        let (b, ct) = build_body(&HttpBody {
            kind: BodyKind::Multipart,
            fields: vec![
                FormField {
                    name: "t".into(),
                    value: "text".into(),
                    file: false,
                    enabled: true,
                },
                FormField {
                    name: "f".into(),
                    value: file.to_string_lossy().into_owned(),
                    file: true,
                    enabled: true,
                },
            ],
            ..HttpBody::default()
        })
        .unwrap();
        let ct = ct.unwrap();
        let boundary = ct.split("boundary=").nth(1).unwrap();
        let text = String::from_utf8_lossy(&b);
        assert!(text.starts_with(&format!("--{boundary}\r\n")));
        assert!(text.contains("filename=\"f.bin\""));
        assert!(text.ends_with(&format!("--{boundary}--\r\n")));
        assert_eq!(
            authorization(&HttpAuth {
                kind: AuthKind::Basic,
                username: "Aladdin".into(),
                password: "open sesame".into(),
                ..HttpAuth::default()
            })
            .as_deref(),
            Some("Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==")
        );
        assert_eq!(
            authorization(&HttpAuth {
                kind: AuthKind::Bearer,
                token: "t0k".into(),
                ..HttpAuth::default()
            })
            .as_deref(),
            Some("Bearer t0k")
        );
    }

    #[test]
    fn secret_query_values_are_masked() {
        assert_eq!(
            redact_url("https://x/a?q=1&access_token=abc&api_key=k"),
            "https://x/a?q=1&access_token=***&api_key=***"
        );
        assert_eq!(redact_url("https://x/a?q=1"), "https://x/a?q=1");
        assert_eq!(redact_url("not a url"), "not a url");
    }

    #[test]
    fn binary_and_cut_bodies() {
        let mut r = HttpResponse::default();
        set_body(&mut r, b"{\"a\":1}".to_vec());
        assert!(!r.body_binary);
        set_body(&mut r, vec![0x89, b'P', b'N', b'G', 0, 0]);
        assert!(r.body_binary);
        let mut cut = "привет".as_bytes().to_vec();
        cut.pop();
        set_body(&mut r, cut);
        assert!(!r.body_binary);
    }

    /// A tiny HTTP/1.1 server: records the request head, answers `reply`.
    async fn server(reply: &'static str) -> (u16, tokio::sync::oneshot::Receiver<String>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let mut r = BufReader::new(s);
            let mut head = String::new();
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                r.read_line(&mut line).await.unwrap();
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                head.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).await.unwrap();
            head.push_str(&String::from_utf8_lossy(&body));
            let _ = tx.send(head);
            r.get_mut().write_all(reply.as_bytes()).await.unwrap();
            r.get_mut().shutdown().await.unwrap();
        });
        (port, rx)
    }

    #[tokio::test]
    async fn sends_a_post_and_reads_the_answer() {
        let (port, rx) = server(
            "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 11\r\nX-Id: 7\r\n\r\n{\"ok\":true}",
        )
        .await;
        let mut s = spec(&format!("http://127.0.0.1:{port}/items?x=1"));
        s.method = HttpMethod::Post;
        s.body = HttpBody {
            kind: BodyKind::Json,
            text: "{\"name\":\"a\"}".into(),
            ..HttpBody::default()
        };
        s.auth = HttpAuth {
            kind: AuthKind::Bearer,
            token: "s3cr3t".into(),
            ..HttpAuth::default()
        };
        s.headers.push(HttpHeader {
            name: "X-Trace".into(),
            value: "abc".into(),
            enabled: true,
            secret: false,
        });
        let r = send_local(&s).await;
        assert!(r.failure.is_none(), "{:?}", r.failure);
        assert_eq!(r.status, Some(201));
        assert_eq!(r.body, "{\"ok\":true}");
        assert_eq!(r.body_bytes, 11);
        assert_eq!(r.content_type.as_deref(), Some("application/json"));
        assert!(r.headers.iter().any(|h| h.name == "x-id" && h.value == "7"));
        assert!(r.timings.connect_ms.is_some() && r.timings.wait_ms.is_some());
        let head = rx.await.unwrap();
        assert!(head.starts_with("POST /items?x=1 HTTP/1.1\r\n"), "{head}");
        assert!(head.contains("authorization: Bearer s3cr3t\r\n"), "{head}");
        assert!(
            head.contains("content-type: application/json\r\n"),
            "{head}"
        );
        assert!(head.contains("x-trace: abc\r\n"), "{head}");
        assert!(head.ends_with("{\"name\":\"a\"}"));
        // The log names the stages and never the token.
        assert!(!r.log.join("\n").contains("s3cr3t"));
    }

    #[tokio::test]
    async fn refused_and_timed_out_are_failures() {
        let port = {
            let x = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            x.local_addr().unwrap().port()
        };
        let r = send_local(&spec(&format!("http://127.0.0.1:{port}/"))).await;
        assert_eq!(r.failure.unwrap().code, "refused");
        // Accepts and never answers.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (_s, _) = l.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let mut s = spec(&format!("http://127.0.0.1:{port}/"));
        s.timeout_ms = 1_000;
        let r = send_local(&s).await;
        assert_eq!(r.failure.unwrap().code, "timeout");
    }

    #[tokio::test]
    async fn redirects_are_followed_and_listed() {
        let (p2, _rx2) = server("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await;
        let reply: &'static str = Box::leak(
            format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{p2}/final\r\nContent-Length: 0\r\n\r\n")
                .into_boxed_str(),
        );
        let (p1, _rx1) = server(reply).await;
        let r = send_local(&spec(&format!("http://127.0.0.1:{p1}/start"))).await;
        assert_eq!(r.status, Some(200), "{:?}", r.failure);
        assert_eq!(r.redirects, vec![format!("http://127.0.0.1:{p2}/final")]);
        assert_eq!(r.body, "ok");
    }

    /// HTTPS against a self-signed certificate: refused by default with the
    /// reason and the chain; sent when verification is explicitly off, and
    /// the response still says the certificate was not verified.
    #[tokio::test]
    async fn https_with_a_self_signed_certificate() {
        use rustls::pki_types::pem::PemObject;
        use rustls::pki_types::{CertificateDer, PrivateKeyDer};
        let certs: Vec<CertificateDer<'static>> =
            CertificateDer::pem_slice_iter(TEST_CERT.as_bytes())
                .collect::<Result<_, _>>()
                .unwrap();
        let key = PrivateKeyDer::from_pem_slice(TEST_KEY.as_bytes()).unwrap();
        let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut t) = acceptor.accept(s).await {
                        let mut buf = [0u8; 4096];
                        let _ = t.read(&mut buf).await;
                        let _ = t
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecure")
                            .await;
                        let _ = t.shutdown().await;
                    }
                });
            }
        });
        let url = format!("https://127.0.0.1:{port}/");
        let r = send_local(&spec(&url)).await;
        let f = r.failure.clone().unwrap();
        assert_eq!(f.code, "tls");
        assert!(f.message.contains("unknown issuer"), "{f:?}");
        let tls = r.tls.unwrap();
        assert!(!tls.verified);
        assert_eq!(tls.chain[0].common_name.as_deref(), Some("jt.test"));

        let mut s = spec(&url);
        s.verify_tls = false;
        let r = send_local(&s).await;
        assert_eq!(r.status, Some(200), "{:?}", r.failure);
        assert_eq!(r.body, "secure");
        let tls = r.tls.unwrap();
        assert!(!tls.verified);
        assert!(tls.verify_error.is_some());
        assert!(tls.protocol.is_some());

        // The TLS check sees the same.
        let (rep, fail) = super::super::local::tls_check("127.0.0.1", port, "127.0.0.1").await;
        assert!(fail.is_none(), "{fail:?}");
        assert!(!rep.verified);
        assert!(rep.verify_error.unwrap().contains("unknown issuer"));
        assert_eq!(rep.chain.len(), 1);
    }

    pub(crate) const TEST_CERT: &str = "-----BEGIN CERTIFICATE-----
MIIBlDCCATqgAwIBAgIUR3AK6KOeegLYuplwC65a8IUazhswCgYIKoZIzj0EAwIw
EjEQMA4GA1UEAwwHanQudGVzdDAeFw0yNjEyMDgwNDU5MjlaFw0zNjEyMDUwNDU5
MjlaMBIxEDAOBgNVBAMMB2p0LnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AAQy95e+Q+ckTw8CkhZ4A/tADKZjRY8xqBrdy1VFno3bj9mpPDhe7am6wAzNAzuU
j17HWqT5dZgFnFwWBsgaZMr5o24wbDAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB/wQE
AwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAYBgNVHREEETAPggdqdC50ZXN0hwR/
AAABMB0GA1UdDgQWBBTK5FqNbzx+my0qAlQQbfy4xm1gUTAKBggqhkjOPQQDAgNI
ADBFAiEA4gooSo+emRG5ro/DEwzVjjUjYp0noRHnDHhcF1uiIoICIEig97RcsIVp
ZLZQZGBBaMyEiFuV8QnmsTVbXdf3RCVl
-----END CERTIFICATE-----
";
    pub(crate) const TEST_KEY: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgGfeIhFD5JBQWdwHm
nozu4ck2/GqlaZR6/RFhhLupllGhRANCAAQy95e+Q+ckTw8CkhZ4A/tADKZjRY8x
qBrdy1VFno3bj9mpPDhe7am6wAzNAzuUj17HWqT5dZgFnFwWBsgaZMr5
-----END PRIVATE KEY-----
";
}
