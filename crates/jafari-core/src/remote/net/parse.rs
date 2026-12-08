//! Parsers of what network utilities print — on a server (Linux: iputils,
//! BusyBox, bind-utils) and on this computer (Linux, macOS, Windows). Pure
//! functions over text, tested on recorded output, including Windows in
//! Russian whose words (and, through the OEM code page, letters) differ: the
//! Windows parsers lean on numbers, `=`/`<`, `TTL=` and addresses, never on
//! words.

use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The operating system a utility ran on: options and output differ.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Linux,
    /// macOS and the BSDs.
    Bsd,
    Windows,
}

impl Os {
    /// This computer's.
    pub fn local() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(any(target_os = "linux", target_os = "android")) {
            Self::Linux
        } else {
            Self::Bsd
        }
    }
}

/// `token` as an IP address, with `[]`, `()` and a trailing `:`/`,` removed.
pub(crate) fn ip_token(token: &str) -> Option<String> {
    let t = token
        .trim_end_matches([':', ',', ')', ']'])
        .trim_start_matches(['(', '[']);
    let t = t.trim_end_matches([')', ']']);
    let (addr, zone) = match t.split_once('%') {
        Some((a, z)) => (a, Some(z)),
        None => (t, None),
    };
    addr.parse::<IpAddr>().ok()?;
    Some(match zone {
        Some(z) => format!("{addr}%{z}"),
        None => addr.to_owned(),
    })
}

/// Value after `key` (ASCII, case-insensitive) up to the first char that
/// cannot be part of a number.
pub(crate) fn number_after(line: &str, key: &str) -> Option<f64> {
    let lower = line.to_ascii_lowercase();
    let at = lower.find(key)? + key.len();
    let rest = line.get(at..)?;
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == ','))
        .unwrap_or(rest.len());
    rest[..end].replace(',', ".").parse().ok()
}

// ---- ping ----------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PingReply {
    pub seq: Option<u32>,
    pub from: Option<String>,
    pub ttl: Option<u32>,
    pub time_ms: f64,
}

/// One reply line, `None` for anything else.
///
/// - Linux iputils: `64 bytes from 8.8.8.8: icmp_seq=1 ttl=117 time=12.3 ms`
/// - BusyBox:       `64 bytes from 8.8.8.8: seq=0 ttl=117 time=12.345 ms`
/// - macOS/BSD:     `64 bytes from 8.8.8.8: icmp_seq=0 ttl=117 time=12.345 ms`
/// - Windows:       `Reply from 8.8.8.8: bytes=32 time=12ms TTL=117`,
///   `… time<1ms …`, and other languages (`Ответ от 8.8.8.8: число байт=32 время=12мс TTL=117`).
pub fn ping_line(text: &str, os: Os) -> Option<PingReply> {
    // Duplicates are not answers to a probe of ours.
    if text.contains("DUP!") {
        return None;
    }
    match os {
        Os::Windows => ping_windows(text),
        Os::Linux | Os::Bsd => ping_unix(text),
    }
}

fn ping_unix(text: &str) -> Option<PingReply> {
    let lower = text.to_ascii_lowercase();
    if !lower.contains("bytes from") {
        return None;
    }
    let time_ms = number_after(text, "time=").or_else(|| number_after(text, "time<"))?;
    let seq = number_after(text, "icmp_seq=")
        .or_else(|| number_after(text, "icmp_req="))
        .or_else(|| number_after(text, " seq="))
        .map(|n| n as u32);
    let ttl = number_after(text, "ttl=").map(|n| n as u32);
    // `from 8.8.8.8:` or `from dns.google (8.8.8.8):`
    let after = &text[lower.find("from ")? + 5..];
    let from = after.split_whitespace().take(2).find_map(ip_token);
    Some(PingReply {
        seq,
        from,
        ttl,
        time_ms,
    })
}

