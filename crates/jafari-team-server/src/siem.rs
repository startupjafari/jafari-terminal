//! Streaming export of the audit log to the customer's SIEM (TD-008, T2/T3):
//! syslog RFC 5424 over TCP (optionally TLS) or a JSON webhook.
//!
//! Delivery is at-least-once and in order. The exporter is an outbox reader:
//! the audit table is the outbox, and a single cursor row holds the sequence
//! number delivered last. A node takes the cursor row under a lock, sends the
//! next batch, and moves the cursor in the same transaction — if the node
//! dies in between, the batch is sent again by whoever takes the cursor next.
//! `SKIP LOCKED` makes the nodes of a cluster take turns instead of queueing.
//!
//! Records written while no SIEM is configured stay behind the cursor and are
//! delivered once one is.

use std::sync::Arc;
use std::time::Duration;

use jafari_team_proto::AuditRecord;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use crate::AppState;
use crate::model::SiemConfig;

const BATCH: i64 = 200;
const IDLE: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BACKOFF_SECS: u64 = 300;

/// `2026-12-09T10:15:00Z` from Unix seconds (proleptic Gregorian, UTC).
pub fn rfc3339(unix: i64) -> String {
    let days = unix.div_euclid(86_400);
    let secs = unix.rem_euclid(86_400);
    // Days-to-civil, Howard Hinnant's algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Syslog severity of a record kind: an emergency CA retirement is
/// critical, failures and refusals are warnings, changes of who can access
/// what are notices, the rest is informational.
fn severity(kind: &str) -> u8 {
    // A CA trusted by every server was cut off because its key leaked.
    if kind == "ca.retire.emergency" {
        2
    } else if kind.ends_with(".failed")
        || kind.ends_with(".refused")
        || kind.ends_with(".denied")
        || kind == "sshd.rejected"
        || kind == "agent.error"
    {
        4
    } else if kind.contains("revoke")
        || kind.starts_with("policy.")
        || kind.starts_with("settings.")
        || kind.starts_with("ca.")
        || kind == "member.deactivate"
        || kind == "member.update"
    {
        5
    } else {
        6
    }
}

/// Printable US-ASCII without spaces, as RFC 5424 header fields require.
fn header_field(s: &str, max: usize) -> String {
    let out: String = s
        .chars()
        .filter(|c| ('!'..='~').contains(c))
        .take(max)
        .collect();
    if out.is_empty() { "-".into() } else { out }
}

/// One RFC 5424 message: facility 13 (log audit), the record kind as MSGID,
/// no structured data, and the record as JSON (the contract's `AuditRecord`)
/// in MSG.
pub fn syslog_message(record: &AuditRecord, hostname: &str) -> String {
    let pri = 13 * 8 + u32::from(severity(&record.kind));
    format!(
        "<{pri}>1 {} {} jafari-team-server - {} - {}",
        rfc3339(record.at),
        header_field(hostname, 255),
        header_field(&record.kind, 32),
        serde_json::to_string(record).unwrap_or_default()
    )
}

/// RFC 6587 octet counting (mandatory over TLS, RFC 5425): `LEN SP MSG`.
pub fn syslog_frame(message: &str) -> Vec<u8> {
    let mut out = format!("{} ", message.len()).into_bytes();
    out.extend_from_slice(message.as_bytes());
    out
}

pub fn webhook_body(space: &str, records: &[AuditRecord]) -> serde_json::Value {
    json!({ "space": space, "records": records })
}

fn split_host_port(target: &str) -> Option<(String, u16)> {
    let (host, port) = target.rsplit_once(':')?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    Some((host.to_owned(), port.parse().ok()?))
}

fn tls_connector() -> Result<tokio_rustls::TlsConnector, String> {
    let mut roots = rustls::RootCertStore::empty();
    // The operating system's trust store: a private CA of the customer is
    // added there, not to this program.
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        // A malformed root in the system store is not ours to fail on.
        let _ = roots.add(cert);
    }
    if roots.is_empty() {
        return Err("no trusted root certificates found on this system".into());
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_rustls::TlsConnector::from(Arc::new(config)))
}

