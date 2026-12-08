//! cURL in the HTTP client (ТЗ §11): sending a request **from the server**
//! with its `curl`, and importing / exporting cURL command lines.
//!
//! On the server the command line is fixed text (`curl --config - …`): the
//! URL, headers, body and every secret travel as a curl config file on
//! stdin ([`crate::remote::RunOptions::input`]), so they never show in `ps`,
//! the operation preview or the audit log. The verbose log is filtered
//! (request headers dropped, secret values masked) before it is shown.

use jafari_security::SecretString;
use serde::Serialize;
use ts_rs::TS;
use url::Url;

use super::http::{
    AuthKind, BodyKind, FormField, HttpAuth, HttpBody, HttpHeader, HttpMethod, HttpProxy,
    HttpResponse, HttpSpec, HttpTimings, NameValue, build_body, redact_url, set_body,
};
use super::tls::{self, TlsReport};
use super::{NET_HTTP, NetFailure, sections};
use crate::remote::RunOptions;
use crate::remote::shell::Script;
use crate::{Core, CoreError, CoreResult};

/// Body bytes the server sends back (base64 on the wire).
const SERVER_BODY_KEEP: &str = "2097152";

// ---- secrets ---------------------------------------------------------------------------

/// Header names whose values are credentials (masked in the history and
/// exports, kept in the secret store).
pub fn is_secret_header(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    matches!(
        n.as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "x-api-key"
            | "api-key"
            | "apikey"
            | "x-auth-token"
            | "x-access-token"
            | "private-token"
            | "x-csrf-token"
    ) || n.ends_with("-token")
        || n.ends_with("-secret")
        || n.ends_with("-api-key")
}

/// Every secret value of `spec` (to mask them wherever they might echo).
pub fn secret_values(spec: &HttpSpec) -> Vec<String> {
    let mut v = vec![
        spec.auth.token.clone(),
        spec.auth.password.clone(),
        spec.key_passphrase.clone(),
    ];
    if spec.auth.kind == AuthKind::Basic && !spec.auth.password.is_empty() {
        v.push(super::base64_encode(
            format!("{}:{}", spec.auth.username, spec.auth.password).as_bytes(),
        ));
    }
    if let Some(p) = &spec.proxy {
        v.push(p.password.clone());
    }
    v.extend(
        spec.headers
            .iter()
            .filter(|h| h.secret || is_secret_header(&h.name))
            .map(|h| h.value.clone()),
    );
    // Short values would mask ordinary words.
    v.retain(|s| s.len() >= 4);
    v
}

/// `text` with every secret value replaced by `***`.
pub fn mask(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_owned();
    for s in secrets {
        if out.contains(s.as_str()) {
            out = out.replace(s.as_str(), "***");
        }
    }
    out
}

// ---- curl config (stdin) ---------------------------------------------------------------

/// A double-quoted curl config value.
fn cfg_quote(v: &str) -> String {
    let mut s = String::with_capacity(v.len() + 2);
    s.push('"');
    for c in v.chars() {
        match c {
            '\\' => s.push_str("\\\\"),
            '"' => s.push_str("\\\""),
            '\n' => s.push_str("\\n"),
            '\r' => s.push_str("\\r"),
            '\t' => s.push_str("\\t"),
            c => s.push(c),
        }
    }
    s.push('"');
    s
}

fn cfg_line(out: &mut String, key: &str, value: &str) {
    out.push_str(key);
    out.push_str(" = ");
    out.push_str(&cfg_quote(value));
    out.push('\n');
}

/// The curl config file for `spec` (validated). Contains the secrets: it
/// only ever goes to curl's stdin.
pub fn config(spec: &HttpSpec) -> CoreResult<String> {
    let url = super::http::parse_url(&spec.url)?;
    let mut c = String::new();
    c.push_str("silent\nshow-error\nverbose\n");
    cfg_line(&mut c, "url", url.as_str());
    if spec.method == HttpMethod::Head {
        c.push_str("head\n");
    } else {
        cfg_line(&mut c, "request", spec.method.as_str());
    }
    cfg_line(
        &mut c,
        "max-time",
        &(spec.timeout_ms / 1000).max(1).to_string(),
    );
    cfg_line(
        &mut c,
        "connect-timeout",
        &(spec.timeout_ms / 1000).clamp(1, 30).to_string(),
    );
    if spec.follow_redirects {
        c.push_str("location\nmax-redirs = 10\n");
    }
    if !spec.verify_tls {
        c.push_str("insecure\n");
    }
    let has = |name: &str| {
        spec.headers
            .iter()
            .any(|h| h.enabled && h.name.trim().eq_ignore_ascii_case(name))
    };
    if !has("user-agent") {
        cfg_line(&mut c, "user-agent", super::http::USER_AGENT);
    }
    match spec.auth.kind {
        AuthKind::None => {}
        AuthKind::Bearer => {
            if !spec.auth.token.is_empty() {
                cfg_line(&mut c, "oauth2-bearer", &spec.auth.token);
            }
        }
        AuthKind::Basic => {
            c.push_str("basic\n");
            cfg_line(
                &mut c,
                "user",
                &format!("{}:{}", spec.auth.username, spec.auth.password),
            );
        }
    }
    for h in spec.headers.iter().filter(|h| h.enabled) {
        if h.value.is_empty() {
            // `Name;` sends an empty header (`Name:` would remove it).
            cfg_line(&mut c, "header", &format!("{};", h.name.trim()));
        } else {
            cfg_line(&mut c, "header", &format!("{}: {}", h.name.trim(), h.value));
        }
    }
    let body = &spec.body;
    match body.kind {
        BodyKind::None => {}
        BodyKind::Multipart => {
            for f in body.fields.iter().filter(|f| f.enabled) {
                if f.name.contains('=') {
                    return Err(CoreError::invalid(
                        "fields",
                        "a field name cannot contain '='",
                    ));
                }
                if f.file {
                    // curl reads `;type=` and `,` after the path as options.
                    if f.value.contains([';', ',', '"']) {
                        return Err(CoreError::invalid(
                            "fields",
                            "a server file path cannot contain ';', ',' or '\"'",
                        ));
                    }
                    cfg_line(&mut c, "form", &format!("{}=@{}", f.name, f.value));
                } else {
                    cfg_line(&mut c, "form-string", &format!("{}={}", f.name, f.value));
                }
            }
        }
        _ => {
            let (bytes, ct) =
                build_body(body).map_err(|f| CoreError::invalid("body", f.message))?;
            let text = String::from_utf8(bytes)
                .map_err(|_| CoreError::invalid("body", "the body is not text"))?;
            if text.contains('\0') {
                return Err(CoreError::invalid("body", "the body contains NUL bytes"));
            }
            if let Some(ct) = ct
                && !has("content-type")
            {
                cfg_line(&mut c, "header", &format!("Content-Type: {ct}"));
            }
            // `data-raw`: a leading `@` is text, not a file name.
            cfg_line(&mut c, "data-raw", &text);
        }
    }
    if let (Some(cert), Some(key)) = (&spec.client_cert, &spec.client_key) {
        cfg_line(&mut c, "cert", &cert.replace(':', "\\:"));
        cfg_line(&mut c, "key", key);
        if !spec.key_passphrase.is_empty() {
            cfg_line(&mut c, "pass", &spec.key_passphrase);
        }
    }
    if let Some(p) = &spec.proxy {
        cfg_line(&mut c, "proxy", p.url.trim());
        if !p.username.is_empty() {
            cfg_line(
                &mut c,
                "proxy-user",
                &format!("{}:{}", p.username, p.password),
            );
        }
    }
    Ok(c)
}