/// The time is the one `=N…`/`<N…` with a unit glued to the number
/// (`time=12ms`, `время=12мс`); `bytes=32` and `TTL=117` have none.
fn ping_windows(text: &str) -> Option<PingReply> {
    let mut time_ms = None;
    for token in text.split_whitespace() {
        let Some(at) = token.find(['=', '<']) else {
            continue;
        };
        let rest = &token[at + 1..];
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == ','))
            .unwrap_or(rest.len());
        if end == 0 || end == rest.len() {
            continue;
        }
        if let Ok(v) = rest[..end].replace(',', ".").parse::<f64>() {
            time_ms = Some(v);
            break;
        }
    }
    let time_ms = time_ms?;
    let ttl = number_after(text, "ttl=").map(|n| n as u32);
    let from = text.split_whitespace().find_map(ip_token);
    Some(PingReply {
        seq: None,
        from,
        ttl,
        time_ms,
    })
}

/// `4 packets transmitted, 3 received` / `4 packets transmitted, 3 packets received`.
pub fn ping_transmitted(text: &str) -> Option<u32> {
    let lower = text.to_ascii_lowercase();
    let at = lower.find(" packets transmitted")?;
    lower[..at].split_whitespace().last()?.parse().ok()
}

/// The address a utility probes, from its header:
/// `PING host (1.2.3.4) 56(84) bytes…`, `traceroute to host (1.2.3.4), …`,
/// `Pinging host [1.2.3.4] with…`, `Tracing route to host [1.2.3.4]`.
pub fn destination(header: &str) -> Option<String> {
    if header
        .trim_start()
        .starts_with(|c: char| c.is_ascii_digit())
    {
        return None;
    }
    let lower = header.to_ascii_lowercase();
    if lower.contains("bytes from") {
        return None;
    }
    let mut tokens = header.split_whitespace();
    // `PING 1.2.3.4 (1.2.3.4)` and BusyBox `PING 1.2.3.4 (1.2.3.4): 56 data bytes`.
    if let Some(found) = header
        .split_whitespace()
        .filter(|t| t.starts_with('(') || t.starts_with('['))
        .find_map(ip_token)
    {
        return Some(found);
    }
    // `PING 8.8.8.8:` without parentheses (some BusyBox builds).
    let first = tokens.next()?;
    if first.eq_ignore_ascii_case("ping") {
        return tokens.next().and_then(ip_token);
    }
    None
}

// ---- traceroute / tracepath / tracert ---------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TraceHop {
    pub hop: u32,
    pub addresses: Vec<String>,
    /// One per probe; `None` for a probe without an answer (`*`).
    pub rtts: Vec<Option<f64>>,
    /// `!H`, `!N`, `!X` … (unreachable marks).
    pub flags: Vec<String>,
}

/// Words after which a number is not a round trip.
const NOT_RTT: &[&str] = &["pmtu", "asymm", "hops", "back"];

