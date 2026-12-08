//! Network Manager (ТЗ §10) and HTTP / API client (ТЗ §11), ADR-0025.
//!
//! - [`overview`] — interfaces with addresses, MTU, speed and counters,
//!   routes, DNS settings: read from `/sys`, `/proc` and `ip -o`, polled
//!   traffic counters.
//! - [`ports`] — listening ports and connections with their processes
//!   (`ss`, else `netstat`).
//! - [`diag`] — ping, traceroute/tracepath/mtr, DNS lookup, TCP port check
//!   and range scan, route lookup, TLS handshake — run **on the server**
//!   through the registry, every value quoted ([`super::shell`]).
//! - [`local`] — the same tools from **this computer**, in Rust (no system
//!   utilities are started on the desktop).
//! - [`http`] — the HTTP client: from this computer with hyper + rustls
//!   (phase timings, TLS details), from the server with `curl` whose options,
//!   secrets included, travel on stdin (`--config -`), never on its command
//!   line. [`curl`] imports and exports cURL commands.
//! - [`store`] — history and collections (SQLite `settings` rows, no
//!   migration); tokens and passwords only in the secret store.

pub mod curl;
pub mod diag;
pub mod dnswire;
pub mod http;
pub mod local;
pub mod overview;
pub mod parse;
pub mod ports;
pub mod store;
pub mod tls;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::CommandDef;
use crate::{Core, CoreError, CoreResult};

// ---- registry --------------------------------------------------------------

/// Interfaces, addresses, routes, DNS (on open and «Обновить»).
pub static NET_OVERVIEW: CommandDef =
    CommandDef::read("net.overview", "Сетевые интерфейсы, маршруты и DNS")
        .with_timeout(Duration::from_secs(15))
        .with_limit(2 * 1024 * 1024);

/// Interface counters, polled while the network overview is open.
pub static NET_TRAFFIC: CommandDef = CommandDef::read("net.traffic", "Трафик интерфейсов")
    .with_timeout(Duration::from_secs(10))
    .with_limit(512 * 1024)
    .polled();

/// Sockets with their processes (a busy server has many: generous cap).
pub static NET_PORTS: CommandDef = CommandDef::read("net.ports", "Порты и соединения")
    .with_timeout(Duration::from_secs(20))
    .with_limit(16 * 1024 * 1024);

pub static NET_PING: CommandDef = CommandDef::read("net.ping", "Ping с сервера")
    .with_timeout(Duration::from_secs(60))
    .with_limit(256 * 1024);

pub static NET_TRACE: CommandDef = CommandDef::read("net.trace", "Трассировка с сервера")
    .with_timeout(Duration::from_secs(180))
    .with_limit(256 * 1024);

pub static NET_DNS: CommandDef = CommandDef::read("net.dns", "DNS-запрос с сервера")
    .with_timeout(Duration::from_secs(30))
    .with_limit(256 * 1024);

pub static NET_PORT_CHECK: CommandDef =
    CommandDef::read("net.port_check", "Проверка TCP-портов с сервера")
        .with_timeout(Duration::from_secs(300))
        .with_limit(256 * 1024);

pub static NET_ROUTE: CommandDef = CommandDef::read("net.route", "Маршрут до адреса")
    .with_timeout(Duration::from_secs(20))
    .with_limit(64 * 1024);

pub static NET_TLS: CommandDef = CommandDef::read("net.tls", "Проверка TLS с сервера")
    .with_timeout(Duration::from_secs(30))
    .with_limit(512 * 1024);

/// An HTTP request made by the server (`curl`). A read: it does not change
/// the server, whatever the request does to the API it calls.
pub static NET_HTTP: CommandDef = CommandDef::read("net.http", "HTTP-запрос с сервера")
    .with_timeout(Duration::from_secs(150))
    .with_limit(8 * 1024 * 1024);

// ---- shared types ------------------------------------------------------------