async fn send_syslog(
    cfg: &SiemConfig,
    hostname: &str,
    records: &[AuditRecord],
) -> Result<(), String> {
    let (host, port) = split_host_port(&cfg.target)
        .ok_or_else(|| "the syslog target is not host:port".to_owned())?;
    let mut payload = Vec::new();
    for r in records {
        payload.extend_from_slice(&syslog_frame(&syslog_message(r, hostname)));
    }
    let io = async {
        let tcp = TcpStream::connect((host.as_str(), port))
            .await
            .map_err(|e| format!("connect: {e}"))?;
        if cfg.tls {
            let name = rustls::pki_types::ServerName::try_from(host.clone())
                .map_err(|e| format!("server name: {e}"))?;
            let mut tls = tls_connector()?
                .connect(name, tcp)
                .await
                .map_err(|e| format!("TLS: {e}"))?;
            tls.write_all(&payload)
                .await
                .map_err(|e| format!("write: {e}"))?;
            tls.flush().await.map_err(|e| format!("write: {e}"))?;
            tls.shutdown().await.map_err(|e| format!("close: {e}"))
        } else {
            let mut tcp = tcp;
            tcp.write_all(&payload)
                .await
                .map_err(|e| format!("write: {e}"))?;
            tcp.flush().await.map_err(|e| format!("write: {e}"))?;
            tcp.shutdown().await.map_err(|e| format!("close: {e}"))
        }
    };
    tokio::time::timeout(IO_TIMEOUT, io)
        .await
        .map_err(|_| "timed out".to_owned())?
}

async fn send_webhook(
    state: &AppState,
    cfg: &SiemConfig,
    token: Option<&str>,
    space: &str,
    records: &[AuditRecord],
) -> Result<(), String> {
    let mut request = state
        .http
        .post(&cfg.target)
        .json(&webhook_body(space, records));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    // `without_url`: the error text is logged, and a webhook URL may carry a
    // secret in its path or query. The causes are kept: "error sending
    // request" alone does not say whether TLS or the connection failed.
    let response = request
        .send()
        .await
        .map_err(|e| format!("request: {}", error_chain(&e.without_url())))?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!(
            "the webhook answered {}",
            response.status().as_u16()
        ))
    }
}

/// An error and its causes, `outer: inner: innermost`.
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(c) = cause {
        let part = c.to_string();
        // hyper and reqwest sometimes repeat the inner text in the outer one.
        if !text.contains(&part) {
            text.push_str(": ");
            text.push_str(&part);
        }
        cause = c.source();
    }
    text
}

/// Sends the next batch, if this node gets the cursor. Returns how many
/// records were delivered.
pub async fn run_once(state: &AppState) -> Result<usize, String> {
    let mut tx = state.store.begin().await.map_err(|e| e.to_string())?;
    let Some(cursor) = tx.siem_cursor_lock().await.map_err(|e| e.to_string())? else {
        return Ok(0);
    };
    let Some(space) = tx.space().await.map_err(|e| e.to_string())? else {
        return Ok(0);
    };
    let Some(cfg) = space.siem.clone() else {
        return Ok(0);
    };
    let records = tx
        .audit_after(cursor, BATCH)
        .await
        .map_err(|e| e.to_string())?;
    let Some(last) = records.last() else {
        return Ok(0);
    };
    match cfg.kind.as_str() {
        "syslog" => send_syslog(&cfg, &state.config.public_host(), &records).await?,
        "webhook" => {
            let token = if cfg.token_sealed.is_empty() {
                None
            } else {
                let opened = state
                    .secrets
                    .open("siem:token", &cfg.token_sealed)
                    .map_err(|e| e.to_string())?;
                Some(String::from_utf8_lossy(&opened).into_owned())
            };
            send_webhook(state, &cfg, token.as_deref(), &space.slug, &records).await?;
        }
        other => return Err(format!("unknown SIEM kind `{other}`")),
    }
    tx.siem_cursor_set(last.seq as i64)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(records.len())
}