/// A hop number first, then probes (`*`, a number, `<1`), addresses and `!X`
/// marks in any order; units and words are skipped.
///
/// - traceroute: ` 3  10.0.0.1  5.123 ms  4.9 ms *`
/// - tracepath:  ` 1?: [LOCALHOST]  pmtu 1500`, ` 2:  10.0.0.1  0.433ms asymm  3`, ` 3:  no reply`
/// - tracert:    `  1    <1 ms    <1 ms    <1 ms  192.168.1.1`
pub fn trace_line(text: &str) -> Option<TraceHop> {
    let mut tokens = text.split_whitespace();
    let first = tokens.next()?;
    let hop: u32 = first
        .trim_end_matches(':')
        .trim_end_matches('?')
        .parse()
        .ok()?;
    let mut out = TraceHop {
        hop,
        ..TraceHop::default()
    };
    let mut skip_next = false;
    let mut words = 0;
    for t in tokens {
        if skip_next {
            skip_next = false;
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if NOT_RTT.contains(&lower.as_str()) {
            skip_next = true;
            continue;
        }
        if t == "*" {
            out.rtts.push(None);
            continue;
        }
        if t.starts_with('!') && t.len() > 1 {
            out.flags.push(t.to_owned());
            continue;
        }
        if let Some(ip) = ip_token(t) {
            if !out.addresses.contains(&ip) {
                out.addresses.push(ip);
            }
            continue;
        }
        let num = t.trim_start_matches('<').trim_end_matches("ms");
        if let Ok(v) = num.replace(',', ".").parse::<f64>() {
            out.rtts.push(Some(v));
            continue;
        }
        // `no reply` (tracepath): one missing probe.
        if lower == "no" {
            words += 1;
        } else if lower == "reply" && words == 1 {
            out.rtts.push(None);
        }
    }
    Some(out)
}

/// Hops in order, a hop printed again (tracepath: one line per probe) merged.
pub fn trace_hops(output: &str) -> Vec<TraceHop> {
    let mut hops: Vec<TraceHop> = Vec::new();
    for l in output.lines() {
        let Some(h) = trace_line(l) else { continue };
        if let Some(prev) = hops.iter_mut().find(|p| p.hop == h.hop) {
            for a in h.addresses {
                if !prev.addresses.contains(&a) {
                    prev.addresses.push(a);
                }
            }
            prev.rtts.extend(h.rtts);
            prev.flags.extend(h.flags);
        } else {
            hops.push(h);
        }
        if hops.len() >= 255 {
            break;
        }
    }
    hops
}

// ---- dig / nslookup / getent -------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DnsAnswer {
    pub name: String,
    pub record_type: String,
    pub ttl: Option<u32>,
    pub data: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Lookup {
    /// `NOERROR`, `NXDOMAIN`, `SERVFAIL` … when the tool said.
    pub status: Option<String>,
    pub server: Option<String>,
    pub query_ms: Option<f64>,
    pub answers: Vec<DnsAnswer>,
    /// No server answered.
    pub timed_out: bool,
}

/// `dig +noall +answer +comments +stats`: the header's status, the answer
/// section (`name TTL class type data…`) and the statistics.
pub fn dig(output: &str) -> Lookup {
    let mut d = Lookup::default();
    for line in output.lines() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        if l.starts_with(';') {
            if let Some(at) = l.find("status: ") {
                let rest = &l[at + 8..];
                d.status = Some(rest.split(',').next().unwrap_or(rest).trim().to_owned());
            } else if let Some(rest) = l.strip_prefix(";; SERVER:") {
                d.server = Some(rest.trim().to_owned());
            } else if l.starts_with(";; Query time:") {
                d.query_ms = number_after(l, "query time: ");
            } else if l.contains("connection timed out")
                || l.contains("no servers could be reached")
            {
                d.timed_out = true;
            }
            continue;
        }
        let parts: Vec<&str> = l.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let Ok(ttl) = parts[1].parse::<u32>() else {
            continue;
        };
        d.answers.push(DnsAnswer {
            name: parts[0].to_owned(),
            record_type: parts[3].to_owned(),
            ttl: Some(ttl),
            data: parts[4..].join(" "),
        });
    }
    d
}

