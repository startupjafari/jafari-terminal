//! The diagnostics from **this computer** (ТЗ §10 «Local Machine»).
//!
//! Ping and traceroute use the system's own utilities (ICMP needs raw
//! sockets, which a desktop app must not ask administrator rights for),
//! started directly — never through a shell — with validated arguments.
//! DNS, TCP port checks, the route lookup and the TLS check are done in
//! Rust (own DNS client, tokio, rustls): nothing to install, same result on
//! Windows, macOS and Linux.

use std::net::{IpAddr, SocketAddr};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::net::TcpStream;

use super::diag::{
    DiagRequest, DiagResult, DnsResult, DnsType, PortProbe, PortState, PortsResult, RouteResult,
    parse_ports, ping_result, tool_failure, trace_result,
};
use super::parse::{DnsAnswer, Os};
use super::tls::{self, TlsReport};
use super::{NetFailure, NetSource, dnswire, ms};
use crate::CoreResult;

/// Parallel connects of one port scan.
const SCAN_PARALLEL: usize = 64;

/// Whether `program` is an executable on `PATH` (no process started).
pub fn on_path(program: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else {
        return false;
    };
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.COM;.BAT;.CMD".into())
            .split(';')
            .map(str::to_ascii_lowercase)
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&path).any(|dir| {
        exts.iter()
            .any(|e| dir.join(format!("{program}{e}")).is_file())
    })
}

/// Runs a utility (no shell), its stdout and stderr together, bounded in
/// time; killed when the caller gives up (cancel).
async fn utility(program: &str, args: &[String], deadline: Duration) -> Result<String, NetFailure> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // Stable English output where the utility honours it.
        .env("LC_ALL", "C");
    #[cfg(windows)]
    {
        // No console window flashing up.
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            NetFailure::new(
                "missing_tool",
                format!("{program} is not installed on this computer"),
            )
        } else {
            NetFailure::new("io", format!("{program}: {e}"))
        }
    })?;
    let out = tokio::time::timeout(deadline, child.wait_with_output())
        .await
        .map_err(|_| {
            NetFailure::new(
                "timeout",
                format!("{program} did not finish in {} s", deadline.as_secs()),
            )
        })?
        .map_err(|e| NetFailure::new("io", e.to_string()))?;
    // Windows utilities print in the OEM code page: lossy, the parsers
    // rely on numbers and addresses.
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&err);
    }
    Ok(text)
}

fn is_v6(host: &str) -> bool {
    host.split('%')
        .next()
        .and_then(|h| h.parse::<IpAddr>().ok())
        .is_some_and(|a| a.is_ipv6())
}

