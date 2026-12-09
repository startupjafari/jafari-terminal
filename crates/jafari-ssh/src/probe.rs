//! Connection diagnostics: DNS → TCP → SSH banner → key exchange and host
//! key → authentication methods offered. Each stage is timed; the first
//! failure stops the probe and is reported with a stable code.
//!
//! The probe never authenticates: it asks the server for the `none` method
//! (which every server refuses) only to learn what it would accept. The host
//! key goes through the same [`HostKeyVerifier`] as a real connection, so an
//! untrusted key is reported, never accepted.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::net::TcpStream;
use ts_rs::TS;

use crate::{HostKeyVerifier, Options, ServerKey, SshError, Verification, classify_io, map_russh};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ProbeStage {
    Dns,
    Tcp,
    Banner,
    HostKey,
    Auth,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProbeFailure {
    pub stage: ProbeStage,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProbeReport {
    pub host: String,
    pub port: u16,
    /// Addresses the name resolved to (in resolver order).
    pub addresses: Vec<String>,
    pub dns_ms: Option<f64>,
    /// The address the TCP connection went to.
    pub connected_to: Option<String>,
    pub tcp_ms: Option<f64>,
    /// The server's identification line, e.g. `SSH-2.0-OpenSSH_9.7`.
    pub banner: Option<String>,
    pub handshake_ms: Option<f64>,
    pub host_key: Option<ServerKey>,
    pub verification: Option<Verification>,
    /// Methods the server offers for this user (`publickey`, `password`, …).
    pub auth_methods: Option<Vec<String>>,
    pub failure: Option<ProbeFailure>,
}

impl ProbeReport {
    pub fn ok(&self) -> bool {
        self.failure.is_none()
    }

    fn fail(mut self, stage: ProbeStage, e: &SshError) -> Self {
        self.failure = Some(ProbeFailure {
            stage,
            code: e.code().to_owned(),
            message: e.to_string(),
        });
        self
    }
}

/// Records the presented key and the verdict; accepts only a trusted key.
struct Recorder {
    inner: Arc<dyn HostKeyVerifier>,
    seen: Mutex<Option<(ServerKey, Verification)>>,
}

impl HostKeyVerifier for Recorder {
    fn verify(&self, host: &str, port: u16, key: &ServerKey) -> Verification {
        let v = self.inner.verify(host, port, key);
        *self.seen.lock().unwrap_or_else(|p| p.into_inner()) = Some((key.clone(), v.clone()));
        v
    }
}

fn ms(since: Instant) -> Option<f64> {
    Some((since.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0)
}

/// Longest banner line we keep (RFC 4253 allows 255 bytes).
const BANNER_MAX: usize = 255;

/// Reads the identification line without consuming it (russh reads it again).
async fn peek_banner(stream: &TcpStream, timeout: Duration) -> Result<String, SshError> {
    let mut buf = [0u8; 512];
    let until = Instant::now() + timeout;
    loop {
        let n = tokio::time::timeout_at(until.into(), stream.peek(&mut buf))
            .await
            .map_err(|_| SshError::Timeout(timeout))?
            .map_err(|e| classify_io("server", &e))?;
        if n == 0 {
            return Err(SshError::Disconnected);
        }
        let seen = &buf[..n];
        // Servers may send other lines before the version line.
        if let Some(line) = seen
            .split(|b| *b == b'\n')
            .find(|l| l.starts_with(b"SSH-"))
            .filter(|_| seen.contains(&b'\n'))
        {
            let text: String = String::from_utf8_lossy(line)
                .trim_end_matches('\r')
                .chars()
                .filter(|c| !c.is_control())
                .take(BANNER_MAX)
                .collect();
            return Ok(text);
        }
        if n == buf.len() {
            return Err(SshError::Protocol("no SSH identification line".into()));
        }
        if Instant::now() >= until {
            // Something answered, but not an SSH server (or not yet).
            return Err(if seen.contains(&b'\n') {
                SshError::Protocol("no SSH identification line".into())
            } else {
                SshError::Timeout(timeout)
            });
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Runs the probe. `username` is only used to ask which methods apply.
pub async fn probe(
    host: &str,
    port: u16,
    username: &str,
    opts: &Options,
    verifier: Arc<dyn HostKeyVerifier>,
) -> ProbeReport {
    let mut report = ProbeReport {
        host: host.to_owned(),
        port,
        ..Default::default()
    };
    let timeout = opts.connect_timeout;

    // DNS
    let t = Instant::now();
    let lookup = tokio::time::timeout(timeout, tokio::net::lookup_host((host, port))).await;
    let addrs: Vec<std::net::SocketAddr> = match lookup {
        Err(_) => return report.fail(ProbeStage::Dns, &SshError::Timeout(timeout)),
        Ok(Err(_)) => {
            return report.fail(ProbeStage::Dns, &SshError::Dns(format!("{host}:{port}")));
        }
        Ok(Ok(a)) => a.collect(),
    };
    report.dns_ms = ms(t);
    report.addresses = addrs.iter().map(|a| a.ip().to_string()).collect();
    if addrs.is_empty() {
        return report.fail(ProbeStage::Dns, &SshError::Dns(format!("{host}:{port}")));
    }

    // TCP: the first address that answers, like a real connection.
    let t = Instant::now();
    let mut last = SshError::Unreachable(format!("{host}:{port}"));
    let mut stream = None;
    for addr in &addrs {
        let left = timeout.saturating_sub(t.elapsed());
        match tokio::time::timeout(left, TcpStream::connect(addr)).await {
            Err(_) => {
                last = SshError::Timeout(timeout);
                break;
            }
            Ok(Err(e)) => {
                last = match classify_io(&addr.to_string(), &e) {
                    SshError::Timeout(_) => SshError::Timeout(timeout),
                    other => other,
                }
            }
            Ok(Ok(s)) => {
                report.connected_to = Some(addr.to_string());
                stream = Some(s);
                break;
            }
        }
    }
    let Some(stream) = stream else {
        return report.fail(ProbeStage::Tcp, &last);
    };
    report.tcp_ms = ms(t);
    let _ = stream.set_nodelay(true);

    // Banner
    match peek_banner(&stream, timeout).await {
        Ok(b) => report.banner = Some(b),
        Err(e) => return report.fail(ProbeStage::Banner, &e),
    }

    // Key exchange and host key
    let recorder = Arc::new(Recorder {
        inner: verifier,
        seen: Mutex::new(None),
    });
    let t = Instant::now();
    let handshake = crate::handshake(
        stream,
        host,
        port,
        false,
        opts,
        recorder.clone(),
        None,
        &crate::Auth::Agent,
    )
    .await;
    if let Some((key, v)) = recorder
        .seen
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
    {
        report.host_key = Some(key);
        report.verification = Some(v);
    }
    let mut handle = match handshake {
        Ok(h) => h,
        Err(e) => return report.fail(ProbeStage::HostKey, &e),
    };
    report.handshake_ms = ms(t);

    // Authentication methods (`none` is always refused, with the list).
    let methods = tokio::time::timeout(timeout, handle.authenticate_none(username)).await;
    let result = match methods {
        Err(_) => Err(SshError::Timeout(timeout)),
        Ok(Err(e)) => Err(map_russh(e)),
        Ok(Ok(russh::client::AuthResult::Success)) => Ok(vec!["none".to_owned()]),
        Ok(Ok(russh::client::AuthResult::Failure {
            remaining_methods, ..
        })) => Ok(remaining_methods
            .iter()
            .map(|m| String::from(<&str>::from(m)))
            .collect()),
    };
    let _ = handle
        .disconnect(russh::Disconnect::ByApplication, "diagnostics", "en")
        .await;
    match result {
        Ok(m) => report.auth_methods = Some(m),
        Err(e) => return report.fail(ProbeStage::Auth, &e),
    }
    report
}