/// `nslookup` of bind-utils and BusyBox.
pub fn nslookup(output: &str) -> Lookup {
    const KINDS: &[(&str, &str)] = &[
        ("mail exchanger", "MX"),
        ("text", "TXT"),
        ("nameserver", "NS"),
        ("canonical name", "CNAME"),
        ("service", "SRV"),
        ("rdata_257", "CAA"),
        ("name", "PTR"),
    ];
    let mut d = Lookup::default();
    let mut current: Option<String> = None;
    let mut expect_server_address = false;
    let mut soa: Vec<String> = Vec::new();
    let mut soa_name: Option<String> = None;
    for line in output.lines() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        let lower = l.to_ascii_lowercase();
        if let Some(rest) = l.strip_prefix("Server:") {
            d.server = Some(rest.trim().to_owned());
            expect_server_address = true;
            continue;
        }
        if lower.contains("can't find") {
            for s in ["NXDOMAIN", "SERVFAIL", "REFUSED"] {
                if l.contains(s) {
                    d.status = Some(s.to_owned());
                }
            }
            continue;
        }
        if lower.contains("timed out") || lower.contains("no servers could be reached") {
            d.timed_out = true;
            continue;
        }
        if let Some(rest) = l.strip_prefix("Name:") {
            current = Some(rest.trim().to_owned());
            continue;
        }
        if let Some(rest) = l.strip_prefix("Address:").or_else(|| {
            l.strip_prefix("Address ")
                .and_then(|r| r.split_once(':').map(|(_, a)| a))
        }) {
            let addr = rest.trim();
            if expect_server_address {
                expect_server_address = false;
                if let Some(s) = &mut d.server {
                    s.push_str(&format!(" ({addr})"));
                }
                continue;
            }
            let ip = addr.split('#').next().unwrap_or(addr);
            if let Ok(ip) = ip.parse::<IpAddr>() {
                d.answers.push(DnsAnswer {
                    name: current.clone().unwrap_or_default(),
                    record_type: if ip.is_ipv6() { "AAAA" } else { "A" }.to_owned(),
                    ttl: None,
                    data: ip.to_string(),
                });
            }
            continue;
        }
        // SOA: `origin = …`, `mail addr = …`, `serial = …` on their own lines.
        if let Some((k, v)) = l.split_once(" = ") {
            let k = k.trim();
            if matches!(
                k,
                "origin" | "mail addr" | "serial" | "refresh" | "retry" | "expire" | "minimum"
            ) {
                soa.push(v.trim().to_owned());
                continue;
            }
            // `example.com	mail exchanger = 10 mx.example.com.`
            let found = KINDS.iter().find(|(word, _)| {
                k.len() > word.len()
                    && k.ends_with(word)
                    && k[..k.len() - word.len()].ends_with([' ', '\t'])
            });
            if let Some((word, rtype)) = found {
                d.answers.push(DnsAnswer {
                    name: k[..k.len() - word.len()].trim().to_owned(),
                    record_type: (*rtype).to_owned(),
                    ttl: None,
                    data: v.trim().to_owned(),
                });
            }
            continue;
        }
        // `example.com` alone before an SOA block.
        if !l.contains(' ') && !l.contains(':') && soa.is_empty() {
            soa_name = Some(l.to_owned());
        }
    }
    if !soa.is_empty() {
        d.answers.push(DnsAnswer {
            name: soa_name.unwrap_or_default(),
            record_type: "SOA".to_owned(),
            ttl: None,
            data: soa.join(" "),
        });
    }
    if d.status.is_none() && !d.timed_out {
        d.status = Some("NOERROR".to_owned());
    }
    d
}