/// Where a tool runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum NetSource {
    /// This computer.
    Local,
    /// The connected SSH server.
    Server,
}

/// A failure that is the answer, not an error (DNS name unknown, refused,
/// timed out, bad certificate): shown in the result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetFailure {
    /// Stable: `dns`, `refused`, `timeout`, `unreachable`, `tls`, `proxy`,
    /// `protocol`, `reset`, `io`, `missing_tool`, `failed`.
    pub code: String,
    pub message: String,
}

impl NetFailure {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

/// A server tool that is not installed: the UI names it.
pub(crate) fn missing_tool(tool: &str) -> CoreError {
    CoreError::domain_with(
        "net.tool_missing",
        format!("{tool} is not installed on the server"),
        serde_json::json!({ "tool": tool }),
    )
}

/// A host name or an IP address (optionally with a `%zone`): what may be
/// handed to a tool as its target. Never starts with `-`, no spaces, no
/// shell or URL syntax.
pub fn check_host(field: &str, value: &str) -> CoreResult<String> {
    let v = value.trim();
    let ok = !v.is_empty()
        && v.len() <= 253
        && !v.starts_with('-')
        && !v.starts_with('.')
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '%'));
    if ok {
        Ok(v.to_owned())
    } else {
        Err(CoreError::invalid(
            field,
            "expected a host name or an IP address",
        ))
    }
}

/// Milliseconds with one decimal.
pub(crate) fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 10_000.0).round() / 10.0
}

/// Markers of a script's output: `@name` lines split it into sections.
pub(crate) fn sections(output: &str) -> std::collections::HashMap<&str, Vec<&str>> {
    let mut map = std::collections::HashMap::new();
    let mut current: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(name) = line.strip_prefix('@').filter(|n| {
            n.starts_with(|c: char| c.is_ascii_lowercase())
                && n.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        }) {
            current = Some(name);
            map.entry(name).or_insert_with(Vec::new);
            continue;
        }
        if let Some(name) = current {
            map.entry(name).or_insert_with(Vec::new).push(line);
        }
    }
    map
}

/// Standard base64 (Basic and proxy authorization).
pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Standard base64, whitespace ignored; `None` when it is not base64.
pub(crate) fn base64_decode(text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact)
        .ok()
}

fn u32_ms(d: Duration) -> u32 {
    u32::try_from(d.as_millis()).unwrap_or(u32::MAX)
}

// ---- Core --------------------------------------------------------------------