/// The fixed server script. Nothing in it comes from the user: the
/// request is curl's config on stdin.
pub fn script() -> Script {
    Script::new().raw(
        "if ! command -v curl >/dev/null 2>&1; then echo @missing; echo curl; exit 0; fi; \
         d=$(mktemp -d 2>/dev/null || mktemp -d -t jtnet) || { echo @nodir; exit 0; }; \
         trap 'rm -rf \"$d\"' EXIT; \
         curl --config - -D \"$d/h\" -o \"$d/b\" -w '@meta\\ncode=%{http_code}\\nversion=%{http_version}\\ndns=%{time_namelookup}\\nconnect=%{time_connect}\\ntls=%{time_appconnect}\\npre=%{time_pretransfer}\\nstart=%{time_starttransfer}\\ntotal=%{time_total}\\nip=%{remote_ip}\\nport=%{remote_port}\\nredirects=%{num_redirects}\\nurl=%{url_effective}\\nctype=%{content_type}\\nsize=%{size_download}\\nverify=%{ssl_verify_result}\\n@certs\\n%{certs}\\n@endcerts\\n' >\"$d/w\" 2>\"$d/e\"; rc=$?; \
         echo @exit; echo $rc; cat \"$d/w\" 2>/dev/null; \
         echo @headers; cat \"$d/h\" 2>/dev/null; \
         echo @stderr; head -c 262144 \"$d/e\" 2>/dev/null; echo; \
         echo @size; wc -c <\"$d/b\" 2>/dev/null; \
         if command -v base64 >/dev/null 2>&1; then echo @body_base; head -c ",
    )
    .raw(SERVER_BODY_KEEP)
    .raw(
        " \"$d/b\" 2>/dev/null | base64; else echo @body_raw; head -c ",
    )
    .raw(SERVER_BODY_KEEP)
    .raw(" \"$d/b\" 2>/dev/null; fi; echo @end")
}

/// A curl exit code (with its message) as a failure.
pub fn exit_failure(code: i32, message: &str) -> NetFailure {
    let lower = message.to_ascii_lowercase();
    let c = match code {
        5 | 97 => "proxy",
        6 => "dns",
        7 if lower.contains("refused") => "refused",
        7 if lower.contains("timed out") => "timeout",
        7 => "unreachable",
        28 => "timeout",
        35 | 51 | 53 | 54 | 58 | 59 | 60 | 64 | 66 | 77 | 80 | 82 | 83 | 90 | 91 => "tls",
        47 | 52 | 1 | 8 | 16 | 92 => "protocol",
        55 | 56 => "reset",
        26 | 37 => "io",
        _ => "failed",
    };
    let text = if message.trim().is_empty() {
        format!("curl exit code {code}")
    } else {
        message.trim().to_owned()
    };
    NetFailure::new(c, text)
}

/// One `-D` header block: status line and headers.
#[derive(Debug, Default)]
struct HeadBlock {
    status: Option<u16>,
    reason: Option<String>,
    version: Option<String>,
    headers: Vec<NameValue>,
}

fn header_blocks(text: &str) -> Vec<HeadBlock> {
    let mut out: Vec<HeadBlock> = Vec::new();
    let mut cur: Option<HeadBlock> = None;
    for line in text.lines() {
        let l = line.trim_end_matches('\r');
        if l.starts_with("HTTP/") {
            if let Some(b) = cur.take() {
                out.push(b);
            }
            let mut t = l.splitn(3, ' ');
            let version = t.next().map(|v| v.trim_start_matches("HTTP/").to_owned());
            let status = t.next().and_then(|s| s.parse().ok());
            let reason = t
                .next()
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(str::to_owned);
            cur = Some(HeadBlock {
                status,
                reason,
                version,
                headers: Vec::new(),
            });
        } else if let Some(b) = cur.as_mut()
            && let Some((k, v)) = l.split_once(':')
            && !k.is_empty()
            && !k.starts_with(' ')
        {
            b.headers.push(NameValue {
                name: k.trim().to_ascii_lowercase(),
                value: v.trim().to_owned(),
            });
        }
    }
    if let Some(b) = cur {
        out.push(b);
    }
    out
}

fn secs_to_ms(v: Option<&str>) -> Option<f64> {
    let s: f64 = v?.trim().replace(',', ".").parse().ok()?;
    Some((s * 10_000.0).round() / 10.0)
}

/// `* SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384 / …` and the
/// rest of curl's verbose TLS lines.
fn tls_from_verbose(lines: &[String], report: &mut TlsReport) {
    for l in lines {
        if let Some(rest) = l.strip_prefix("SSL connection using ") {
            let mut parts = rest.split(" / ");
            if let Some(p) = parts.next() {
                report.protocol = Some(
                    match p.trim() {
                        "TLSv1.3" => "TLS 1.3",
                        "TLSv1.2" => "TLS 1.2",
                        "TLSv1.1" => "TLS 1.1",
                        "TLSv1.0" | "TLSv1" => "TLS 1.0",
                        other => other,
                    }
                    .to_owned(),
                );
            }
            if let Some(c) = parts.next() {
                report.cipher = Some(c.trim().to_owned());
            }
        } else if let Some(a) = l
            .strip_prefix("ALPN: server accepted ")
            .or_else(|| l.strip_prefix("ALPN, server accepted to use "))
        {
            report.alpn = Some(a.trim().to_owned());
        } else if let Some(r) = l.trim().strip_prefix("SSL certificate verify result: ") {
            report.verify_error =
                Some(r.trim_end_matches(", continuing anyway.").trim().to_owned());
        } else if let Some(r) = l.trim().strip_prefix("SSL certificate problem: ") {
            report.verify_error = Some(r.trim().to_owned());
        }
    }
}