/// The exporter loop of one node: drains the outbox, idles when it is empty,
/// backs off exponentially (1 s … 5 min) while the SIEM is unreachable.
pub async fn run(state: AppState) {
    let mut failures = 0u32;
    loop {
        match run_once(&state).await {
            Ok(0) => {
                failures = 0;
                tokio::time::sleep(IDLE).await;
            }
            Ok(n) => {
                failures = 0;
                tracing::debug!(records = n, "audit records exported");
            }
            Err(error) => {
                let wait = (1u64 << failures.min(9)).min(MAX_BACKOFF_SECS);
                failures = failures.saturating_add(1);
                tracing::warn!(%error, retry_in_secs = wait, "SIEM export failed");
                tokio::time::sleep(Duration::from_secs(wait)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(kind: &str) -> AuditRecord {
        AuditRecord {
            seq: 42,
            at: 1_796_811_300,
            source: "server".into(),
            kind: kind.into(),
            member_id: Some("m1".into()),
            member_login: Some("alice".into()),
            device_id: None,
            server_id: None,
            server_name: None,
            environment: None,
            details: json!({"serial": 7}),
            hash: "ab".repeat(32),
        }
    }

    #[test]
    fn rfc3339_known_dates() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(rfc3339(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(rfc3339(1_796_811_300), "2026-12-09T10:15:00Z");
        assert_eq!(rfc3339(-1), "1969-12-31T23:59:59Z");
    }

    #[test]
    fn syslog_message_is_rfc5424() {
        let m = syslog_message(&record("certificate.issue"), "team.acme.test");
        let (header, json_part) = m.split_once(" - {").unwrap();
        assert_eq!(
            header,
            "<110>1 2026-12-09T10:15:00Z team.acme.test jafari-team-server - certificate.issue"
        );
        let parsed: AuditRecord = serde_json::from_str(&format!("{{{json_part}")).unwrap();
        assert_eq!(parsed, record("certificate.issue"));
        assert!(json_part.contains("\"memberLogin\":\"alice\""));
        // Severity follows the kind; the facility stays "log audit".
        assert!(syslog_message(&record("member.login.failed"), "h").starts_with("<108>1 "));
        assert!(syslog_message(&record("certificate.revoke"), "h").starts_with("<109>1 "));
        assert!(syslog_message(&record("ca.retire.emergency"), "h").starts_with("<106>1 "));
        // Header fields cannot be broken by odd input.
        let odd = syslog_message(&record("a b\nc"), "ho st");
        assert!(odd.contains(" host jafari-team-server - abc - {"));
    }

    #[test]
    fn frames_count_octets_not_characters() {
        assert_eq!(syslog_frame("abc"), b"3 abc");
        assert_eq!(syslog_frame("é"), "2 é".as_bytes());
    }

    #[test]
    fn webhook_body_shape() {
        let body = webhook_body("acme", &[record("member.login")]);
        assert_eq!(body["space"], "acme");
        assert_eq!(body["records"][0]["seq"], 42);
        assert_eq!(body["records"][0]["kind"], "member.login");
    }

    #[test]
    fn error_chain_keeps_the_causes() {
        #[derive(Debug)]
        struct E(&'static str, Option<Box<E>>);
        impl std::fmt::Display for E {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.0)
            }
        }
        impl std::error::Error for E {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.1.as_deref().map(|e| e as _)
            }
        }
        let e = E(
            "error sending request",
            Some(Box::new(E(
                "client error (Connect)",
                Some(Box::new(E("invalid peer certificate: UnknownIssuer", None))),
            ))),
        );
        assert_eq!(
            error_chain(&e),
            "error sending request: client error (Connect): invalid peer certificate: UnknownIssuer"
        );
    }

    #[test]
    fn host_port_forms() {
        assert_eq!(
            split_host_port("siem.acme.test:6514"),
            Some(("siem.acme.test".into(), 6514))
        );
        assert_eq!(split_host_port("[::1]:514"), Some(("::1".into(), 514)));
        assert_eq!(split_host_port("nohost"), None);
    }
}
