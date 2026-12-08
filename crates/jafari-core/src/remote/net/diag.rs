//! Network Diagnostics (ТЗ §10): ping, traceroute, DNS lookup, TCP port
//! check and range scan, route lookup, TLS check — typed requests, typed
//! results with the raw output beside them.
//!
//! On a server every tool is a registry command whose script is fixed text
//! with the user's values quoted ([`Cmd::arg`]/[`Cmd::operand`]) or passed
//! as positional parameters (`set -- …`, then `"$1"`): nothing typed by the
//! user is ever shell syntax. Every value is validated first (a host never
//! starts with `-`, ports are numbers, counts are bounded).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::parse::{self, DnsAnswer, Os, PingReply, TraceHop};
use super::tls::{self, TlsReport};
use super::{NetFailure, NetSource, check_host, missing_tool, sections};
use crate::remote::RunOptions;
use crate::remote::registry::CommandDef;
use crate::remote::shell::{Cmd, Script};
use crate::{Core, CoreError, CoreResult};

/// Most ports one check may probe («разрешённые диапазоны»: a bounded
/// connect scan, not a sweep of the Internet).
pub const MAX_PORTS: usize = 1024;
/// Raw output kept in a result (the parsed data is the point).
pub const RAW_LIMIT: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "UPPERCASE")]
#[ts(export)]
pub enum DnsType {
    A,
    Aaaa,
    Mx,
    Txt,
    Ns,
    Cname,
    Soa,
    Ptr,
    Srv,
    Caa,
}

impl DnsType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::Aaaa => "AAAA",
            Self::Mx => "MX",
            Self::Txt => "TXT",
            Self::Ns => "NS",
            Self::Cname => "CNAME",
            Self::Soa => "SOA",
            Self::Ptr => "PTR",
            Self::Srv => "SRV",
            Self::Caa => "CAA",
        }
    }

    fn nslookup_flag(self) -> &'static str {
        match self {
            Self::A => "-type=A",
            Self::Aaaa => "-type=AAAA",
            Self::Mx => "-type=MX",
            Self::Txt => "-type=TXT",
            Self::Ns => "-type=NS",
            Self::Cname => "-type=CNAME",
            Self::Soa => "-type=SOA",
            Self::Ptr => "-type=PTR",
            Self::Srv => "-type=SRV",
            Self::Caa => "-type=CAA",
        }
    }
}

/// One diagnostic, as the UI asks for it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "tool", rename_all = "camelCase")]
#[ts(export)]
pub enum DiagRequest {
    Ping {
        host: String,
        count: u32,
    },
    Trace {
        host: String,
        #[serde(rename = "maxHops")]
        max_hops: u32,
    },
    Dns {
        name: String,
        #[serde(rename = "recordType")]
        record_type: DnsType,
        /// A resolver to ask instead of the system's.
        server: Option<String>,
    },
    /// TCP connect to each port: `22,80,443,8000-8100`.
    Ports {
        host: String,
        ports: String,
        #[serde(rename = "timeoutMs")]
        timeout_ms: u32,
    },
    /// Which route, gateway, interface and source address reach a destination.
    Route {
        destination: String,
    },
    Tls {
        host: String,
        port: u16,
        /// SNI and the name checked, when not `host`.
        #[serde(rename = "serverName")]
        server_name: Option<String>,
    },
}

impl DiagRequest {
    pub fn tool(&self) -> &'static str {
        match self {
            Self::Ping { .. } => "ping",
            Self::Trace { .. } => "trace",
            Self::Dns { .. } => "dns",
            Self::Ports { .. } => "ports",
            Self::Route { .. } => "route",
            Self::Tls { .. } => "tls",
        }
    }

    /// What it targets, for the history list.
    pub fn target(&self) -> String {
        match self {
            Self::Ping { host, .. } | Self::Trace { host, .. } => host.clone(),
            Self::Dns {
                name, record_type, ..
            } => format!("{name} {}", record_type.as_str()),
            Self::Ports { host, ports, .. } => format!("{host}:{ports}"),
            Self::Route { destination } => destination.clone(),
            Self::Tls { host, port, .. } => format!("{host}:{port}"),
        }
    }

    /// Checked and normalized (trimmed hosts, bounded numbers).
    pub fn validated(self) -> CoreResult<Self> {
        Ok(match self {
            Self::Ping { host, count } => Self::Ping {
                host: check_host("host", &host)?,
                count: bounded("count", count, 1, 20)?,
            },
            Self::Trace { host, max_hops } => Self::Trace {
                host: check_host("host", &host)?,
                max_hops: bounded("maxHops", max_hops, 1, 64)?,
            },
            Self::Dns {
                name,
                record_type,
                server,
            } => Self::Dns {
                name: check_dns_name(&name)?,
                record_type,
                server: match server.as_deref().map(str::trim) {
                    None | Some("") => None,
                    Some(s) => Some(check_host("server", s)?),
                },
            },
            Self::Ports {
                host,
                ports,
                timeout_ms,
            } => {
                let list = parse_ports(&ports)?;
                Self::Ports {
                    host: check_host("host", &host)?,
                    ports: format_ports(&list),
                    timeout_ms: bounded("timeoutMs", timeout_ms, 200, 10_000)?,
                }
            }
            Self::Route { destination } => Self::Route {
                destination: check_host("destination", &destination)?,
            },
            Self::Tls {
                host,
                port,
                server_name,
            } => {
                if port == 0 {
                    return Err(CoreError::invalid("port", "must be 1–65535"));
                }
                Self::Tls {
                    host: check_host("host", &host)?,
                    port,
                    server_name: match server_name.as_deref().map(str::trim) {
                        None | Some("") => None,
                        Some(s) => Some(check_host("serverName", s)?),
                    },
                }
            }
        })
    }
}