/// The server's answer → the response. `secrets` are masked in the log.
#[allow(clippy::too_many_lines)]
pub fn parse_output(output: &str, spec: &HttpSpec, secrets: &[String]) -> HttpResponse {
    let s = sections(output);
    let mut resp = HttpResponse {
        engine: "curl".to_owned(),
        effective_url: redact_url(&spec.url),
        ..HttpResponse::default()
    };
    if s.contains_key("missing") {
        resp.failure = Some(NetFailure::new(
            "missing_tool",
            "curl is not installed on the server",
        ));
        return resp;
    }
    if s.contains_key("nodir") {
        resp.failure = Some(NetFailure::new(
            "io",
            "no temporary directory on the server",
        ));
        return resp;
    }
    let first = |name: &str| s.get(name).and_then(|l| l.first()).map(|x| x.trim());
    let rc: i32 = first("exit").and_then(|x| x.parse().ok()).unwrap_or(-1);
    let meta: std::collections::HashMap<&str, &str> = s
        .get("meta")
        .map(|l| l.iter().filter_map(|x| x.split_once('=')).collect())
        .unwrap_or_default();
    let m = |k: &str| {
        meta.get(k)
            .copied()
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };

    // Verbose log: curl's own `*` lines only; request/response header
    // lines and HTTP/2 frame dumps (which carry the Authorization value)
    // are dropped, any remaining secret value is masked.
    let stderr = s.get("stderr").cloned().unwrap_or_default();
    let mut curl_error = String::new();
    let mut verbose: Vec<String> = Vec::new();
    for l in &stderr {
        if let Some(e) = l.strip_prefix("curl: ") {
            curl_error = mask(e, secrets);
        } else if let Some(v) = l.strip_prefix("* ") {
            if v.contains("[HTTP/2]") || v.contains("[HTTP/3]") || v.starts_with('[') {
                continue;
            }
            verbose.push(mask(v.trim_end(), secrets));
        }
    }

    // Timings: curl reports cumulative seconds.
    let dns = secs_to_ms(m("dns"));
    let connect = secs_to_ms(m("connect"));
    let tls_t = secs_to_ms(m("tls")).filter(|v| *v > 0.0);
    let pre = secs_to_ms(m("pre"));
    let start = secs_to_ms(m("start")).filter(|v| *v > 0.0);
    let total = secs_to_ms(m("total"));
    let round = |v: f64| (v * 10.0).round() / 10.0;
    resp.timings = HttpTimings {
        dns_ms: dns,
        connect_ms: match (connect, dns) {
            (Some(c), Some(d)) if c > 0.0 => Some(round(c - d)),
            _ => None,
        },
        tls_ms: match (tls_t, connect) {
            (Some(t), Some(c)) => Some(round(t - c)),
            _ => None,
        },
        wait_ms: match (start, pre) {
            (Some(s), Some(p)) => Some(round(s - p)),
            _ => None,
        },
        download_ms: match (total, start) {
            (Some(t), Some(s)) => Some(round(t - s)),
            _ => None,
        },
        total_ms: total,
    };
    if let (Some(ip), Some(port)) = (m("ip"), m("port")) {
        resp.remote_address = Some(if ip.contains(':') {
            format!("[{ip}]:{port}")
        } else {
            format!("{ip}:{port}")
        });
    }
    if let Some(u) = m("url") {
        resp.effective_url = redact_url(u);
    }

    // Headers and redirects from the `-D` dump.
    let head_text = s.get("headers").map(|l| l.join("\n")).unwrap_or_default();
    let blocks: Vec<HeadBlock> = header_blocks(&head_text)
        .into_iter()
        // A proxy's CONNECT answer and 1xx interim answers are not the response.
        .filter(|b| {
            !(b.status.is_some_and(|c| c < 200)
                || b.reason
                    .as_deref()
                    .is_some_and(|r| r.eq_ignore_ascii_case("connection established")))
        })
        .collect();
    let mut prev = Url::parse(&spec.url).ok();
    for b in blocks.iter().take(blocks.len().saturating_sub(1)) {
        if let Some(loc) = b.headers.iter().find(|h| h.name == "location") {
            let next = prev
                .as_ref()
                .and_then(|p| p.join(&loc.value).ok())
                .map_or_else(|| loc.value.clone(), |u| u.to_string());
            resp.redirects.push(redact_url(&next));
            prev = Url::parse(&next).ok();
        }
    }
    if let Some(last) = blocks.last() {
        resp.status = last.status;
        resp.reason = last.reason.clone().or_else(|| {
            last.status
                .and_then(|c| hyper::StatusCode::from_u16(c).ok())
                .and_then(|c| c.canonical_reason())
                .map(str::to_owned)
        });
        resp.http_version = last.version.clone().map(|v| format!("HTTP/{v}"));
        resp.headers = last.headers.clone();
        resp.content_type = last
            .headers
            .iter()
            .find(|h| h.name == "content-type")
            .map(|h| h.value.clone());
    }
    if resp.status.is_none()
        && let Some(code) = m("code")
            .and_then(|c| c.parse::<u16>().ok())
            .filter(|c| *c > 0)
    {
        resp.status = Some(code);
    }
    if resp.content_type.is_none() {
        resp.content_type = m("ctype").map(str::to_owned);
    }

    // TLS.
    if spec
        .url
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("https://")
    {
        let url = Url::parse(&spec.url).ok();
        let host = url
            .as_ref()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_default();
        let mut report = TlsReport {
            host: host
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_owned(),
            port: url
                .as_ref()
                .and_then(Url::port_or_known_default)
                .unwrap_or(443),
            address: resp.remote_address.clone(),
            handshake_ms: resp.timings.tls_ms,
            ..TlsReport::default()
        };
        report.server_name = report
            .host
            .parse::<std::net::IpAddr>()
            .is_err()
            .then(|| report.host.clone());
        let certs = s.get("certs").map(|l| l.join("\n")).unwrap_or_default();
        report.chain = tls::pem_certificates(&certs)
            .iter()
            .filter_map(|d| tls::cert_info(d))
            .collect();
        tls_from_verbose(&verbose, &mut report);
        let verify = m("verify").and_then(|v| v.parse::<i64>().ok());
        if report.verify_error.is_none() && verify.is_some_and(|v| v != 0) {
            report.verify_error = Some(format!("verification result {}", verify.unwrap_or(0)));
        }
        report.verified = spec.verify_tls && rc == 0 && report.verify_error.is_none()
            || !spec.verify_tls && verify == Some(0) && report.verify_error.is_none();
        if report.protocol.is_some() || !report.chain.is_empty() || report.verify_error.is_some() {
            resp.tls = Some(report);
        }
    }

    // Body.
    resp.body_bytes = first("size").and_then(|x| x.parse().ok()).unwrap_or(0);
    let kept: Vec<u8> = if let Some(lines) = s.get("body_base") {
        super::base64_decode(&lines.join("")).unwrap_or_default()
    } else if let Some(lines) = s.get("body_raw") {
        lines.join("\n").into_bytes()
    } else {
        Vec::new()
    };
    resp.body_truncated = (kept.len() as u64) < resp.body_bytes;
    if spec.method != HttpMethod::Head {
        set_body(&mut resp, kept);
    }

    resp.log = verbose;
    if rc != 0 {
        resp.failure = Some(exit_failure(rc, &curl_error));
        if rc == -1 {
            resp.failure = Some(NetFailure::new("failed", "the server's answer was cut"));
        }
    }
    resp
}