/// Runs `req` (validated) here.
pub async fn run(req: &DiagRequest) -> CoreResult<DiagResult> {
    let mut r = DiagResult::new(req.clone(), NetSource::Local);
    let os = Os::local();
    match req {
        DiagRequest::Ping { host, count } => {
            let n = count.to_string();
            let (program, args): (&str, Vec<String>) = match os {
                Os::Windows => (
                    "ping",
                    vec!["-n".into(), n, "-w".into(), "2000".into(), host.clone()],
                ),
                Os::Linux => (
                    "ping",
                    vec!["-c".into(), n, "-W".into(), "2".into(), host.clone()],
                ),
                // `-W` is in milliseconds on macOS and the BSDs; IPv6 is ping6.
                Os::Bsd => (
                    if is_v6(host) { "ping6" } else { "ping" },
                    if is_v6(host) {
                        vec!["-c".into(), n, host.clone()]
                    } else {
                        vec!["-c".into(), n, "-W".into(), "2000".into(), host.clone()]
                    },
                ),
            };
            r.tool_used = Some(program.to_owned());
            match utility(
                program,
                &args,
                Duration::from_secs(u64::from(*count) * 3 + 10),
            )
            .await
            {
                Ok(text) => {
                    let p = ping_result(&text, os, *count);
                    if p.received == 0 {
                        r.failure = tool_failure(&text).or_else(|| {
                            Some(NetFailure::new(
                                "timeout",
                                "no replies (the host is down or ICMP is filtered)",
                            ))
                        });
                    }
                    r.ping = Some(p);
                    r.set_raw(&text);
                }
                Err(f) => r.failure = Some(f),
            }
        }
        DiagRequest::Trace { host, max_hops } => {
            let hops = max_hops.to_string();
            let (program, args): (&str, Vec<String>) = match os {
                Os::Windows => (
                    "tracert",
                    vec![
                        "-d".into(),
                        "-h".into(),
                        hops,
                        "-w".into(),
                        "2000".into(),
                        host.clone(),
                    ],
                ),
                Os::Linux if !on_path("traceroute") && on_path("tracepath") => (
                    "tracepath",
                    vec!["-n".into(), "-m".into(), hops, host.clone()],
                ),
                _ => (
                    if os == Os::Bsd && is_v6(host) {
                        "traceroute6"
                    } else {
                        "traceroute"
                    },
                    vec![
                        "-n".into(),
                        "-q".into(),
                        "2".into(),
                        "-w".into(),
                        "2".into(),
                        "-m".into(),
                        hops,
                        host.clone(),
                    ],
                ),
            };
            r.tool_used = Some(program.to_owned());
            match utility(program, &args, Duration::from_secs(240)).await {
                Ok(text) => {
                    let t = trace_result(&text);
                    if t.hops.is_empty() {
                        r.failure = tool_failure(&text).or_else(|| {
                            Some(NetFailure::new(
                                "failed",
                                text.lines().next().unwrap_or("no hops").to_owned(),
                            ))
                        });
                    }
                    r.trace = Some(t);
                    r.set_raw(&text);
                }
                Err(f) => r.failure = Some(f),
            }
        }
        DiagRequest::Dns {
            name,
            record_type,
            server,
        } => {
            r.tool_used = Some("dns".to_owned());
            match dns(name, *record_type, server.as_deref()).await {
                Ok((d, raw)) => {
                    r.set_raw(&raw);
                    r.dns = Some(d);
                }
                Err(f) => r.failure = Some(f),
            }
        }
        DiagRequest::Ports {
            host,
            ports,
            timeout_ms,
        } => {
            r.tool_used = Some("tcp".to_owned());
            let list = parse_ports(ports)?;
            match scan(host, &list, Duration::from_millis(u64::from(*timeout_ms))).await {
                Ok(p) => {
                    r.set_raw(
                        &p.probes
                            .iter()
                            .map(|x| {
                                format!(
                                    "{} {:?} {}",
                                    x.port,
                                    x.state,
                                    x.detail.as_deref().unwrap_or("")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n"),
                    );
                    r.ports = Some(p);
                }
                Err(f) => r.failure = Some(f),
            }
        }
        DiagRequest::Route { destination } => {
            r.tool_used = Some("udp".to_owned());
            match route(destination).await {
                Ok(x) => r.route = Some(x),
                Err(f) => r.failure = Some(f),
            }
        }
        DiagRequest::Tls {
            host,
            port,
            server_name,
        } => {
            r.tool_used = Some("rustls".to_owned());
            let name = server_name.clone().unwrap_or_else(|| host.clone());
            let (report, failure) = tls_check(host, *port, &name).await;
            r.failure = failure;
            r.tls = Some(report);
        }
    }
    Ok(r)
}

// ---- DNS ----------------------------------------------------------------------------

async fn resolve(host: &str, port: u16) -> Result<Vec<SocketAddr>, NetFailure> {
    let h = host.split('%').next().unwrap_or(host);
    if let Ok(ip) = h.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    let found: Vec<SocketAddr> = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| NetFailure::new("dns", format!("{host}: the name lookup timed out")))?
    .map_err(|e| NetFailure::new("dns", format!("{host}: {e}")))?
    .collect();
    if found.is_empty() {
        return Err(NetFailure::new("dns", format!("{host}: no addresses")));
    }
    Ok(found)
}

async fn dns(
    name: &str,
    rtype: DnsType,
    server: Option<&str>,
) -> Result<(DnsResult, String), NetFailure> {
    let query_name = match (rtype, name.parse::<IpAddr>()) {
        (DnsType::Ptr, Ok(ip)) => dnswire::reverse_name(ip),
        _ => name.to_owned(),
    };
    let servers: Vec<SocketAddr> = match server {
        Some(s) => resolve(s, 53).await?.into_iter().take(1).collect(),
        None => dnswire::system_servers()
            .await
            .into_iter()
            .map(|ip| SocketAddr::new(ip, 53))
            .collect(),
    };
    let started = Instant::now();
    let mut result = if servers.is_empty() && matches!(rtype, DnsType::A | DnsType::Aaaa) {
        // No server list readable (Windows without one): the system's own
        // resolver still answers addresses.
        system_addresses(name, rtype).await?
    } else if servers.is_empty() {
        return Err(NetFailure::new(
            "dns",
            "the system DNS servers are unknown here; enter a DNS server",
        ));
    } else {
        let (msg, used) = dnswire::lookup(&servers, &query_name, rtype.code()).await?;
        DnsResult {
            server: Some(used.to_string()),
            status: msg.rcode,
            query_ms: None,
            answers: msg.answers,
        }
    };
    result.query_ms = Some(ms(started.elapsed()));
    let raw = result
        .answers
        .iter()
        .map(|a| {
            format!(
                "{}\t{}\t{}\t{}",
                a.name,
                a.ttl.unwrap_or(0),
                a.record_type,
                a.data
            )
        })
        .chain(std::iter::once(format!(";; status: {}", result.status)))
        .collect::<Vec<_>>()
        .join("\n");
    Ok((result, raw))
}

/// A/AAAA through the operating system's resolver (no TTLs there).
async fn system_addresses(name: &str, rtype: DnsType) -> Result<DnsResult, NetFailure> {
    let want_v6 = rtype == DnsType::Aaaa;
    let found = match resolve(name, 0).await {
        Ok(v) => v,
        Err(f) if f.message.contains("no addresses") => Vec::new(),
        Err(f) => return Err(f),
    };
    let mut answers: Vec<DnsAnswer> = Vec::new();
    for a in found {
        let ip = a.ip();
        let data = ip.to_string();
        if ip.is_ipv6() == want_v6 && !answers.iter().any(|x| x.data == data) {
            answers.push(DnsAnswer {
                name: format!("{}.", name.trim_end_matches('.')),
                record_type: rtype.as_str().to_owned(),
                ttl: None,
                data,
            });
        }
    }
    Ok(DnsResult {
        server: Some("system".to_owned()),
        status: "NOERROR".to_owned(),
        query_ms: None,
        answers,
    })
}

// ---- TCP ----------------------------------------------------------------------------

// ── s7e: Windows port states (ADR-0034) ──
/// Windows does not report a refused connection at once: it retries the SYN
/// after the RST (two more times, about 0.5 s apart, even on loopback), so a
/// closed port answers only after about 2 s. Waiting for less would call it
/// «timeout». There the wait is at least this long; a port that is really
/// filtered still ends as `Timeout`, a refusal as `Closed`.
const WINDOWS_REFUSAL_WINDOW: Duration = Duration::from_millis(2500);

/// How long one connect may take on this OS for a requested `timeout`.
fn connect_deadline(timeout: Duration, windows: bool) -> Duration {
    if windows {
        timeout.max(WINDOWS_REFUSAL_WINDOW)
    } else {
        timeout
    }
}

/// A refusal, also by its Windows codes (`WSAECONNREFUSED`, and
/// `ERROR_CONNECTION_REFUSED` from an overlapped connect), whatever `kind()`
/// the standard library maps them to.
fn is_refused(e: &std::io::Error, windows: bool) -> bool {
    e.kind() == std::io::ErrorKind::ConnectionRefused
        || (windows && matches!(e.raw_os_error(), Some(10061 | 1225)))
}

/// The state of one connect: `None` — no answer before the deadline.
fn classify<T>(r: Option<std::io::Result<T>>, windows: bool) -> (PortState, Option<String>) {
    match r {
        Some(Ok(_)) => (PortState::Open, None),
        Some(Err(e)) if is_refused(&e, windows) => (PortState::Closed, Some(e.to_string())),
        Some(Err(e))
            if e.kind() == std::io::ErrorKind::TimedOut
                || (windows && e.raw_os_error() == Some(10060)) =>
        {
            (PortState::Timeout, Some(e.to_string()))
        }
        Some(Err(e)) => (PortState::Error, Some(e.to_string())),
        None => (PortState::Timeout, None),
    }
}

/// One connect: open, refused, timed out, or another error.
async fn probe(addr: SocketAddr, timeout: Duration) -> PortProbe {
    let started = Instant::now();
    let windows = cfg!(windows);
    let r = tokio::time::timeout(connect_deadline(timeout, windows), TcpStream::connect(addr))
        .await
        .ok();
    let time_ms = Some(ms(started.elapsed()));
    let (state, detail) = classify(r, windows);
    PortProbe {
        port: addr.port(),
        state,
        time_ms,
        detail,
    }
}
// ── end s7e ──

pub(crate) async fn scan(
    host: &str,
    ports: &[u16],
    timeout: Duration,
) -> Result<PortsResult, NetFailure> {
    let ip = resolve(host, 0).await?[0].ip();
    let sem = Arc::new(tokio::sync::Semaphore::new(SCAN_PARALLEL));
    let mut set = tokio::task::JoinSet::new();
    for &p in ports {
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await;
            probe(SocketAddr::new(ip, p), timeout).await
        });
    }
    let mut probes = Vec::with_capacity(ports.len());
    while let Some(p) = set.join_next().await {
        if let Ok(p) = p {
            probes.push(p);
        }
    }
    probes.sort_by_key(|p| p.port);
    let open = u32::try_from(probes.iter().filter(|p| p.state == PortState::Open).count())
        .unwrap_or(u32::MAX);
    Ok(PortsResult {
        address: Some(ip.to_string()),
        probes,
        open,
        distinguishes_timeout: true,
    })
}