fn bounded(field: &str, v: u32, min: u32, max: u32) -> CoreResult<u32> {
    if (min..=max).contains(&v) {
        Ok(v)
    } else {
        Err(CoreError::invalid(field, format!("must be {min}–{max}")))
    }
}

/// A DNS name to look up: a host name (`_sip._tcp` labels allowed), an IP
/// address for PTR, or `*.example.com`.
fn check_dns_name(value: &str) -> CoreResult<String> {
    let v = value.trim();
    let ok = !v.is_empty()
        && v.len() <= 253
        && !v.starts_with('-')
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '*'));
    if ok {
        Ok(v.to_owned())
    } else {
        Err(CoreError::invalid(
            "name",
            "expected a DNS name or an IP address",
        ))
    }
}

/// `22, 80,443 8000-8010` → sorted unique ports, at most [`MAX_PORTS`].
pub fn parse_ports(spec: &str) -> CoreResult<Vec<u16>> {
    let bad = |why: &str| CoreError::invalid("ports", why.to_owned());
    let mut out = std::collections::BTreeSet::new();
    for part in spec
        .split([',', ' ', ';'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (a.trim(), b.trim()),
            None => (part, part),
        };
        let (Ok(a), Ok(b)) = (a.parse::<u16>(), b.parse::<u16>()) else {
            return Err(bad("expected port numbers and ranges like 22,80,8000-8010"));
        };
        if a == 0 || b < a {
            return Err(bad("ports are 1–65535, ranges go low-high"));
        }
        if usize::from(b - a) >= MAX_PORTS || out.len() + usize::from(b - a) >= MAX_PORTS {
            return Err(bad("at most 1024 ports per check"));
        }
        out.extend(a..=b);
    }
    if out.is_empty() {
        return Err(bad("no ports given"));
    }
    Ok(out.into_iter().collect())
}

/// The canonical text of a port list (ranges folded).
pub fn format_ports(ports: &[u16]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut i = 0;
    while i < ports.len() {
        let start = ports[i];
        let mut end = start;
        while i + 1 < ports.len() && ports[i + 1] == end + 1 {
            i += 1;
            end = ports[i];
        }
        parts.push(if start == end {
            start.to_string()
        } else {
            format!("{start}-{end}")
        });
        i += 1;
    }
    parts.join(",")
}