/// `getent ahosts name`: `93.184.216.34   STREAM example.com` (each address
/// three times, once per socket type).
pub fn getent(output: &str, name: &str, want_v6: Option<bool>) -> Lookup {
    let mut d = Lookup::default();
    for l in output.lines() {
        let Some(first) = l.split_whitespace().next() else {
            continue;
        };
        let Ok(ip) = first.parse::<IpAddr>() else {
            continue;
        };
        if want_v6.is_some_and(|v6| v6 != ip.is_ipv6()) {
            continue;
        }
        let data = ip.to_string();
        if d.answers.iter().any(|a| a.data == data) {
            continue;
        }
        d.answers.push(DnsAnswer {
            name: name.to_owned(),
            record_type: if ip.is_ipv6() { "AAAA" } else { "A" }.to_owned(),
            ttl: None,
            data,
        });
    }
    d.status = Some(if d.answers.is_empty() {
        "NXDOMAIN".to_owned()
    } else {
        "NOERROR".to_owned()
    });
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ip_tokens_and_numbers() {
        assert_eq!(ip_token("(8.8.8.8):").as_deref(), Some("8.8.8.8"));
        assert_eq!(ip_token("[10.0.0.1]").as_deref(), Some("10.0.0.1"));
        assert_eq!(
            ip_token("2001:4860:4860::8888:").as_deref(),
            Some("2001:4860:4860::8888")
        );
        assert_eq!(ip_token("fe80::1%eth0").as_deref(), Some("fe80::1%eth0"));
        assert_eq!(ip_token("dns.google"), None);
        assert_eq!(ip_token("12"), None);
        assert_eq!(number_after("ttl=117 time=12.3 ms", "time="), Some(12.3));
        assert_eq!(number_after("TTL=57", "ttl="), Some(57.0));
        assert_eq!(number_after("nothing", "ttl="), None);
        assert_eq!(number_after("ends with time=", "time="), None);
    }

    #[test]
    fn ping_linux_busybox_macos() {
        let r = ping_line(
            "64 bytes from 8.8.8.8: icmp_seq=1 ttl=117 time=12.3 ms",
            Os::Linux,
        )
        .unwrap();
        assert_eq!(
            r,
            PingReply {
                seq: Some(1),
                from: Some("8.8.8.8".into()),
                ttl: Some(117),
                time_ms: 12.3
            }
        );
        let named = ping_line(
            "64 bytes from dns.google (8.8.4.4): icmp_seq=2 ttl=117 time=9.87 ms",
            Os::Linux,
        )
        .unwrap();
        assert_eq!(named.from.as_deref(), Some("8.8.4.4"));
        let bb = ping_line(
            "64 bytes from 1.1.1.1: seq=0 ttl=57 time=5.512 ms",
            Os::Linux,
        )
        .unwrap();
        assert_eq!(bb.seq, Some(0));
        assert_eq!(bb.time_ms, 5.512);
        let mac = ping_line(
            "64 bytes from 8.8.8.8: icmp_seq=0 ttl=117 time=12.345 ms",
            Os::Bsd,
        )
        .unwrap();
        assert_eq!(mac.ttl, Some(117));
        assert_eq!(
            ping_line(
                "64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.1 ms (DUP!)",
                Os::Linux
            ),
            None
        );
        for other in [
            "PING 8.8.8.8 (8.8.8.8) 56(84) bytes of data.",
            "--- 8.8.8.8 ping statistics ---",
            "4 packets transmitted, 4 received, 0% packet loss, time 3004ms",
            "rtt min/avg/max/mdev = 9.1/10.2/12.3/1.1 ms",
            "From 10.0.0.1 icmp_seq=1 Destination Host Unreachable",
            "ping: unknown.invalid: Name or service not known",
            "Request timeout for icmp_seq 1",
        ] {
            assert_eq!(ping_line(other, Os::Linux), None, "{other}");
        }
        assert_eq!(
            ping_transmitted("4 packets transmitted, 3 received, 25% packet loss, time 3004ms"),
            Some(4)
        );
        assert_eq!(
            ping_transmitted("2 packets transmitted, 2 packets received, 0% packet loss"),
            Some(2)
        );
        assert_eq!(
            destination("PING example.com (93.184.216.34) 56(84) bytes of data.").as_deref(),
            Some("93.184.216.34")
        );
        assert_eq!(
            destination("PING 1.1.1.1 (1.1.1.1): 56 data bytes").as_deref(),
            Some("1.1.1.1")
        );
        assert_eq!(
            destination("Pinging example.com [93.184.216.34] with 32 bytes of data:").as_deref(),
            Some("93.184.216.34")
        );
    }

    #[test]
    fn ping_windows_english_russian_garbled() {
        let r = ping_line(
            "Reply from 8.8.8.8: bytes=32 time=12ms TTL=117",
            Os::Windows,
        )
        .unwrap();
        assert_eq!(r.time_ms, 12.0);
        assert_eq!(r.ttl, Some(117));
        assert_eq!(r.from.as_deref(), Some("8.8.8.8"));
        let fast = ping_line(
            "Reply from 192.168.1.1: bytes=32 time<1ms TTL=64",
            Os::Windows,
        )
        .unwrap();
        assert_eq!(fast.time_ms, 1.0);
        let ru = ping_line(
            "Ответ от 8.8.8.8: число байт=32 время=12мс TTL=117",
            Os::Windows,
        )
        .unwrap();
        assert_eq!(ru.time_ms, 12.0);
        let g = ping_line(
            "\u{FFFD}\u{FFFD} 8.8.8.8: \u{FFFD} \u{FFFD}=32 \u{FFFD}\u{FFFD}=7\u{FFFD}\u{FFFD} TTL=117",
            Os::Windows,
        )
        .unwrap();
        assert_eq!(g.time_ms, 7.0);
        for other in [
            "Pinging 8.8.8.8 with 32 bytes of data:",
            "Request timed out.",
            "Reply from 192.168.1.1: Destination host unreachable.",
            "    Packets: Sent = 4, Received = 4, Lost = 0 (0% loss),",
            "    Minimum = 11ms, Maximum = 12ms, Average = 11ms",
            "    Минимальное = 11мсек, Максимальное = 12 мсек, Среднее = 11 мсек",
            "Превышен интервал ожидания для запроса.",
        ] {
            assert_eq!(ping_line(other, Os::Windows), None, "{other}");
        }
    }

    #[test]
    fn traceroute_tracepath_tracert() {
        let out = "traceroute to example.com (93.184.216.34), 30 hops max, 60 byte packets
 1  192.168.1.1  0.512 ms  0.420 ms  0.390 ms
 2  * * *
 4  1.2.3.4  5.1 ms 5.6.7.8  6.2 ms *
 9  10.9.9.9  20.1 ms !H  * 19.8 ms !H
";
        assert_eq!(
            destination(out.lines().next().unwrap()).as_deref(),
            Some("93.184.216.34")
        );
        let h = trace_hops(out);
        assert_eq!(h.len(), 4);
        assert_eq!(h[0].rtts, vec![Some(0.512), Some(0.42), Some(0.39)]);
        assert_eq!(h[1].rtts, vec![None, None, None]);
        assert_eq!(h[2].addresses, vec!["1.2.3.4", "5.6.7.8"]);
        assert_eq!(h[3].flags, vec!["!H", "!H"]);

        let tp = " 1?: [LOCALHOST]                      pmtu 1500
 1:  192.168.1.1                                           0.433ms
 1:  192.168.1.1                                           0.401ms
 2:  10.0.0.1                                              1.879ms asymm  3
 3:  no reply
     Resume: pmtu 1500 hops 9 back 9
";
        let h = trace_hops(tp);
        assert_eq!(h.len(), 3);
        assert_eq!(h[0].addresses, vec!["192.168.1.1"]);
        assert_eq!(h[0].rtts, vec![Some(0.433), Some(0.401)]);
        assert_eq!(h[1].rtts, vec![Some(1.879)]);
        assert_eq!(h[2].rtts, vec![None]);

        let win = "Трассировка маршрута к example.com [93.184.216.34]
  1    <1 ms    <1 ms    <1 ms  192.168.1.1
  2     *        *        *     Request timed out.
  3    12 ms    11 ms    13 ms  core1.example.net [10.0.0.1]
  4    15 мс    14 мс    16 мс  10.1.1.1
  5    20 \u{FFFD}\u{FFFD}    *    21 \u{FFFD}\u{FFFD}  10.2.2.2
Trace complete.
";
        assert_eq!(
            destination(win.lines().next().unwrap()).as_deref(),
            Some("93.184.216.34")
        );
        let h = trace_hops(win);
        assert_eq!(h.len(), 5);
        assert_eq!(h[0].rtts, vec![Some(1.0); 3]);
        assert_eq!(h[2].addresses, vec!["10.0.0.1"]);
        assert_eq!(h[3].rtts, vec![Some(15.0), Some(14.0), Some(16.0)]);
        assert_eq!(h[4].rtts, vec![Some(20.0), None, Some(21.0)]);
        assert!(trace_hops("").is_empty());
    }

    #[test]
    fn dig_answers_status_and_stats() {
        let out = "\
;; Got answer:
;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 4242
;; flags: qr rd ra; QUERY: 1, ANSWER: 2, AUTHORITY: 0, ADDITIONAL: 1

example.com.\t\t300\tIN\tMX\t10 mx1.example.com.
example.com.\t\t300\tIN\tMX\t20 mx2.example.com.
example.com.  60 IN TXT \"v=spf1 -all\"
;; Query time: 12 msec
;; SERVER: 127.0.0.53#53(127.0.0.53) (UDP)
;; WHEN: Tue Dec 08 10:00:00 UTC 2026
";
        let d = dig(out);
        assert_eq!(d.status.as_deref(), Some("NOERROR"));
        assert_eq!(d.answers.len(), 3);
        assert_eq!(d.answers[0].data, "10 mx1.example.com.");
        assert_eq!(d.answers[0].ttl, Some(300));
        assert_eq!(d.answers[2].data, "\"v=spf1 -all\"");
        assert_eq!(d.query_ms, Some(12.0));
        assert_eq!(d.server.as_deref(), Some("127.0.0.53#53(127.0.0.53) (UDP)"));
        let nx = dig(";; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 1\n");
        assert_eq!(nx.status.as_deref(), Some("NXDOMAIN"));
        assert!(nx.answers.is_empty());
        let to = dig(
            ";; communications error to 10.0.0.1#53: timed out\n;; connection timed out; no servers could be reached\n",
        );
        assert!(to.timed_out);
    }

    #[test]
    fn nslookup_bind_and_busybox() {
        let a = "Server:\t\t127.0.0.53
Address:\t127.0.0.53#53

Non-authoritative answer:
Name:\texample.com
Address: 93.184.216.34
Name:\texample.com
Address: 2606:2800:220:1:248:1893:25c8:1946
";
        let d = nslookup(a);
        assert_eq!(d.server.as_deref(), Some("127.0.0.53 (127.0.0.53#53)"));
        assert_eq!(d.answers.len(), 2);
        assert_eq!(d.answers[0].record_type, "A");
        assert_eq!(d.answers[1].record_type, "AAAA");
        assert_eq!(d.answers[0].name, "example.com");
        assert_eq!(d.status.as_deref(), Some("NOERROR"));

        let mx = "Server:\t\t8.8.8.8
Address:\t8.8.8.8:53

Non-authoritative answer:
example.com\tmail exchanger = 10 mx.example.com.
example.com\ttext = \"v=spf1 -all\"
www.example.com\tcanonical name = example.com.
34.216.184.93.in-addr.arpa\tname = example.com.
";
        let d = nslookup(mx);
        let kinds: Vec<&str> = d.answers.iter().map(|a| a.record_type.as_str()).collect();
        assert_eq!(kinds, ["MX", "TXT", "CNAME", "PTR"]);
        assert_eq!(d.answers[0].data, "10 mx.example.com.");
        assert_eq!(d.answers[0].name, "example.com");
        assert_eq!(d.answers[3].name, "34.216.184.93.in-addr.arpa");

        let nx = "Server:\t\t127.0.0.53\nAddress:\t127.0.0.53#53\n\n** server can't find nope.invalid: NXDOMAIN\n";
        assert_eq!(nslookup(nx).status.as_deref(), Some("NXDOMAIN"));
        let to = ";; connection timed out; no servers could be reached\n";
        assert!(nslookup(to).timed_out);
    }

    #[test]
    fn getent_ahosts() {
        let out = "93.184.216.34   STREAM example.com
93.184.216.34   DGRAM
93.184.216.34   RAW
2606:2800:220:1:248:1893:25c8:1946 STREAM
";
        let d = getent(out, "example.com", None);
        assert_eq!(d.answers.len(), 2);
        let v4 = getent(out, "example.com", Some(false));
        assert_eq!(v4.answers.len(), 1);
        assert_eq!(getent("", "x", None).status.as_deref(), Some("NXDOMAIN"));
    }
}