// ---- route --------------------------------------------------------------------------

/// The source address the system picks for `destination` (a connected UDP
/// socket sends nothing).
async fn route(destination: &str) -> Result<RouteResult, NetFailure> {
    let addr = resolve(destination, 53).await?[0];
    let bind: SocketAddr = if addr.is_ipv6() {
        "[::]:0"
            .parse()
            .map_err(|_| NetFailure::new("io", "bind"))?
    } else {
        "0.0.0.0:0"
            .parse()
            .map_err(|_| NetFailure::new("io", "bind"))?
    };
    let sock = tokio::net::UdpSocket::bind(bind)
        .await
        .map_err(|e| NetFailure::new("io", e.to_string()))?;
    sock.connect(addr).await.map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NetworkUnreachable
            || e.to_string().to_ascii_lowercase().contains("unreachable")
        {
            "unreachable"
        } else {
            "io"
        };
        NetFailure::new(code, e.to_string())
    })?;
    let src = sock
        .local_addr()
        .map_err(|e| NetFailure::new("io", e.to_string()))?
        .ip();
    Ok(RouteResult {
        address: Some(addr.ip().to_string()),
        gateway: None,
        dev: None,
        src: Some(src.to_string()),
        route: None,
    })
}

// ---- TLS ----------------------------------------------------------------------------