/// Sends `spec` (validated) with the server's curl.
pub async fn send_on_server(
    core: &Core,
    session_id: &str,
    spec: &HttpSpec,
) -> CoreResult<HttpResponse> {
    let cfg = config(spec)?;
    let out = core
        .remote()
        .run(
            core.sessions(),
            session_id,
            &NET_HTTP,
            script(),
            RunOptions {
                input: Some(SecretString::new(cfg)),
                ..Default::default()
            },
        )
        .await?;
    let mut resp = parse_output(&out.stdout, spec, &secret_values(spec));
    if out.truncated {
        resp.body_truncated = true;
        resp.log
            .push("The server's answer was cut at the output limit".to_owned());
    }
    Ok(resp)
}

// ---- export ------------------------------------------------------------------------------

/// POSIX single-quoted.
fn sq(v: &str) -> String {
    if !v.is_empty()
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c))
    {
        return v.to_owned();
    }
    format!("'{}'", v.replace('\'', "'\\''"))
}

/// A `curl` command line for `spec`. Without `include_secrets` every
/// secret is a `{{placeholder}}` (the default: an export is shared).
pub fn export(spec: &HttpSpec, include_secrets: bool) -> String {
    let secret = |v: &str, name: &str| {
        if include_secrets {
            v.to_owned()
        } else {
            format!("{{{{{name}}}}}")
        }
    };
    let mut parts: Vec<String> = vec!["curl".to_owned()];
    match spec.method {
        HttpMethod::Head => parts.push("--head".to_owned()),
        HttpMethod::Get if spec.body.kind == BodyKind::None => {}
        m => {
            parts.push("-X".to_owned());
            parts.push(m.as_str().to_owned());
        }
    }
    parts.push(sq(&if include_secrets {
        spec.url.trim().to_owned()
    } else {
        redact_url(spec.url.trim())
    }));
    for h in spec.headers.iter().filter(|h| h.enabled) {
        let value = if h.secret || is_secret_header(&h.name) {
            secret(&h.value, &h.name.trim().to_ascii_lowercase())
        } else {
            h.value.clone()
        };
        parts.push("-H".to_owned());
        parts.push(sq(&format!("{}: {value}", h.name.trim())));
    }
    match spec.auth.kind {
        AuthKind::None => {}
        AuthKind::Bearer => {
            parts.push("-H".to_owned());
            parts.push(sq(&format!(
                "Authorization: Bearer {}",
                secret(&spec.auth.token, "token")
            )));
        }
        AuthKind::Basic => {
            parts.push("-u".to_owned());
            parts.push(sq(&format!(
                "{}:{}",
                spec.auth.username,
                secret(&spec.auth.password, "password")
            )));
        }
    }
    let has_ct = spec
        .headers
        .iter()
        .any(|h| h.enabled && h.name.trim().eq_ignore_ascii_case("content-type"));
    match spec.body.kind {
        BodyKind::None => {}
        BodyKind::Multipart => {
            for f in spec.body.fields.iter().filter(|f| f.enabled) {
                if f.file {
                    parts.push("-F".to_owned());
                    parts.push(sq(&format!("{}=@{}", f.name, f.value)));
                } else {
                    parts.push("--form-string".to_owned());
                    parts.push(sq(&format!("{}={}", f.name, f.value)));
                }
            }
        }
        _ => {
            if let Ok((bytes, ct)) = build_body(&spec.body) {
                if let Some(ct) = ct.filter(|_| !has_ct) {
                    parts.push("-H".to_owned());
                    parts.push(sq(&format!("Content-Type: {ct}")));
                }
                parts.push("--data-raw".to_owned());
                parts.push(sq(&String::from_utf8_lossy(&bytes)));
            }
        }
    }
    if spec.follow_redirects {
        parts.push("-L".to_owned());
    }
    if !spec.verify_tls {
        parts.push("-k".to_owned());
    }
    if spec.timeout_ms != HttpSpec::default().timeout_ms {
        parts.push("--max-time".to_owned());
        parts.push((spec.timeout_ms / 1000).max(1).to_string());
    }
    if let (Some(c), Some(k)) = (&spec.client_cert, &spec.client_key) {
        parts.push("--cert".to_owned());
        parts.push(sq(c));
        parts.push("--key".to_owned());
        parts.push(sq(k));
        if !spec.key_passphrase.is_empty() {
            parts.push("--pass".to_owned());
            parts.push(sq(&secret(&spec.key_passphrase, "passphrase")));
        }
    }
    if let Some(p) = &spec.proxy {
        parts.push("-x".to_owned());
        parts.push(sq(p.url.trim()));
        if !p.username.is_empty() {
            parts.push("-U".to_owned());
            parts.push(sq(&format!(
                "{}:{}",
                p.username,
                secret(&p.password, "proxy_password")
            )));
        }
    }
    // One option per line once it gets long.
    let line = parts.join(" ");
    if line.len() <= 100 {
        return line;
    }
    let mut out = String::new();
    let mut i = 0;
    while i < parts.len() {
        if i > 0 {
            out.push_str(" \\\n  ");
        }
        out.push_str(&parts[i]);
        if parts[i].starts_with('-') && i + 1 < parts.len() && !parts[i + 1].starts_with('-') {
            out.push(' ');
            out.push_str(&parts[i + 1]);
            i += 1;
        }
        i += 1;
    }
    out
}

// ---- import ------------------------------------------------------------------------------

/// A pasted `curl` command, read into a request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CurlImport {
    pub spec: HttpSpec,
    /// Options that were not understood or not applied.
    pub warnings: Vec<String>,
}

/// Splits a shell command line into words: single and double quotes,
/// `$'…'`, backslash escapes and `\`-newline continuations (bash and
/// Windows `^` continuations alike).
pub fn split_words(text: &str) -> CoreResult<Vec<String>> {
    let bad = |why: &str| CoreError::invalid("curl", why.to_owned());
    let mut words: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_word = false;
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\\' => match it.next() {
                Some('\n') => {}
                Some('\r') => {
                    if it.peek() == Some(&'\n') {
                        it.next();
                    }
                }
                Some(n) => {
                    cur.push(n);
                    in_word = true;
                }
                None => {}
            },
            '^' if matches!(it.peek(), Some('\n' | '\r')) => {
                while matches!(it.peek(), Some('\n' | '\r')) {
                    it.next();
                }
            }
            '\'' => {
                in_word = true;
                loop {
                    match it.next() {
                        Some('\'') => break,
                        Some(x) => cur.push(x),
                        None => return Err(bad("an unclosed ' quote")),
                    }
                }
            }
            '$' if it.peek() == Some(&'\'') => {
                it.next();
                in_word = true;
                loop {
                    match it.next() {
                        Some('\'') => break,
                        Some('\\') => match it.next() {
                            Some('n') => cur.push('\n'),
                            Some('t') => cur.push('\t'),
                            Some('r') => cur.push('\r'),
                            Some(x) => cur.push(x),
                            None => return Err(bad("an unclosed $' quote")),
                        },
                        Some(x) => cur.push(x),
                        None => return Err(bad("an unclosed $' quote")),
                    }
                }
            }
            '"' => {
                in_word = true;
                loop {
                    match it.next() {
                        Some('"') => break,
                        Some('\\') => match it.next() {
                            Some(x @ ('"' | '\\' | '$' | '`')) => cur.push(x),
                            Some('\n') => {}
                            Some(x) => {
                                cur.push('\\');
                                cur.push(x);
                            }
                            None => return Err(bad("an unclosed \" quote")),
                        },
                        Some(x) => cur.push(x),
                        None => return Err(bad("an unclosed \" quote")),
                    }
                }
            }
            c if c.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut cur));
                    in_word = false;
                }
            }
            c => {
                cur.push(c);
                in_word = true;
            }
        }
    }
    if in_word {
        words.push(cur);
    }
    Ok(words)
}