impl Core {
    /// Interfaces, addresses, routes and DNS of the server (ТЗ §10).
    pub async fn net_overview(&self, session_id: &str) -> CoreResult<overview::NetOverview> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &NET_OVERVIEW,
                overview::script(),
                super::RunOptions::default(),
            )
            .await?;
        Ok(overview::parse(&out.stdout, super::ops::now_ms()))
    }

    /// Interface counters (the UI turns two into rates).
    pub async fn net_traffic(&self, session_id: &str) -> CoreResult<overview::NetTraffic> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &NET_TRAFFIC,
                overview::traffic_script(),
                super::RunOptions::default(),
            )
            .await?;
        Ok(overview::parse_traffic(&out.stdout, super::ops::now_ms()))
    }

    /// Ports and connections with their processes. `sudo`: through
    /// passwordless sudo, to see every process's sockets.
    pub async fn net_ports(
        &self,
        session_id: &str,
        scope: ports::PortScope,
        sudo: bool,
    ) -> CoreResult<ports::NetPorts> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &NET_PORTS,
                ports::script(scope),
                super::RunOptions {
                    sudo: if sudo {
                        super::Sudo::NonInteractive
                    } else {
                        super::Sudo::No
                    },
                    ..Default::default()
                },
            )
            .await?;
        Ok(ports::parse(
            &out.stdout,
            out.truncated,
            sudo,
            super::ops::now_ms(),
        ))
    }

    /// One diagnostic from this computer or from the server.
    pub async fn net_diagnose(
        &self,
        source: NetSource,
        session_id: Option<&str>,
        request: diag::DiagRequest,
    ) -> CoreResult<diag::DiagResult> {
        let request = request.validated()?;
        let started = std::time::Instant::now();
        let at = super::ops::now_ms();
        let mut result = match source {
            NetSource::Local => local::run(&request).await?,
            NetSource::Server => {
                let sid = session_id
                    .ok_or_else(|| CoreError::invalid("sessionId", "a server is needed"))?;
                diag::run_on_server(self, sid, &request).await?
            }
        };
        result.source = source;
        result.started_at = at;
        result.duration_ms = u32_ms(started.elapsed());
        if let (NetSource::Server, Some(sid)) = (source, session_id) {
            result.server = self
                .remote()
                .target(self.sessions(), sid)
                .await
                .map(|t| t.profile_name)
                .ok();
        }
        if let Err(e) = store::record_diag(self, &result).await {
            tracing::warn!(error = %e, "diagnostics history not written");
        }
        Ok(result)
    }

    /// Sends an HTTP request (ТЗ §11) and records it in the history
    /// (without secrets).
    pub async fn http_send(&self, req: http::HttpSendRequest) -> CoreResult<http::HttpResponse> {
        let started = super::ops::now_ms();
        let mut spec = req.spec.clone();
        http::validate(&spec)?;
        // Secrets kept for a saved request fill what the UI left blank.
        if let Some(id) = req.saved_id.as_deref() {
            store::fill_secrets(self, id, &mut spec).await?;
        }
        let response = match req.source {
            NetSource::Local => http::send_local(&spec).await,
            NetSource::Server => {
                let sid = req
                    .session_id
                    .as_deref()
                    .ok_or_else(|| CoreError::invalid("sessionId", "a server is needed"))?;
                curl::send_on_server(self, sid, &spec).await?
            }
        };
        if req.record_history {
            let target = match (req.source, req.session_id.as_deref()) {
                (NetSource::Server, Some(sid)) => self
                    .remote()
                    .target(self.sessions(), sid)
                    .await
                    .map(|t| t.profile_name)
                    .ok(),
                _ => None,
            };
            if let Err(e) =
                store::record_history(self, &req.spec, req.source, target, started, &response).await
            {
                tracing::warn!(error = %e, "http history not written");
            }
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_checked() {
        for ok in [
            "example.com",
            "10.0.0.1",
            "2001:db8::1",
            "fe80::1%eth0",
            "db_1.internal",
            " web-01 ",
        ] {
            assert!(check_host("host", ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "-oProxyCommand=x",
            "a b",
            "a;b",
            "$(id)",
            "`id`",
            "a/b",
            "http://x",
            ".hidden",
            &"a".repeat(254),
        ] {
            assert!(check_host("host", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sections_split_by_marker() {
        let s = sections("@a\n1\n2\n@b_c\n@d\nx\r\n@route4\n@1\n");
        assert_eq!(s["a"], ["1", "2"]);
        assert!(s["b_c"].is_empty());
        assert_eq!(s["d"], ["x"]);
        assert_eq!(s["route4"], ["@1"]);
    }

    #[test]
    fn every_net_command_is_a_bounded_read() {
        for d in [
            &NET_OVERVIEW,
            &NET_TRAFFIC,
            &NET_PORTS,
            &NET_PING,
            &NET_TRACE,
            &NET_DNS,
            &NET_PORT_CHECK,
            &NET_ROUTE,
            &NET_TLS,
            &NET_HTTP,
        ] {
            assert_eq!(
                d.kind,
                super::super::registry::CommandKind::Read,
                "{}",
                d.id
            );
            assert!(d.id.starts_with("net."));
            assert!(super::super::registry::find(d.id).is_some(), "{}", d.id);
        }
    }
}