/// TCP, then a verified handshake; the report has the chain even when the
/// check failed.
pub(crate) async fn tls_check(
    host: &str,
    port: u16,
    name: &str,
) -> (TlsReport, Option<NetFailure>) {
    let mut report = TlsReport {
        host: host.to_owned(),
        port,
        server_name: (name.parse::<IpAddr>().is_err()).then(|| name.to_owned()),
        ..TlsReport::default()
    };
    let addrs = match resolve(host, port).await {
        Ok(a) => a,
        Err(f) => return (report, Some(f)),
    };
    let started = Instant::now();
    let tcp =
        match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addrs[..])).await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => return (report, Some(io_failure(&e))),
            Err(_) => {
                return (
                    report,
                    Some(NetFailure::new("timeout", "no TCP connection within 10 s")),
                );
            }
        };
    report.connect_ms = Some(ms(started.elapsed()));
    report.address = tcp.peer_addr().ok().map(|a| a.to_string());
    let (cfg, recorder) = match tls::client_config(false, &[], None) {
        Ok(x) => x,
        Err(f) => return (report, Some(f)),
    };
    let sni = match tls::server_name(name) {
        Ok(n) => n,
        Err(f) => return (report, Some(f)),
    };
    let hs = Instant::now();
    let r = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_rustls::TlsConnector::from(Arc::new(cfg)).connect(sni, tcp),
    )
    .await;
    report.handshake_ms = Some(ms(hs.elapsed()));
    report.chain = recorder.chain();
    match r {
        Err(_) => (
            report,
            Some(NetFailure::new("timeout", "no TLS handshake within 10 s")),
        ),
        Ok(Ok(stream)) => {
            tls::negotiated(stream.get_ref().1, &mut report);
            report.verified = true;
            (report, None)
        }
        Ok(Err(e)) => {
            if let Some(v) = recorder.error() {
                // The handshake got far enough to see the chain: the answer
                // is "not trusted, because …", not a connection failure.
                report.verify_error = Some(tls::describe(&v));
                (report, None)
            } else {
                (report, Some(NetFailure::new("tls", e.to_string())))
            }
        }
    }
}