fn content_kind(ct: &str) -> BodyKind {
    let c = ct.to_ascii_lowercase();
    if c.contains("json") {
        BodyKind::Json
    } else if c.contains("xml") {
        BodyKind::Xml
    } else if c.contains("x-www-form-urlencoded") {
        BodyKind::Form
    } else {
        BodyKind::Text
    }
}

/// Reads a `curl …` command line.
#[allow(clippy::too_many_lines)]
pub fn import(text: &str) -> CoreResult<CurlImport> {
    if text.len() > 4 * 1024 * 1024 {
        return Err(CoreError::invalid(
            "curl",
            "the command is larger than 4 MiB",
        ));
    }
    let words = split_words(text.trim())?;
    let mut it = words.into_iter().peekable();
    match it.next().as_deref() {
        Some("curl" | "curl.exe") => {}
        _ => {
            return Err(CoreError::invalid(
                "curl",
                "the command must start with curl",
            ));
        }
    }
    let mut spec = HttpSpec {
        follow_redirects: false,
        ..HttpSpec::default()
    };
    let mut warnings: Vec<String> = Vec::new();
    let mut method: Option<HttpMethod> = None;
    let mut data: Vec<String> = Vec::new();
    let mut form: Vec<FormField> = Vec::new();
    let mut get = false;
    let mut url: Option<String> = None;
    let need = |it: &mut std::iter::Peekable<std::vec::IntoIter<String>>, opt: &str| {
        it.next()
            .ok_or_else(|| CoreError::invalid("curl", format!("{opt} needs a value")))
    };
    while let Some(w) = it.next() {
        // `--opt=value` and `-Xvalue` forms.
        let (opt, inline): (String, Option<String>) = if let Some(rest) = w.strip_prefix("--") {
            match rest.split_once('=') {
                Some((o, v)) if !rest.is_empty() => (format!("--{o}"), Some(v.to_owned())),
                _ => (w.clone(), None),
            }
        } else if w.starts_with('-') && w.len() > 2 && !w.starts_with("--") {
            let (o, v) = w.split_at(2);
            if matches!(
                o,
                "-X" | "-H" | "-d" | "-u" | "-F" | "-x" | "-U" | "-E" | "-A" | "-e" | "-b" | "-m"
            ) {
                (o.to_owned(), Some(v.to_owned()))
            } else {
                (w.clone(), None)
            }
        } else {
            (w.clone(), None)
        };
        let value = |it: &mut std::iter::Peekable<std::vec::IntoIter<String>>| match &inline {
            Some(v) => Ok(v.clone()),
            None => need(it, &opt),
        };
        match opt.as_str() {
            "-X" | "--request" => {
                let v = value(&mut it)?;
                method = Some(HttpMethod::parse(&v).ok_or_else(|| {
                    CoreError::invalid("curl", format!("method {v} is not supported"))
                })?);
            }
            "--url" => url = Some(value(&mut it)?),
            "-H" | "--header" => {
                let v = value(&mut it)?;
                let (name, val) = match v.split_once(':') {
                    Some((n, val)) => (n.trim().to_owned(), val.trim().to_owned()),
                    None => (v.trim_end_matches(';').trim().to_owned(), String::new()),
                };
                if name.eq_ignore_ascii_case("authorization")
                    && let Some(tok) = val
                        .strip_prefix("Bearer ")
                        .or_else(|| val.strip_prefix("bearer "))
                {
                    spec.auth = HttpAuth {
                        kind: AuthKind::Bearer,
                        token: tok.trim().to_owned(),
                        ..HttpAuth::default()
                    };
                    continue;
                }
                let secret = is_secret_header(&name);
                spec.headers.push(HttpHeader {
                    name,
                    value: val,
                    enabled: true,
                    secret,
                });
            }
            "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-ascii" => {
                let v = value(&mut it)?;
                if v.starts_with('@') && opt != "--data-raw" {
                    warnings.push(format!("{opt} {v}: data from a file is not imported"));
                } else {
                    data.push(v);
                }
            }
            "--data-urlencode" => {
                let v = value(&mut it)?;
                let encoded = match v.split_once('=') {
                    Some((n, val)) => url::form_urlencoded::Serializer::new(String::new())
                        .append_pair(n, val)
                        .finish(),
                    None => url::form_urlencoded::byte_serialize(v.as_bytes()).collect(),
                };
                data.push(encoded);
            }
            "--json" => {
                data.push(value(&mut it)?);
                spec.headers.push(HttpHeader {
                    name: "Content-Type".into(),
                    value: "application/json".into(),
                    enabled: true,
                    secret: false,
                });
            }
            "-F" | "--form" | "--form-string" => {
                let v = value(&mut it)?;
                let Some((n, val)) = v.split_once('=') else {
                    warnings.push(format!("{opt} {v}: expected name=value"));
                    continue;
                };
                let file = opt != "--form-string" && val.starts_with('@');
                form.push(FormField {
                    name: n.to_owned(),
                    value: if file {
                        val[1..].split(';').next().unwrap_or("").to_owned()
                    } else {
                        val.to_owned()
                    },
                    file,
                    enabled: true,
                });
            }
            "-u" | "--user" => {
                let v = value(&mut it)?;
                let (u, p) = v.split_once(':').unwrap_or((&v, ""));
                spec.auth = HttpAuth {
                    kind: AuthKind::Basic,
                    username: u.to_owned(),
                    password: p.to_owned(),
                    ..HttpAuth::default()
                };
            }
            "--oauth2-bearer" => {
                spec.auth = HttpAuth {
                    kind: AuthKind::Bearer,
                    token: value(&mut it)?,
                    ..HttpAuth::default()
                };
            }
            "-A" | "--user-agent" => spec.headers.push(HttpHeader {
                name: "User-Agent".into(),
                value: value(&mut it)?,
                enabled: true,
                secret: false,
            }),
            "-e" | "--referer" => spec.headers.push(HttpHeader {
                name: "Referer".into(),
                value: value(&mut it)?,
                enabled: true,
                secret: false,
            }),
            "-b" | "--cookie" => {
                let v = value(&mut it)?;
                if v.contains('=') {
                    spec.headers.push(HttpHeader {
                        name: "Cookie".into(),
                        value: v,
                        enabled: true,
                        secret: true,
                    });
                } else {
                    warnings.push(format!("{opt} {v}: a cookie file is not imported"));
                }
            }
            "-k" | "--insecure" => spec.verify_tls = false,
            "-L" | "--location" => spec.follow_redirects = true,
            "-I" | "--head" => method = Some(HttpMethod::Head),
            "-G" | "--get" => get = true,
            "-m" | "--max-time" => {
                let v = value(&mut it)?;
                match v.parse::<f64>() {
                    Ok(s) if s > 0.0 => {
                        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                        let t = (s * 1000.0).clamp(1_000.0, 120_000.0) as u32;
                        spec.timeout_ms = t;
                    }
                    _ => warnings.push(format!("{opt} {v}: not a number of seconds")),
                }
            }
            "-x" | "--proxy" => {
                let v = value(&mut it)?;
                let pv = if v.contains("://") {
                    v
                } else {
                    format!("http://{v}")
                };
                let mut p = HttpProxy {
                    url: pv.clone(),
                    ..spec.proxy.clone().unwrap_or_default()
                };
                // A login inside the proxy URL moves to its own fields.
                if let Ok(mut u) = Url::parse(&pv)
                    && !u.username().is_empty()
                {
                    p.username = u.username().to_owned();
                    p.password = u.password().unwrap_or("").to_owned();
                    let _ = u.set_username("");
                    let _ = u.set_password(None);
                    p.url = u.to_string().trim_end_matches('/').to_owned();
                }
                spec.proxy = Some(p);
            }
            "-U" | "--proxy-user" => {
                let v = value(&mut it)?;
                let (u, p) = v.split_once(':').unwrap_or((&v, ""));
                let mut proxy = spec.proxy.clone().unwrap_or_default();
                proxy.username = u.to_owned();
                proxy.password = p.to_owned();
                spec.proxy = Some(proxy);
            }
            "-E" | "--cert" => {
                let v = value(&mut it)?;
                // `cert.pem:passphrase` (a Windows drive letter is not a separator).
                let split = v
                    .char_indices()
                    .filter(|(_, c)| *c == ':')
                    .map(|(i, _)| i)
                    .find(|i| *i > 1 && !v[..*i].ends_with('\\'));
                match split {
                    Some(i) => {
                        spec.client_cert = Some(v[..i].to_owned());
                        spec.key_passphrase = v[i + 1..].to_owned();
                    }
                    None => spec.client_cert = Some(v),
                }
            }
            "--key" => spec.client_key = Some(value(&mut it)?),
            "--pass" => spec.key_passphrase = value(&mut it)?,
            "--compressed" | "-s" | "--silent" | "-S" | "--show-error" | "-v" | "--verbose"
            | "-i" | "--include" | "-sS" | "-Ss" | "-sSL" | "-fsSL" | "-f" | "--fail" => {
                if opt == "-sSL" || opt == "-fsSL" {
                    spec.follow_redirects = true;
                }
                if opt == "--compressed" {
                    warnings
                        .push("--compressed: the answer is shown as the server sends it".into());
                }
            }
            "--connect-timeout" | "--max-redirs" | "-o" | "--output" | "-w" | "--write-out" => {
                let v = value(&mut it)?;
                warnings.push(format!("{opt} {v}: ignored"));
            }
            o if o.starts_with('-') && o.len() > 1 => {
                warnings.push(format!("{o}: not supported, ignored"));
            }
            _ => {
                if url.is_none() {
                    url = Some(w);
                } else {
                    warnings.push(format!("{w}: a second address is ignored"));
                }
            }
        }
    }
    let Some(url) = url else {
        return Err(CoreError::invalid("curl", "no address in the command"));
    };
    let mut url = url;
    // A login inside the URL becomes Basic authentication.
    if let Ok(mut u) = Url::parse(&url)
        && !u.username().is_empty()
    {
        if spec.auth.kind == AuthKind::None {
            spec.auth = HttpAuth {
                kind: AuthKind::Basic,
                username: u.username().to_owned(),
                password: u.password().unwrap_or("").to_owned(),
                ..HttpAuth::default()
            };
        }
        let _ = u.set_username("");
        let _ = u.set_password(None);
        url = u.to_string();
    }
    if get && !data.is_empty() {
        let q = data.join("&");
        url = if url.contains('?') {
            format!("{url}&{q}")
        } else {
            format!("{url}?{q}")
        };
        data.clear();
    }
    spec.url = url;
    let ct = spec
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-type"))
        .map(|h| h.value.clone());
    if !form.is_empty() {
        spec.body = HttpBody {
            kind: BodyKind::Multipart,
            fields: form,
            ..HttpBody::default()
        };
        // curl writes its own boundary.
        spec.headers
            .retain(|h| !h.name.eq_ignore_ascii_case("content-type"));
    } else if !data.is_empty() {
        let text = data.join("&");
        let kind = ct.as_deref().map_or_else(
            || {
                let t = text.trim_start();
                if t.starts_with('{') || t.starts_with('[') {
                    BodyKind::Json
                } else if t.starts_with('<') {
                    BodyKind::Xml
                } else {
                    BodyKind::Form
                }
            },
            content_kind,
        );
        spec.body = if kind == BodyKind::Form {
            HttpBody {
                kind,
                fields: url::form_urlencoded::parse(text.as_bytes())
                    .map(|(n, v)| FormField {
                        name: n.into_owned(),
                        value: v.into_owned(),
                        file: false,
                        enabled: true,
                    })
                    .collect(),
                ..HttpBody::default()
            }
        } else {
            HttpBody {
                kind,
                text,
                ..HttpBody::default()
            }
        };
    }
    spec.method = method.unwrap_or(if spec.body.kind == BodyKind::None {
        HttpMethod::Get
    } else {
        HttpMethod::Post
    });
    if spec.client_cert.is_some() != spec.client_key.is_some() {
        warnings.push("a client certificate needs both --cert and --key (PEM files)".into());
    }
    Ok(CurlImport { spec, warnings })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(name: &str, value: &str) -> HttpHeader {
        HttpHeader {
            name: name.into(),
            value: value.into(),
            enabled: true,
            secret: false,
        }
    }

    #[test]
    fn words_are_split_like_a_shell() {
        assert_eq!(
            split_words("curl -H 'A: b c' \"x\\\"y\" $'l\\n2' a\\ b \\\n -k").unwrap(),
            ["curl", "-H", "A: b c", "x\"y", "l\n2", "a b", "-k"]
        );
        // Windows cmd continuation.
        assert_eq!(split_words("curl ^\r\n -k").unwrap(), ["curl", "-k"]);
        assert!(split_words("curl 'open").is_err());
    }

    #[test]
    fn imports_a_browser_copied_command() {
        let i = import(
            "curl 'https://api.example.com/v1/items?page=2' \\\n  -H 'accept: application/json' \\\n  -H 'authorization: Bearer abc.def' \\\n  -H 'content-type: application/json' \\\n  --data-raw '{\"name\":\"x\"}' \\\n  --compressed",
        )
        .unwrap();
        let s = i.spec;
        assert_eq!(s.method, HttpMethod::Post);
        assert_eq!(s.url, "https://api.example.com/v1/items?page=2");
        assert_eq!(s.auth.kind, AuthKind::Bearer);
        assert_eq!(s.auth.token, "abc.def");
        assert_eq!(s.body.kind, BodyKind::Json);
        assert_eq!(s.body.text, "{\"name\":\"x\"}");
        assert_eq!(s.headers.len(), 2);
        assert_eq!(i.warnings.len(), 1);
    }

    #[test]
    fn imports_forms_users_proxies_and_certs() {
        let s = import(
            "curl -X PUT -u admin:p@ss -F file=@/tmp/a.bin -F 'name=x' -x http://bob:pw@proxy:3128 -E /c.pem:phrase --key /k.pem -k -L -m 5 https://h/u",
        )
        .unwrap()
        .spec;
        assert_eq!(s.method, HttpMethod::Put);
        assert_eq!(
            (s.auth.username.as_str(), s.auth.password.as_str()),
            ("admin", "p@ss")
        );
        assert_eq!(s.body.kind, BodyKind::Multipart);
        assert!(s.body.fields[0].file && s.body.fields[0].value == "/tmp/a.bin");
        let p = s.proxy.unwrap();
        assert_eq!(
            (p.url.as_str(), p.username.as_str(), p.password.as_str()),
            ("http://proxy:3128", "bob", "pw")
        );
        assert_eq!(s.client_cert.as_deref(), Some("/c.pem"));
        assert_eq!(s.key_passphrase, "phrase");
        assert!(!s.verify_tls && s.follow_redirects);
        assert_eq!(s.timeout_ms, 5_000);
        // A form body and -G.
        let s = import("curl -G -d q=1 --data-urlencode 'w=a b' http://h/s")
            .unwrap()
            .spec;
        assert_eq!(s.url, "http://h/s?q=1&w=a+b");
        assert_eq!(s.method, HttpMethod::Get);
        let s = import("curl -d a=1 -d b=2 http://h").unwrap().spec;
        assert_eq!(s.body.kind, BodyKind::Form);
        assert_eq!(s.body.fields.len(), 2);
        assert!(import("wget http://x").is_err());
        assert!(import("curl -k").is_err());
        assert!(import("curl -X BREW http://x").is_err());
        let s = import("curl https://u:pw@h/x").unwrap().spec;
        assert_eq!(s.url, "https://h/x");
        assert_eq!(s.auth.kind, AuthKind::Basic);
    }

    #[test]
    fn export_hides_secrets_unless_asked_and_round_trips() {
        let spec = HttpSpec {
            method: HttpMethod::Post,
            url: "https://api.example.com/x?api_key=K123&q=1".into(),
            headers: vec![header("X-Trace", "it's"), {
                let mut h = header("X-Api-Key", "SECRETKEY");
                h.secret = true;
                h
            }],
            body: HttpBody {
                kind: BodyKind::Json,
                text: "{\"a\":\"b c\"}".into(),
                ..HttpBody::default()
            },
            auth: HttpAuth {
                kind: AuthKind::Bearer,
                token: "TOKEN123".into(),
                ..HttpAuth::default()
            },
            ..HttpSpec::default()
        };
        let safe = export(&spec, false);
        assert!(!safe.contains("TOKEN123"), "{safe}");
        assert!(!safe.contains("SECRETKEY"), "{safe}");
        assert!(!safe.contains("K123"), "{safe}");
        assert!(safe.contains("{{token}}"));
        let full = export(&spec, true);
        let back = import(&full).unwrap().spec;
        assert_eq!(back.url, spec.url);
        assert_eq!(back.method, HttpMethod::Post);
        assert_eq!(back.auth.token, "TOKEN123");
        assert_eq!(back.body.text, spec.body.text);
        assert!(
            back.headers
                .iter()
                .any(|h| h.name == "X-Trace" && h.value == "it's")
        );
        assert!(
            back.headers
                .iter()
                .any(|h| h.name == "X-Api-Key" && h.secret)
        );
        assert_eq!(
            export(
                &HttpSpec {
                    url: "http://h/".into(),
                    ..HttpSpec::default()
                },
                false
            ),
            "curl http://h/ -L"
        );
    }

    #[test]
    fn config_carries_everything_quoted() {
        let spec = HttpSpec {
            method: HttpMethod::Patch,
            url: "https://h/p".into(),
            headers: vec![header("X-A", "a \"q\" \\ b"), header("X-Empty", "")],
            body: HttpBody {
                kind: BodyKind::Text,
                text: "@not-a-file\nline2".into(),
                ..HttpBody::default()
            },
            auth: HttpAuth {
                kind: AuthKind::Basic,
                username: "u".into(),
                password: "p\"w".into(),
                ..HttpAuth::default()
            },
            verify_tls: false,
            proxy: Some(HttpProxy {
                url: "socks5h://p:1080".into(),
                username: "pu".into(),
                password: "pp".into(),
            }),
            ..HttpSpec::default()
        };
        let c = config(&spec).unwrap();
        assert!(c.contains("request = \"PATCH\"\n"));
        assert!(c.contains("header = \"X-A: a \\\"q\\\" \\\\ b\"\n"), "{c}");
        assert!(c.contains("header = \"X-Empty;\"\n"));
        assert!(c.contains("data-raw = \"@not-a-file\\nline2\"\n"));
        assert!(c.contains("user = \"u:p\\\"w\"\n"));
        assert!(c.contains("insecure\n"));
        assert!(c.contains("proxy-user = \"pu:pp\"\n"));
        assert!(c.contains("location\n"));
        let mut head = spec.clone();
        head.method = HttpMethod::Head;
        assert!(config(&head).unwrap().contains("\nhead\n"));
        // The script itself never contains the request.
        let line = script().body();
        assert!(!line.contains("https://h/p") && line.contains("--config -"));
    }

    #[test]
    fn multipart_paths_with_curl_syntax_are_refused() {
        let spec = HttpSpec {
            url: "http://h".into(),
            body: HttpBody {
                kind: BodyKind::Multipart,
                fields: vec![FormField {
                    name: "f".into(),
                    value: "/tmp/a;type=x".into(),
                    file: true,
                    enabled: true,
                }],
                ..HttpBody::default()
            },
            ..HttpSpec::default()
        };
        assert!(config(&spec).is_err());
    }

    /// Recorded from curl 8.5 (Ubuntu 24.04), HTTPS with a redirect; the
    /// HTTP/2 frame lines carry the token and must not reach the log.
    const RUN_OK: &str = "@exit\n0\n@meta\ncode=200\nversion=2\ndns=0.004211\nconnect=0.021503\ntls=0.061874\npre=0.061990\nstart=0.120055\ntotal=0.121230\nip=93.184.215.14\nport=443\nredirects=1\nurl=https://example.com/final?token=abcdef\nctype=application/json\nsize=17\nverify=0\n@certs\n\n@endcerts\n@headers\nHTTP/2 301 \r\nlocation: /final?token=abcdef\r\ncontent-length: 0\r\n\r\nHTTP/2 200 \r\ncontent-type: application/json\r\nx-id: 7\r\n\r\n@stderr\n* Host example.com:443 was resolved.\n*   Trying 93.184.215.14:443...\n* Connected to example.com (93.184.215.14) port 443\n* ALPN: curl offers h2,http/1.1\n* SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384 / X25519 / RSASSA-PSS\n* ALPN: server accepted h2\n* Server certificate:\n*  subject: CN=example.com\n*  issuer: C=US; O=DigiCert Inc; CN=DigiCert Global G3 TLS ECC SHA384 2020 CA1\n*  SSL certificate verify ok.\n* [HTTP/2] [1] [authorization: Bearer SUPERSECRET]\n> GET / HTTP/2\n> Authorization: Bearer SUPERSECRET\n< HTTP/2 301\n* Connection #0 to host example.com left intact\n\n@size\n17\n@body_base\neyJvayI6dHJ1ZSwibiI6MX0=\n@end\n";

    #[test]
    fn parses_a_recorded_https_run() {
        let spec = HttpSpec {
            url: "https://example.com/".into(),
            auth: HttpAuth {
                kind: AuthKind::Bearer,
                token: "SUPERSECRET".into(),
                ..HttpAuth::default()
            },
            ..HttpSpec::default()
        };
        let r = parse_output(RUN_OK, &spec, &secret_values(&spec));
        assert!(r.failure.is_none(), "{:?}", r.failure);
        assert_eq!(r.status, Some(200));
        assert_eq!(r.reason.as_deref(), Some("OK"));
        assert_eq!(r.http_version.as_deref(), Some("HTTP/2"));
        assert_eq!(r.body, "{\"ok\":true,\"n\":1}");
        assert_eq!(r.body_bytes, 17);
        assert!(!r.body_truncated);
        assert_eq!(r.redirects, ["https://example.com/final?token=***"]);
        assert_eq!(r.effective_url, "https://example.com/final?token=***");
        assert_eq!(r.remote_address.as_deref(), Some("93.184.215.14:443"));
        assert_eq!(r.timings.dns_ms, Some(4.2));
        assert_eq!(r.timings.connect_ms, Some(17.3));
        assert_eq!(r.timings.tls_ms, Some(40.4));
        assert!(r.headers.iter().any(|h| h.name == "x-id" && h.value == "7"));
        let tls = r.tls.unwrap();
        assert_eq!(tls.protocol.as_deref(), Some("TLS 1.3"));
        assert_eq!(tls.cipher.as_deref(), Some("TLS_AES_256_GCM_SHA384"));
        assert_eq!(tls.alpn.as_deref(), Some("h2"));
        assert!(tls.verified);
        let log = r.log.join("\n");
        assert!(!log.contains("SUPERSECRET"), "{log}");
        assert!(log.contains("Connected to example.com"));
    }

    #[test]
    fn parses_failures() {
        let spec = HttpSpec {
            url: "https://nope.invalid/".into(),
            ..HttpSpec::default()
        };
        // curl 7.68 (Ubuntu 20.04): unknown host, no %{http_version}… output.
        let out = "@exit\n6\n@meta\ncode=000\nversion=0\ndns=0.000000\nconnect=0.000000\ntls=0.000000\npre=0.000000\nstart=0.000000\ntotal=0.012000\nip=\nport=0\nredirects=0\nurl=https://nope.invalid/\nctype=\nsize=0\nverify=0\n@certs\n%{certs}\n@endcerts\n@headers\n@stderr\n* Could not resolve host: nope.invalid\ncurl: (6) Could not resolve host: nope.invalid\n\n@size\n0\n@body_base\n@end\n";
        let r = parse_output(out, &spec, &[]);
        let f = r.failure.unwrap();
        assert_eq!(f.code, "dns");
        assert!(f.message.contains("Could not resolve host"));
        assert_eq!(r.status, None);
        // Self-signed, verification on (curl 7.88, Debian 12).
        let out = "@exit\n60\n@meta\ncode=000\n@headers\n@stderr\n* SSL certificate problem: self-signed certificate\ncurl: (60) SSL certificate problem: self-signed certificate\n@size\n0\n@body_base\n@end\n";
        let r = parse_output(out, &spec, &[]);
        assert_eq!(r.failure.unwrap().code, "tls");
        assert_eq!(
            r.tls.unwrap().verify_error.as_deref(),
            Some("self-signed certificate")
        );
        // Missing curl, refused, timeout, cut answer.
        assert_eq!(
            parse_output("@missing\ncurl\n", &spec, &[])
                .failure
                .unwrap()
                .code,
            "missing_tool"
        );
        assert_eq!(
            exit_failure(7, "Failed to connect to h port 1: Connection refused").code,
            "refused"
        );
        assert_eq!(exit_failure(28, "Operation timed out").code, "timeout");
        assert_eq!(
            parse_output("@headers\n", &spec, &[]).failure.unwrap().code,
            "failed"
        );
    }

    #[test]
    fn plain_http_with_raw_body_and_head() {
        let spec = HttpSpec {
            url: "http://h/".into(),
            ..HttpSpec::default()
        };
        let out = "@exit\n0\n@meta\ncode=404\nversion=1.1\n@headers\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\n\r\n@stderr\n@size\n3000000\n@body_raw\nnot found\n@end\n";
        let r = parse_output(out, &spec, &[]);
        assert_eq!(r.status, Some(404));
        assert_eq!(r.reason.as_deref(), Some("Not Found"));
        assert_eq!(r.body, "not found");
        assert!(r.body_truncated);
        assert!(r.tls.is_none());
        let mut head = spec.clone();
        head.method = HttpMethod::Head;
        assert_eq!(parse_output(out, &head, &[]).body, "");
    }

    #[test]
    fn secret_values_and_masking() {
        let spec = HttpSpec {
            auth: HttpAuth {
                kind: AuthKind::Basic,
                username: "user".into(),
                password: "hunter22".into(),
                ..HttpAuth::default()
            },
            headers: vec![header("Cookie", "sid=abcdef"), header("X-Plain", "visible")],
            ..HttpSpec::default()
        };
        let v = secret_values(&spec);
        assert!(v.contains(&"hunter22".to_owned()));
        assert!(v.contains(&"sid=abcdef".to_owned()));
        assert!(!v.contains(&"visible".to_owned()));
        assert_eq!(mask("pw hunter22 sid=abcdef", &v), "pw *** ***");
        assert!(is_secret_header("X-Gitlab-Token"));
        assert!(!is_secret_header("Accept"));
    }
}