// ---- results ----------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PingResult {
    pub address: Option<String>,
    pub transmitted: u32,
    pub received: u32,
    pub loss_percent: f64,
    pub min_ms: Option<f64>,
    pub avg_ms: Option<f64>,
    pub max_ms: Option<f64>,
    pub replies: Vec<PingReply>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TraceResult {
    pub destination: Option<String>,
    pub hops: Vec<TraceHop>,
    /// The last hop is the destination.
    pub reached: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DnsResult {
    /// The resolver that answered, when known.
    pub server: Option<String>,
    /// `NOERROR`, `NXDOMAIN`, `SERVFAIL` …
    pub status: String,
    pub query_ms: Option<f64>,
    pub answers: Vec<DnsAnswer>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PortState {
    Open,
    /// Refused (or, where the tool cannot tell, refused or filtered).
    Closed,
    /// No answer within the timeout: filtered or the host is down.
    Timeout,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PortProbe {
    pub port: u16,
    pub state: PortState,
    pub time_ms: Option<f64>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PortsResult {
    pub address: Option<String>,
    pub probes: Vec<PortProbe>,
    pub open: u32,
    /// The tool tells refused from timed out.
    pub distinguishes_timeout: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RouteResult {
    /// The address the destination resolved to.
    pub address: Option<String>,
    pub gateway: Option<String>,
    pub dev: Option<String>,
    /// The source address the system would use.
    pub src: Option<String>,
    /// The route as the system printed it (server).
    pub route: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiagResult {
    pub id: String,
    pub request: DiagRequest,
    pub source: NetSource,
    /// The server's profile name (server source).
    pub server: Option<String>,
    #[ts(type = "number")]
    pub started_at: i64,
    pub duration_ms: u32,
    /// The utility that ran (`ping`, `tracepath`, `dig`, `nc` …), or the
    /// built-in implementation (`rust`).
    pub tool_used: Option<String>,
    /// The check could not give an answer, and why.
    pub failure: Option<NetFailure>,
    pub ping: Option<PingResult>,
    pub trace: Option<TraceResult>,
    pub dns: Option<DnsResult>,
    pub ports: Option<PortsResult>,
    pub route: Option<RouteResult>,
    pub tls: Option<TlsReport>,
    /// The tool's own output (capped at [`RAW_LIMIT`]).
    pub raw: String,
}

impl DiagResult {
    pub fn new(request: DiagRequest, source: NetSource) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            request,
            source,
            server: None,
            started_at: 0,
            duration_ms: 0,
            tool_used: None,
            failure: None,
            ping: None,
            trace: None,
            dns: None,
            ports: None,
            route: None,
            tls: None,
            raw: String::new(),
        }
    }

    pub fn set_raw(&mut self, raw: &str) {
        self.raw = cap(raw, RAW_LIMIT);
    }
}

pub(crate) fn cap(s: &str, limit: usize) -> String {
    if s.len() <= limit {
        return s.to_owned();
    }
    let mut end = limit;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…", &s[..end])
}

// ---- shared result building (server and local) ------------------------------------------

/// Ping output → result; `count` probes were asked for.
pub fn ping_result(output: &str, os: Os, count: u32) -> PingResult {
    let mut replies: Vec<PingReply> = Vec::new();
    let mut address = None;
    let mut transmitted = None;
    for l in output.lines() {
        if address.is_none() {
            address = parse::destination(l);
        }
        if let Some(t) = parse::ping_transmitted(l) {
            transmitted = Some(t);
        }
        if let Some(r) = parse::ping_line(l, os) {
            // A sequence answered twice counts once.
            if r.seq.is_some() && replies.iter().any(|p| p.seq == r.seq) {
                continue;
            }
            replies.push(r);
        }
    }
    let transmitted = transmitted.unwrap_or(count).max(1);
    let received = u32::try_from(replies.len())
        .unwrap_or(u32::MAX)
        .min(transmitted);
    let times: Vec<f64> = replies.iter().map(|r| r.time_ms).collect();
    let (min, max, avg) = if times.is_empty() {
        (None, None, None)
    } else {
        let min = times.iter().copied().fold(f64::INFINITY, f64::min);
        let max = times.iter().copied().fold(0.0, f64::max);
        #[allow(clippy::cast_precision_loss)]
        let avg = times.iter().sum::<f64>() / times.len() as f64;
        (Some(min), Some(max), Some((avg * 1000.0).round() / 1000.0))
    };
    PingResult {
        address,
        transmitted,
        received,
        loss_percent: (f64::from(transmitted - received) * 1000.0 / f64::from(transmitted)).round()
            / 10.0,
        min_ms: min,
        avg_ms: avg,
        max_ms: max,
        replies,
    }
}

/// Why a ping or traceroute gave nothing, from its text.
pub fn tool_failure(output: &str) -> Option<NetFailure> {
    let lower = output.to_ascii_lowercase();
    let line = || {
        output
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .chars()
            .take(300)
            .collect::<String>()
    };
    if lower.contains("unknown host")
        || lower.contains("name or service not known")
        || lower.contains("bad address")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("cannot resolve")
        || lower.contains("could not find host")
        || lower.contains("no address associated")
        || lower.contains("cannot handle \"host\"")
    {
        Some(NetFailure::new("dns", line()))
    } else if lower.contains("operation not permitted")
        || lower.contains("permission denied")
        || lower.contains("must be root")
    {
        Some(NetFailure::new("permission", line()))
    } else if lower.contains("network is unreachable") || lower.contains("no route to host") {
        Some(NetFailure::new("unreachable", line()))
    } else {
        None
    }
}

pub fn trace_result(output: &str) -> TraceResult {
    let destination = output.lines().find_map(parse::destination);
    let hops = parse::trace_hops(output);
    let reached = match (&destination, hops.last()) {
        (Some(d), Some(h)) => h.addresses.iter().any(|a| a == d),
        _ => false,
    };
    TraceResult {
        destination,
        hops,
        reached,
    }
}

pub fn dns_result(l: parse::Lookup) -> (DnsResult, Option<NetFailure>) {
    let failure = l
        .timed_out
        .then(|| NetFailure::new("timeout", "no DNS server answered"));
    (
        DnsResult {
            server: l.server,
            status: l.status.unwrap_or_else(|| {
                if l.timed_out {
                    "TIMEOUT".to_owned()
                } else {
                    "NOERROR".to_owned()
                }
            }),
            query_ms: l.query_ms,
            answers: l.answers,
        },
        failure,
    )
}

/// `ip route get`: `8.8.8.8 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 1000`.
pub fn route_line(text: &str) -> RouteResult {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("cache"))
        .unwrap_or("");
    let t: Vec<&str> = line.split_whitespace().collect();
    let get = |k: &str| {
        t.iter()
            .position(|x| *x == k)
            .and_then(|i| t.get(i + 1))
            .map(|s| (*s).to_owned())
    };
    RouteResult {
        address: t.first().and_then(|a| parse::ip_token(a)),
        gateway: get("via"),
        dev: get("dev"),
        src: get("src"),
        route: (!line.is_empty()).then(|| line.to_owned()),
    }
}

// ---- server ----------------------------------------------------------------------------

/// The server script for `req` (validated) and its registry command.
pub fn server_script(req: &DiagRequest) -> CoreResult<(&'static CommandDef, Script)> {
    use super::{NET_DNS, NET_PING, NET_PORT_CHECK, NET_ROUTE, NET_TLS, NET_TRACE};
    Ok(match req {
        DiagRequest::Ping { host, count } => {
            // `-w`: a deadline for the whole run (iputils and BusyBox alike).
            let deadline = count * 2 + 3;
            (
                &NET_PING,
                Script::new()
                    .raw("if command -v ping >/dev/null 2>&1; then echo @tool; echo ping; echo @out;")
                    .cmd(
                        Cmd::new("ping")
                            .flag("-c")
                            .arg(count.to_string())?
                            .flag("-w")
                            .arg(deadline.to_string())?
                            .operand(host)?,
                    )
                    .raw("2>&1; rc=$?; else echo @missing; echo ping; rc=0; fi; echo @exit; echo $rc"),
            )
        }
        DiagRequest::Trace { host, max_hops } => (
            &NET_TRACE,
            Script::new()
                .raw("if command -v traceroute >/dev/null 2>&1; then echo @tool; echo traceroute; echo @out;")
                .cmd(
                    Cmd::new("traceroute")
                        .flag("-n")
                        .flag("-q")
                        .flag("2")
                        .flag("-w")
                        .flag("2")
                        .flag("-m")
                        .arg(max_hops.to_string())?
                        .operand(host)?,
                )
                .raw("2>&1; rc=$?; elif command -v tracepath >/dev/null 2>&1; then echo @tool; echo tracepath; echo @out;")
                .cmd(
                    Cmd::new("tracepath")
                        .flag("-n")
                        .flag("-m")
                        .arg(max_hops.to_string())?
                        .operand(host)?,
                )
                .raw("2>&1; rc=$?; else echo @missing; echo traceroute; rc=0; fi; echo @exit; echo $rc"),
        ),
        DiagRequest::Dns {
            name,
            record_type,
            server,
        } => {
            let ptr_ip = *record_type == DnsType::Ptr && name.parse::<std::net::IpAddr>().is_ok();
            let mut dig = Cmd::new("dig")
                .flag("+noall")
                .flag("+answer")
                .flag("+comments")
                .flag("+stats")
                .flag("+time=3")
                .flag("+tries=2");
            if let Some(s) = server {
                dig = dig.arg(format!("@{s}"))?;
            }
            dig = if ptr_ip {
                dig.flag("-x").arg(name)?
            } else {
                dig.flag("-t").flag(record_type.as_str()).flag("-q").arg(name)?
            };
            let mut ns = Cmd::new("nslookup")
                .flag(record_type.nslookup_flag())
                .operand(name)?;
            if let Some(s) = server {
                ns = ns.operand(s)?;
            }
            let mut s = Script::new()
                .raw("if command -v dig >/dev/null 2>&1; then echo @tool; echo dig; echo @out;")
                .cmd(dig)
                .raw("2>&1; rc=$?; elif command -v nslookup >/dev/null 2>&1; then echo @tool; echo nslookup; echo @out;")
                .cmd(ns)
                .raw("2>&1; rc=$?;");
            // Without dig and nslookup: the system resolver answers A/AAAA.
            if matches!(record_type, DnsType::A | DnsType::Aaaa) && server.is_none() {
                s = s
                    .raw("elif command -v getent >/dev/null 2>&1; then echo @tool; echo getent; echo @out;")
                    .cmd(Cmd::new("getent").flag("ahosts").operand(name)?)
                    .raw("2>&1; rc=$?;");
            }
            (
                &NET_DNS,
                s.raw("else echo @missing; echo dig; rc=0; fi; echo @exit; echo $rc"),
            )
        }
        DiagRequest::Ports {
            host,
            ports,
            timeout_ms,
        } => {
            let list = parse_ports(ports)?;
            let secs = timeout_ms.div_ceil(1000).max(1);
            let mut set = Cmd::new("--").arg(secs.to_string())?.operand(host)?;
            for p in list {
                set = set.arg(p.to_string())?;
            }
            (
                &NET_PORT_CHECK,
                Script::new()
                    .raw("set")
                    .cmd(set)
                    .raw(
                        "; w=$1; h=$2; shift 2; \
                         if command -v bash >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then t=bash; \
                         elif command -v nc >/dev/null 2>&1; then t=nc; \
                         else echo @missing; echo nc; exit 0; fi; \
                         echo @tool; echo $t; echo @out; n=0; \
                         for p in \"$@\"; do \
                         if [ $t = bash ]; then \
                         ( e=$(timeout \"$w\" bash -c 'exec 3<>\"/dev/tcp/$0/$1\"' \"$h\" \"$p\" 2>&1 </dev/null); rc=$?; echo \"$p $rc $(printf %s \"$e\" | head -n 1)\" ) & \
                         else \
                         ( nc -z -w \"$w\" \"$h\" \"$p\" </dev/null >/dev/null 2>&1; echo \"$p $?\" ) & \
                         fi; \
                         n=$((n+1)); if [ $n -ge 32 ]; then wait; n=0; fi; \
                         done; wait; echo @end",
                    ),
            )
        }
        DiagRequest::Route { destination } => {
            let is_ip = destination
                .split('%')
                .next()
                .is_some_and(|a| a.parse::<std::net::IpAddr>().is_ok());
            let s = Script::new().raw("set").cmd(Cmd::new("--").operand(destination)?);
            let s = if is_ip {
                s.raw("; a=$1;")
            } else {
                s.raw("; a=$(getent ahosts \"$1\" 2>/dev/null | awk 'NR==1{print $1}');")
            };
            (
                &NET_ROUTE,
                s.raw(
                    " echo @addr; echo \"$a\"; \
                     if ! command -v ip >/dev/null 2>&1; then echo @missing; echo ip; \
                     elif [ -n \"$a\" ]; then echo @tool; echo ip; echo @out; ip route get \"$a\" 2>&1; fi; echo @end",
                ),
            )
        }
        DiagRequest::Tls {
            host,
            port,
            server_name,
        } => {
            let connect = if host.contains(':') {
                format!("[{host}]:{port}")
            } else {
                format!("{host}:{port}")
            };
            let name = server_name.as_deref().unwrap_or(host);
            let mut c = Cmd::new("openssl")
                .flag("s_client")
                .flag("-connect")
                .arg(connect)?
                .flag("-showcerts");
            c = if name.parse::<std::net::IpAddr>().is_ok() {
                c.flag("-verify_ip").arg(name)?
            } else {
                c.flag("-servername")
                    .arg(name)?
                    .flag("-verify_hostname")
                    .arg(name)?
            };
            (
                &NET_TLS,
                Script::new()
                    .raw("if command -v openssl >/dev/null 2>&1; then echo @tool; echo openssl; echo @out;")
                    .cmd(c)
                    .raw("</dev/null 2>&1; rc=$?; else echo @missing; echo openssl; rc=0; fi; echo @exit; echo $rc"),
            )
        }
    })
}

/// Server output → result.
pub fn parse_server(req: &DiagRequest, output: &str, result: &mut DiagResult) -> CoreResult<()> {
    let s = sections(output);
    if let Some(m) = s.get("missing") {
        let tool = m.first().copied().unwrap_or("tool");
        return Err(missing_tool(tool));
    }
    result.tool_used = s
        .get("tool")
        .and_then(|t| t.first())
        .map(|t| (*t).to_owned());
    let body = s.get("out").map(|l| l.join("\n")).unwrap_or_default();
    result.set_raw(&body);
    let exit: Option<i32> = s
        .get("exit")
        .and_then(|l| l.first())
        .and_then(|x| x.trim().parse().ok());
    match req {
        DiagRequest::Ping { count, .. } => {
            let p = ping_result(&body, Os::Linux, *count);
            if p.received == 0 {
                result.failure = tool_failure(&body).or_else(|| {
                    Some(NetFailure::new(
                        "timeout",
                        "no replies (the host is down or ICMP is filtered)",
                    ))
                });
            }
            result.ping = Some(p);
        }
        DiagRequest::Trace { .. } => {
            let t = trace_result(&body);
            if t.hops.is_empty() {
                result.failure = tool_failure(&body)
                    .or_else(|| Some(NetFailure::new("failed", first_line(&body))));
            }
            result.trace = Some(t);
        }
        DiagRequest::Dns {
            name, record_type, ..
        } => {
            let lookup = match result.tool_used.as_deref() {
                Some("dig") => parse::dig(&body),
                Some("getent") => parse::getent(&body, name, Some(*record_type == DnsType::Aaaa)),
                _ => parse::nslookup(&body),
            };
            let (dns, failure) = dns_result(lookup);
            result.failure = failure;
            if result.failure.is_none() && exit.unwrap_or(0) != 0 && dns.answers.is_empty() {
                // getent's exit 2 = not found (already NXDOMAIN); anything
                // else is the tool failing.
                if result.tool_used.as_deref() != Some("getent") {
                    result.failure = Some(NetFailure::new("failed", first_line(&body)));
                }
            }
            result.dns = Some(dns);
        }
        DiagRequest::Ports { .. } => {
            let bash = result.tool_used.as_deref() == Some("bash");
            let mut probes: Vec<PortProbe> =
                body.lines().filter_map(|l| port_line(l, bash)).collect();
            probes.sort_by_key(|p| p.port);
            probes.dedup_by_key(|p| p.port);
            let open = u32::try_from(probes.iter().filter(|p| p.state == PortState::Open).count())
                .unwrap_or(u32::MAX);
            if probes.is_empty() {
                result.failure = Some(NetFailure::new("failed", "no port was checked"));
            }
            result.ports = Some(PortsResult {
                address: None,
                probes,
                open,
                distinguishes_timeout: bash,
            });
        }
        DiagRequest::Route { destination } => {
            let addr = s
                .get("addr")
                .and_then(|l| l.first())
                .map(|a| a.trim().to_owned())
                .filter(|a| !a.is_empty());
            let Some(addr) = addr else {
                result.failure = Some(NetFailure::new(
                    "dns",
                    format!("{destination}: the name does not resolve on the server"),
                ));
                return Ok(());
            };
            let mut r = route_line(&body);
            if r.route.as_deref().is_some_and(|l| {
                let x = l.to_ascii_lowercase();
                x.starts_with("rtnetlink") || x.contains("unreachable") || x.starts_with("error")
            }) {
                result.failure = Some(NetFailure::new(
                    "unreachable",
                    r.route.clone().unwrap_or_default(),
                ));
            }
            r.address = Some(addr);
            result.route = Some(r);
        }
        DiagRequest::Tls {
            host,
            port,
            server_name,
        } => {
            let mut report = TlsReport {
                host: host.clone(),
                port: *port,
                server_name: Some(server_name.clone().unwrap_or_else(|| host.clone()))
                    .filter(|n| n.parse::<std::net::IpAddr>().is_err()),
                ..TlsReport::default()
            };
            tls::parse_s_client(&body, &mut report);
            // The PEM blocks are in `chain`; the raw view keeps the rest.
            result.set_raw(&strip_pem(&body));
            if report.chain.is_empty() && report.protocol.is_none() {
                result.failure = tls::s_client_failure(&body)
                    .or_else(|| Some(NetFailure::new("failed", first_line(&body))));
            }
            result.tls = Some(report);
        }
    }
    Ok(())
}

/// `22 0 ` (bash: 0 open, 124 timed out, else refused/unreachable with the
/// message) or `22 0` (nc: 0 open, else closed or filtered).
fn port_line(line: &str, bash: bool) -> Option<PortProbe> {
    let mut t = line.splitn(3, ' ');
    let port: u16 = t.next()?.parse().ok()?;
    let rc: i32 = t.next()?.trim().parse().ok()?;
    let msg = t.next().map(str::trim).filter(|m| !m.is_empty());
    let state = match rc {
        0 => PortState::Open,
        124 if bash => PortState::Timeout,
        _ => {
            let m = msg.unwrap_or("").to_ascii_lowercase();
            if m.contains("timed out") {
                PortState::Timeout
            } else if bash && !m.is_empty() && !m.contains("refused") {
                PortState::Error
            } else {
                PortState::Closed
            }
        }
    };
    let detail = msg.map(|m| {
        // `bash: line 1: connect: Connection refused` → the reason only.
        m.rsplit(": ")
            .next()
            .unwrap_or(m)
            .chars()
            .take(200)
            .collect()
    });
    Some(PortProbe {
        port,
        state,
        time_ms: None,
        detail,
    })
}

fn first_line(s: &str) -> String {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("no output")
        .chars()
        .take(300)
        .collect()
}

fn strip_pem(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut inside = false;
    for l in s.lines() {
        if l.trim() == "-----BEGIN CERTIFICATE-----" {
            inside = true;
            out.push_str("[certificate]\n");
            continue;
        }
        if l.trim() == "-----END CERTIFICATE-----" {
            inside = false;
            continue;
        }
        if !inside {
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

/// Runs a validated request on the server.
pub async fn run_on_server(
    core: &Core,
    session_id: &str,
    req: &DiagRequest,
) -> CoreResult<DiagResult> {
    let (def, script) = server_script(req)?;
    let out = core
        .remote()
        .run(
            core.sessions(),
            session_id,
            def,
            script,
            RunOptions::default(),
        )
        .await?;
    let mut result = DiagResult::new(req.clone(), NetSource::Server);
    parse_server(req, &out.stdout, &mut result)?;
    if out.truncated {
        result.raw.push_str("\n… (output cut)");
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req_ping() -> DiagRequest {
        DiagRequest::Ping {
            host: "example.com".into(),
            count: 4,
        }
    }

    #[test]
    fn requests_are_validated() {
        assert!(req_ping().validated().is_ok());
        assert!(
            DiagRequest::Ping {
                host: "-oProxyCommand=x".into(),
                count: 4
            }
            .validated()
            .is_err()
        );
        assert!(
            DiagRequest::Ping {
                host: "a.b".into(),
                count: 0
            }
            .validated()
            .is_err()
        );
        assert!(
            DiagRequest::Trace {
                host: "a.b".into(),
                max_hops: 65
            }
            .validated()
            .is_err()
        );
        assert!(
            DiagRequest::Dns {
                name: "_sip._tcp.example.com".into(),
                record_type: DnsType::Srv,
                server: Some(" ".into())
            }
            .validated()
            .is_ok()
        );
        assert!(
            DiagRequest::Dns {
                name: "a;b".into(),
                record_type: DnsType::A,
                server: None
            }
            .validated()
            .is_err()
        );
        assert!(
            DiagRequest::Tls {
                host: "x".into(),
                port: 0,
                server_name: None
            }
            .validated()
            .is_err()
        );
        let p = DiagRequest::Ports {
            host: "h".into(),
            ports: "443, 22 80-82".into(),
            timeout_ms: 1000,
        }
        .validated()
        .unwrap();
        assert_eq!(
            p,
            DiagRequest::Ports {
                host: "h".into(),
                ports: "22,80-82,443".into(),
                timeout_ms: 1000
            }
        );
    }

    #[test]
    fn port_lists() {
        assert_eq!(parse_ports("22").unwrap(), [22]);
        assert_eq!(parse_ports("1-3,2,10").unwrap(), [1, 2, 3, 10]);
        assert!(parse_ports("").is_err());
        assert!(parse_ports("0").is_err());
        assert!(parse_ports("70000").is_err());
        assert!(parse_ports("9-1").is_err());
        assert!(parse_ports("1-65535").is_err());
        assert!(parse_ports("1-1024").is_ok());
        assert!(parse_ports("1-1000,2000-2100").is_err());
        assert!(parse_ports("$(id)").is_err());
        assert_eq!(format_ports(&[1, 2, 3, 5, 7, 8]), "1-3,5,7-8");
    }

    #[test]
    fn every_script_quotes_the_user_values() {
        let hostile = [
            DiagRequest::Dns {
                name: "*.example.com".into(),
                record_type: DnsType::Txt,
                server: Some("1.1.1.1".into()),
            },
            DiagRequest::Ports {
                host: "db".into(),
                ports: "5432".into(),
                timeout_ms: 1500,
            },
            DiagRequest::Route {
                destination: "example.com".into(),
            },
            DiagRequest::Tls {
                host: "2001:db8::1".into(),
                port: 443,
                server_name: Some("example.com".into()),
            },
        ];
        for r in hostile {
            let (def, s) = server_script(&r).unwrap();
            assert!(def.id.starts_with("net."));
            let body = s.body();
            assert!(!body.contains("sudo"), "{body}");
            let line = s
                .command_line(crate::remote::shell::SudoWrap::None)
                .unwrap();
            assert!(line.starts_with("sh -c '"));
        }
        let (_, s) = server_script(&DiagRequest::Dns {
            name: "*.example.com".into(),
            record_type: DnsType::Txt,
            server: None,
        })
        .unwrap();
        // The glob is quoted: the shell never expands it.
        assert!(s.body().contains("'*.example.com'"));
        let (_, s) = server_script(&DiagRequest::Ports {
            host: "db".into(),
            ports: "22,80".into(),
            timeout_ms: 1500,
        })
        .unwrap();
        assert!(s.body().starts_with("set -- 2 db 22 80 ;"));
        let (_, s) = server_script(&DiagRequest::Tls {
            host: "2001:db8::1".into(),
            port: 8443,
            server_name: None,
        })
        .unwrap();
        assert!(s.body().contains("-connect '[2001:db8::1]:8443'"));
        assert!(s.body().contains("-verify_ip 2001:db8::1"));
    }

    /// The scripts run under a real `sh`: the port loop and its parser agree.
    #[cfg(unix)]
    #[test]
    fn the_port_script_runs_under_sh() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let open = l.local_addr().unwrap().port();
        let closed = {
            let x = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            x.local_addr().unwrap().port()
        };
        let req = DiagRequest::Ports {
            host: "127.0.0.1".into(),
            ports: format!("{open},{closed}"),
            timeout_ms: 1000,
        };
        let (_, s) = server_script(&req).unwrap();
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(
                s.command_line(crate::remote::shell::SudoWrap::None)
                    .unwrap(),
            )
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        if text.contains("@missing") {
            return; // Neither bash+timeout nor nc on this machine.
        }
        parse_server(&req, &text, &mut r).unwrap();
        let p = r.ports.unwrap();
        assert_eq!(p.probes.len(), 2, "{text}");
        let state = |port| p.probes.iter().find(|x| x.port == port).unwrap().state;
        assert_eq!(state(open), PortState::Open, "{text}");
        assert_ne!(state(closed), PortState::Open, "{text}");
        assert_eq!(p.open, 1);
        drop(l);
    }

    #[test]
    fn ping_on_a_server() {
        let out = "@tool\nping\n@out\nPING example.com (93.184.216.34) 56(84) bytes of data.
64 bytes from 93.184.216.34: icmp_seq=1 ttl=56 time=88.1 ms
64 bytes from 93.184.216.34: icmp_seq=2 ttl=56 time=87.9 ms
64 bytes from 93.184.216.34: icmp_seq=4 ttl=56 time=90.0 ms

--- example.com ping statistics ---
4 packets transmitted, 3 received, 25% packet loss, time 3004ms
rtt min/avg/max/mdev = 87.9/88.6/90.0/0.9 ms
@exit\n1\n";
        let mut r = DiagResult::new(req_ping(), NetSource::Server);
        parse_server(&req_ping(), out, &mut r).unwrap();
        let p = r.ping.unwrap();
        assert_eq!(p.address.as_deref(), Some("93.184.216.34"));
        assert_eq!((p.transmitted, p.received), (4, 3));
        assert_eq!(p.loss_percent, 25.0);
        assert_eq!(p.min_ms, Some(87.9));
        assert_eq!(p.max_ms, Some(90.0));
        assert!(r.failure.is_none());
        assert_eq!(r.tool_used.as_deref(), Some("ping"));
        assert!(r.raw.contains("statistics"));

        let unknown =
            "@tool\nping\n@out\nping: nope.invalid: Name or service not known\n@exit\n2\n";
        let mut r = DiagResult::new(req_ping(), NetSource::Server);
        parse_server(&req_ping(), unknown, &mut r).unwrap();
        assert_eq!(r.failure.unwrap().code, "dns");

        let busybox_down = "@tool\nping\n@out\nPING 10.9.9.9 (10.9.9.9): 56 data bytes\n\n--- 10.9.9.9 ping statistics ---\n4 packets transmitted, 0 packets received, 100% packet loss\n@exit\n1\n";
        let mut r = DiagResult::new(req_ping(), NetSource::Server);
        parse_server(&req_ping(), busybox_down, &mut r).unwrap();
        assert_eq!(r.failure.unwrap().code, "timeout");
        assert_eq!(r.ping.unwrap().loss_percent, 100.0);

        let perm = "@tool\nping\n@out\nping: socktype: SOCK_RAW\nping: socket: Operation not permitted\n@exit\n2\n";
        let mut r = DiagResult::new(req_ping(), NetSource::Server);
        parse_server(&req_ping(), perm, &mut r).unwrap();
        assert_eq!(r.failure.unwrap().code, "permission");

        let missing = "@missing\nping\n@exit\n0\n";
        let mut r = DiagResult::new(req_ping(), NetSource::Server);
        let e = parse_server(&req_ping(), missing, &mut r).unwrap_err();
        assert_eq!(e.code(), "net.tool_missing");
    }

    #[test]
    fn trace_dns_route_ports_tls_on_a_server() {
        let req = DiagRequest::Trace {
            host: "1.1.1.1".into(),
            max_hops: 30,
        };
        let out = "@tool\ntracepath\n@out\n 1?: [LOCALHOST]                      pmtu 1500\n 1:  172.17.0.1                                            0.110ms \n 2:  1.1.1.1                                               9.000ms reached\n     Resume: pmtu 1500 hops 2 back 2 \n@exit\n0\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, out, &mut r).unwrap();
        let t = r.trace.unwrap();
        assert_eq!(t.hops.len(), 2);
        assert_eq!(r.tool_used.as_deref(), Some("tracepath"));

        let req = DiagRequest::Dns {
            name: "example.com".into(),
            record_type: DnsType::A,
            server: None,
        };
        let out = "@tool\ngetent\n@out\n93.184.216.34   STREAM example.com\n93.184.216.34   DGRAM\n@exit\n0\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, out, &mut r).unwrap();
        let d = r.dns.unwrap();
        assert_eq!(d.answers.len(), 1);
        assert_eq!(d.status, "NOERROR");

        let req = DiagRequest::Route {
            destination: "example.com".into(),
        };
        let out = "@addr\n93.184.216.34\n@tool\nip\n@out\n93.184.216.34 via 172.17.0.1 dev eth0 src 172.17.0.2 uid 1000 \n    cache \n@end\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, out, &mut r).unwrap();
        let ro = r.route.unwrap();
        assert_eq!(ro.gateway.as_deref(), Some("172.17.0.1"));
        assert_eq!(ro.dev.as_deref(), Some("eth0"));
        assert_eq!(ro.src.as_deref(), Some("172.17.0.2"));
        assert_eq!(ro.address.as_deref(), Some("93.184.216.34"));
        let unresolved = "@addr\n\n@end\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, unresolved, &mut r).unwrap();
        assert_eq!(r.failure.unwrap().code, "dns");

        let req = DiagRequest::Ports {
            host: "db".into(),
            ports: "22,80,81,5432".into(),
            timeout_ms: 2000,
        };
        let out = "@tool\nbash\n@out\n80 1 bash: connect: Connection refused\n22 0 \n5432 124 \n81 1 bash: connect: No route to host\n@end\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, out, &mut r).unwrap();
        let p = r.ports.unwrap();
        let states: Vec<PortState> = p.probes.iter().map(|x| x.state).collect();
        assert_eq!(
            states,
            [
                PortState::Open,
                PortState::Closed,
                PortState::Error,
                PortState::Timeout
            ]
        );
        assert_eq!(p.probes[1].detail.as_deref(), Some("Connection refused"));
        assert_eq!(p.open, 1);

        let req = DiagRequest::Tls {
            host: "localhost".into(),
            port: 443,
            server_name: None,
        };
        let out = "@tool\nopenssl\n@out\n40C7:error:8000006F:system library:BIO_connect:Connection refused:../crypto/bio/bio_sock2.c:114:calling connect()\nconnect:errno=111\n@exit\n1\n";
        let mut r = DiagResult::new(req.clone(), NetSource::Server);
        parse_server(&req, out, &mut r).unwrap();
        assert_eq!(r.failure.unwrap().code, "refused");
    }

    #[test]
    fn raw_output_is_capped() {
        let big = "x".repeat(RAW_LIMIT * 2);
        let mut r = DiagResult::new(req_ping(), NetSource::Local);
        r.set_raw(&big);
        assert!(r.raw.len() < RAW_LIMIT + 8);
        assert_eq!(cap("привет", 3), "п\n…");
    }
}