pub(crate) fn io_failure(e: &std::io::Error) -> NetFailure {
    use std::io::ErrorKind as K;
    let code = match e.kind() {
        K::ConnectionRefused => "refused",
        K::TimedOut => "timeout",
        K::ConnectionReset | K::ConnectionAborted | K::BrokenPipe => "reset",
        K::NetworkUnreachable | K::HostUnreachable => "unreachable",
        _ => "io",
    };
    NetFailure::new(code, e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn scans_open_and_closed_ports_here() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = l.local_addr().unwrap().port();
        let closed = {
            let x = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            x.local_addr().unwrap().port()
        };
        let req = DiagRequest::Ports {
            host: "127.0.0.1".into(),
            ports: format!("{open},{closed}"),
            // Short on purpose: Windows retries a refused SYN for about 2 s;
            // the probe's own refusal window (ADR-0034) still says `Closed`.
            timeout_ms: 300,
        }
        .validated()
        .unwrap();
        let r = run(&req).await.unwrap();
        let p = r.ports.unwrap();
        assert_eq!(p.open, 1);
        let st = |port| p.probes.iter().find(|x| x.port == port).unwrap().state;
        assert_eq!(st(open), PortState::Open);
        assert_eq!(st(closed), PortState::Closed);
        assert!(r.raw.contains(&open.to_string()));
    }

    #[test]
    fn windows_waits_out_its_syn_retries() {
        let short = Duration::from_millis(300);
        assert_eq!(connect_deadline(short, false), short);
        assert_eq!(connect_deadline(short, true), WINDOWS_REFUSAL_WINDOW);
        let long = Duration::from_secs(8);
        assert_eq!(connect_deadline(long, true), long);
    }

    #[test]
    fn port_states_by_error() {
        use std::io::{Error, ErrorKind};
        let st = |r: Option<std::io::Result<()>>, w| classify(r, w).0;
        assert_eq!(st(Some(Ok(())), false), PortState::Open);
        assert_eq!(st(None, true), PortState::Timeout);
        assert_eq!(
            st(Some(Err(Error::from(ErrorKind::ConnectionRefused))), false),
            PortState::Closed
        );
        assert_eq!(
            st(Some(Err(Error::from(ErrorKind::TimedOut))), false),
            PortState::Timeout
        );
        // Windows codes, by number (WSAECONNREFUSED, ERROR_CONNECTION_REFUSED,
        // WSAETIMEDOUT): only read as such on Windows.
        for code in [10061, 1225] {
            assert_eq!(
                st(Some(Err(Error::from_raw_os_error(code))), true),
                PortState::Closed
            );
        }
        assert_eq!(
            st(Some(Err(Error::from_raw_os_error(10060))), true),
            PortState::Timeout
        );
        assert_eq!(
            st(Some(Err(Error::other("unreachable"))), true),
            PortState::Error
        );
    }

    #[tokio::test]
    async fn route_gives_a_source_address() {
        let r = run(&DiagRequest::Route {
            destination: "127.0.0.1".into(),
        })
        .await
        .unwrap();
        let ro = r.route.unwrap();
        assert_eq!(ro.src.as_deref(), Some("127.0.0.1"));
        assert_eq!(ro.address.as_deref(), Some("127.0.0.1"));
    }

    #[tokio::test]
    async fn a_missing_utility_is_said_so() {
        let f = utility("jt-no-such-tool-xyz", &[], Duration::from_secs(5))
            .await
            .unwrap_err();
        assert_eq!(f.code, "missing_tool");
    }

    /// A server that speaks no TLS: the check fails cleanly, no chain.
    #[tokio::test]
    async fn non_tls_server_fails_cleanly() {
        use tokio::io::AsyncWriteExt;
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = l.accept().await {
                let _ = s.write_all(b"HTTP/1.0 400 Bad Request\r\n\r\n").await;
            }
        });
        let (r, f) = tls_check("127.0.0.1", port, "127.0.0.1").await;
        assert!(!r.verified);
        assert!(r.chain.is_empty());
        let f = f.unwrap();
        assert!(f.code == "tls" || f.code == "reset", "{f:?}");
    }

    #[tokio::test]
    async fn refused_tls_is_a_connection_failure() {
        let port = {
            let x = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            x.local_addr().unwrap().port()
        };
        let (_, f) = tls_check("127.0.0.1", port, "localhost").await;
        assert_eq!(f.unwrap().code, "refused");
    }
}
