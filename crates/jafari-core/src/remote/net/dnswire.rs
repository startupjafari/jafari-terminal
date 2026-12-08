//! A DNS lookup from this computer (ТЗ §10 «DNS Lookup», Local Machine):
//! one query over UDP (TCP when the answer is truncated) to the system's
//! DNS servers or a chosen one, the answer section parsed (RFC 1035, 3596,
//! 2782, 8659). No cache, no recursion of our own, no DNSSEC: it shows
//! what the resolver answers right now.
//!
//! A small client of our own rather than a resolver crate: the crates in
//! reach carry open advisories (ADR-0025), and a diagnostic needs one
//! question and its raw answer, not a caching stub resolver.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};

use super::NetFailure;
use super::diag::DnsType;
use super::parse::DnsAnswer;

/// Answers kept (a TXT-heavy zone must not flood the UI).
const MAX_ANSWERS: usize = 500;

impl DnsType {
    pub fn code(self) -> u16 {
        match self {
            Self::A => 1,
            Self::Ns => 2,
            Self::Cname => 5,
            Self::Soa => 6,
            Self::Ptr => 12,
            Self::Mx => 15,
            Self::Txt => 16,
            Self::Aaaa => 28,
            Self::Srv => 33,
            Self::Caa => 257,
        }
    }
}

fn type_name(code: u16) -> String {
    match code {
        1 => "A".into(),
        2 => "NS".into(),
        5 => "CNAME".into(),
        6 => "SOA".into(),
        12 => "PTR".into(),
        15 => "MX".into(),
        16 => "TXT".into(),
        28 => "AAAA".into(),
        33 => "SRV".into(),
        257 => "CAA".into(),
        other => format!("TYPE{other}"),
    }
}

/// `4.3.2.1.in-addr.arpa.` / nibbles `.ip6.arpa.` for a PTR question.
pub fn reverse_name(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            format!("{}.{}.{}.{}.in-addr.arpa.", o[3], o[2], o[1], o[0])
        }
        IpAddr::V6(v6) => {
            let mut s = String::with_capacity(73);
            for b in v6.octets().iter().rev() {
                s.push_str(&format!("{:x}.{:x}.", b & 0xf, b >> 4));
            }
            s.push_str("ip6.arpa.");
            s
        }
    }
}

/// The query message (recursion desired).
pub fn build_query(id: u16, name: &str, qtype: u16) -> Result<Vec<u8>, NetFailure> {
    let mut m = Vec::with_capacity(512);
    m.extend_from_slice(&id.to_be_bytes());
    m.extend_from_slice(&[0x01, 0x00]); // RD
    m.extend_from_slice(&[0, 1, 0, 0, 0, 0, 0, 0]); // 1 question
    let trimmed = name.trim_end_matches('.');
    if !trimmed.is_empty() {
        for label in trimmed.split('.') {
            if label.is_empty() || label.len() > 63 {
                return Err(NetFailure::new("failed", format!("{name}: bad DNS name")));
            }
            m.push(u8::try_from(label.len()).unwrap_or(63));
            m.extend_from_slice(label.as_bytes());
        }
    }
    m.push(0);
    if m.len() > 12 + 255 {
        return Err(NetFailure::new(
            "failed",
            format!("{name}: the name is too long"),
        ));
    }
    m.extend_from_slice(&qtype.to_be_bytes());
    m.extend_from_slice(&[0, 1]); // IN
    Ok(m)
}

/// A parsed answer message.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Message {
    pub id: u16,
    pub truncated: bool,
    /// `NOERROR`, `NXDOMAIN` …
    pub rcode: String,
    pub answers: Vec<DnsAnswer>,
}

fn rcode_name(code: u8) -> String {
    match code {
        0 => "NOERROR".into(),
        1 => "FORMERR".into(),
        2 => "SERVFAIL".into(),
        3 => "NXDOMAIN".into(),
        4 => "NOTIMP".into(),
        5 => "REFUSED".into(),
        other => format!("RCODE{other}"),
    }
}

struct Reader<'a> {
    m: &'a [u8],
    pos: usize,
}

impl Reader<'_> {
    fn u8(&mut self) -> Option<u8> {
        let b = *self.m.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }
    fn u16(&mut self) -> Option<u16> {
        Some(u16::from_be_bytes([self.u8()?, self.u8()?]))
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_be_bytes([
            self.u8()?,
            self.u8()?,
            self.u8()?,
            self.u8()?,
        ]))
    }
    fn bytes(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.m.get(self.pos..self.pos.checked_add(n)?)?;
        self.pos += n;
        Some(s)
    }
    /// A (possibly compressed) name at the cursor, `example.com.`.
    fn name(&mut self) -> Option<String> {
        let (name, next) = read_name(self.m, self.pos)?;
        self.pos = next;
        Some(name)
    }
}

/// Reads a name at `pos`; returns it and the position after it (after the
/// first pointer when compressed). Pointer loops end after 64 jumps.
fn read_name(m: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut after: Option<usize> = None;
    let mut jumps = 0;
    loop {
        let len = *m.get(pos)?;
        match len & 0xC0 {
            0xC0 => {
                let ptr = (usize::from(len & 0x3F) << 8) | usize::from(*m.get(pos + 1)?);
                if after.is_none() {
                    after = Some(pos + 2);
                }
                jumps += 1;
                if jumps > 64 || ptr >= m.len() {
                    return None;
                }
                pos = ptr;
            }
            0x00 => {
                if len == 0 {
                    if out.is_empty() {
                        out.push('.');
                    }
                    return Some((out, after.unwrap_or(pos + 1)));
                }
                let label = m.get(pos + 1..pos + 1 + usize::from(len))?;
                for &b in label {
                    if b.is_ascii_graphic() && b != b'.' && b != b'\\' {
                        out.push(char::from(b));
                    } else {
                        out.push_str(&format!("\\{b:03}"));
                    }
                }
                out.push('.');
                if out.len() > 1024 {
                    return None;
                }
                pos += 1 + usize::from(len);
            }
            _ => return None,
        }
    }
}

/// `"text"` with `"` and `\` escaped, non-printable bytes as `\DDD` (dig).
fn quoted(bytes: &[u8]) -> String {
    let mut s = String::from("\"");
    for &b in bytes {
        match b {
            b'"' => s.push_str("\\\""),
            b'\\' => s.push_str("\\\\"),
            0x20..=0x7e => s.push(char::from(b)),
            _ => s.push_str(&format!("\\{b:03}")),
        }
    }
    s.push('"');
    s
}

/// The data of one record as dig prints it.
fn rdata(m: &[u8], rtype: u16, start: usize, len: usize) -> Option<String> {
    let end = start.checked_add(len)?;
    let rd = m.get(start..end)?;
    let mut r = Reader { m, pos: start };
    Some(match rtype {
        1 if len == 4 => Ipv4Addr::new(rd[0], rd[1], rd[2], rd[3]).to_string(),
        28 if len == 16 => {
            let mut o = [0u8; 16];
            o.copy_from_slice(rd);
            Ipv6Addr::from(o).to_string()
        }
        2 | 5 | 12 => r.name()?,
        15 => {
            let pref = r.u16()?;
            format!("{pref} {}", r.name()?)
        }
        6 => {
            let mname = r.name()?;
            let rname = r.name()?;
            let (serial, refresh, retry, expire, minimum) =
                (r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?);
            format!("{mname} {rname} {serial} {refresh} {retry} {expire} {minimum}")
        }
        16 => {
            let mut parts = Vec::new();
            while r.pos < end {
                let n = usize::from(r.u8()?);
                parts.push(quoted(r.bytes(n)?));
            }
            parts.join(" ")
        }
        33 => {
            let (prio, weight, port) = (r.u16()?, r.u16()?, r.u16()?);
            format!("{prio} {weight} {port} {}", r.name()?)
        }
        257 => {
            let flags = r.u8()?;
            let tl = usize::from(r.u8()?);
            let tag = String::from_utf8_lossy(r.bytes(tl)?).into_owned();
            let value = r.bytes(end.checked_sub(r.pos)?)?;
            format!("{flags} {tag} {}", quoted(value))
        }
        _ => {
            // RFC 3597 unknown-type form.
            let hex: String = rd.iter().map(|b| format!("{b:02x}")).collect();
            format!("\\# {len} {hex}")
        }
    })
}

/// Parses an answer message.
pub fn parse_message(m: &[u8]) -> Option<Message> {
    let mut r = Reader { m, pos: 0 };
    let id = r.u16()?;
    let flags = r.u16()?;
    let qd = r.u16()?;
    let an = r.u16()?;
    r.u16()?; // authority
    r.u16()?; // additional
    let mut msg = Message {
        id,
        truncated: flags & 0x0200 != 0,
        rcode: rcode_name(u8::try_from(flags & 0x000F).unwrap_or(0)),
        answers: Vec::new(),
    };
    for _ in 0..qd {
        r.name()?;
        r.u16()?;
        r.u16()?;
    }
    for _ in 0..an {
        let name = r.name()?;
        let rtype = r.u16()?;
        let _class = r.u16()?;
        let ttl = r.u32()?;
        let len = usize::from(r.u16()?);
        let start = r.pos;
        let data = rdata(m, rtype, start, len)?;
        r.pos = start.checked_add(len)?;
        if msg.answers.len() < MAX_ANSWERS {
            msg.answers.push(DnsAnswer {
                name,
                record_type: type_name(rtype),
                ttl: Some(ttl),
                data,
            });
        }
    }
    Some(msg)
}

fn query_id() -> u16 {
    let b = uuid::Uuid::new_v4();
    u16::from_be_bytes([b.as_bytes()[0], b.as_bytes()[1]])
}

/// The system's DNS servers: `/etc/resolv.conf` (Linux, macOS, BSD), or
/// the registry through `reg query` (Windows).
pub async fn system_servers() -> Vec<IpAddr> {
    let text = if cfg!(windows) {
        let out = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::process::Command::new("reg")
                .args([
                    "query",
                    r"HKLM\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces",
                    "/s",
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await;
        match out {
            Ok(Ok(o)) => String::from_utf8_lossy(&o.stdout).into_owned(),
            _ => String::new(),
        }
    } else {
        tokio::fs::read_to_string("/etc/resolv.conf")
            .await
            .unwrap_or_default()
    };
    if cfg!(windows) {
        windows_servers(&text)
    } else {
        resolv_conf_servers(&text)
    }
}

/// `nameserver 1.1.1.1` lines (a `%zone` suffix dropped).
pub fn resolv_conf_servers(text: &str) -> Vec<IpAddr> {
    let mut out = Vec::new();
    for l in text.lines() {
        let mut t = l.split_whitespace();
        if t.next() == Some("nameserver")
            && let Some(ip) = t.next().and_then(|a| a.split('%').next()?.parse().ok())
            && !out.contains(&ip)
        {
            out.push(ip);
        }
    }
    out
}

/// `NameServer` (static) before `DhcpNameServer` values of `reg query /s`:
/// `    NameServer    REG_SZ    8.8.8.8,8.8.4.4`.
pub fn windows_servers(text: &str) -> Vec<IpAddr> {
    let mut fixed = Vec::new();
    let mut dhcp = Vec::new();
    for l in text.lines() {
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.len() < 3 || t[1] != "REG_SZ" {
            continue;
        }
        let list = match t[0] {
            "NameServer" => &mut fixed,
            "DhcpNameServer" => &mut dhcp,
            _ => continue,
        };
        for v in t[2..].join(" ").split([',', ' ']) {
            if let Ok(ip) = v.trim().parse::<IpAddr>()
                && !list.contains(&ip)
            {
                list.push(ip);
            }
        }
    }
    for ip in dhcp {
        if !fixed.contains(&ip) {
            fixed.push(ip);
        }
    }
    fixed
}

async fn udp_exchange(
    server: SocketAddr,
    q: &[u8],
    id: u16,
    wait: Duration,
) -> std::io::Result<Vec<u8>> {
    let bind: SocketAddr = if server.is_ipv4() {
        (Ipv4Addr::UNSPECIFIED, 0).into()
    } else {
        (Ipv6Addr::UNSPECIFIED, 0).into()
    };
    let sock = UdpSocket::bind(bind).await?;
    sock.connect(server).await?;
    sock.send(q).await?;
    let mut buf = vec![0u8; 4096];
    tokio::time::timeout(wait, async {
        loop {
            let n = sock.recv(&mut buf).await?;
            // Answers to another query (a late one) are skipped.
            if n >= 2 && u16::from_be_bytes([buf[0], buf[1]]) == id {
                return Ok(buf[..n].to_vec());
            }
        }
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "no answer"))?
}

async fn tcp_exchange(server: SocketAddr, q: &[u8], wait: Duration) -> std::io::Result<Vec<u8>> {
    tokio::time::timeout(wait, async {
        let mut s = TcpStream::connect(server).await?;
        let len = u16::try_from(q.len()).map_err(std::io::Error::other)?;
        let mut framed = len.to_be_bytes().to_vec();
        framed.extend_from_slice(q);
        s.write_all(&framed).await?;
        let n = usize::from(s.read_u16().await?);
        let mut buf = vec![0u8; n];
        s.read_exact(&mut buf).await?;
        Ok(buf)
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "no answer"))?
}

/// Asks `servers` in turn (two tries each, 3 s per try) and returns the
/// first answer and who gave it.
pub async fn lookup(
    servers: &[SocketAddr],
    name: &str,
    qtype: u16,
) -> Result<(Message, SocketAddr), NetFailure> {
    if servers.is_empty() {
        return Err(NetFailure::new(
            "dns",
            "no DNS server is configured on this computer",
        ));
    }
    let id = query_id();
    let q = build_query(id, name, qtype)?;
    let wait = Duration::from_secs(3);
    let mut last = String::from("no answer");
    for &server in servers.iter().take(3) {
        for _ in 0..2 {
            match udp_exchange(server, &q, id, wait).await {
                Ok(bytes) => {
                    let msg = parse_message(&bytes).ok_or_else(|| {
                        NetFailure::new("protocol", format!("{server}: a malformed answer"))
                    })?;
                    if !msg.truncated {
                        return Ok((msg, server));
                    }
                    // Too big for UDP: the same question over TCP.
                    let bytes = tcp_exchange(server, &q, wait)
                        .await
                        .map_err(|e| NetFailure::new("dns", format!("{server} (TCP): {e}")))?;
                    let msg = parse_message(&bytes).ok_or_else(|| {
                        NetFailure::new("protocol", format!("{server}: a malformed answer"))
                    })?;
                    return Ok((msg, server));
                }
                Err(e) => last = format!("{server}: {e}"),
            }
        }
    }
    Err(NetFailure::new("timeout", last))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `dig example.com MX` answer, recorded (compressed names, two MX).
    fn mx_answer() -> Vec<u8> {
        let mut m = vec![
            0xab, 0xcd, 0x81, 0x80, 0, 1, 0, 2, 0, 0, 0, 0, // header
            7, b'e', b'x', b'a', b'm', b'p', b'l', b'e', 3, b'c', b'o', b'm', 0, 0, 15, 0, 1,
        ];
        // answer 1: name ptr to 12, MX, IN, ttl 300, pref 10, "mail" + ptr 12
        m.extend_from_slice(&[0xC0, 12, 0, 15, 0, 1, 0, 0, 1, 44, 0, 9, 0, 10]);
        m.extend_from_slice(&[4, b'm', b'a', b'i', b'l', 0xC0, 12]);
        // answer 2: pref 20, "mx2" + ptr
        m.extend_from_slice(&[0xC0, 12, 0, 15, 0, 1, 0, 0, 1, 44, 0, 8, 0, 20]);
        m.extend_from_slice(&[3, b'm', b'x', b'2', 0xC0, 12]);
        m
    }

    #[test]
    fn builds_a_query() {
        let q = build_query(0x1234, "example.com", 1).unwrap();
        assert_eq!(&q[..4], &[0x12, 0x34, 0x01, 0x00]);
        assert_eq!(&q[12..25], b"\x07example\x03com\x00");
        assert_eq!(&q[25..], &[0, 1, 0, 1]);
        assert!(build_query(1, &"a".repeat(64), 1).is_err());
        assert!(build_query(1, "a..b", 1).is_err());
        assert_eq!(build_query(1, ".", 2).unwrap()[12], 0, "the root");
    }

    #[test]
    fn parses_compressed_mx_answers() {
        let msg = parse_message(&mx_answer()).unwrap();
        assert_eq!(msg.id, 0xabcd);
        assert_eq!(msg.rcode, "NOERROR");
        assert!(!msg.truncated);
        assert_eq!(msg.answers.len(), 2);
        assert_eq!(msg.answers[0].name, "example.com.");
        assert_eq!(msg.answers[0].record_type, "MX");
        assert_eq!(msg.answers[0].ttl, Some(300));
        assert_eq!(msg.answers[0].data, "10 mail.example.com.");
        assert_eq!(msg.answers[1].data, "20 mx2.example.com.");
    }

    #[test]
    fn parses_every_supported_type() {
        let rec = |rtype: u16, rd: &[u8]| {
            let mut m = vec![0, 1, 0x81, 0x80, 0, 0, 0, 1, 0, 0, 0, 0];
            m.extend_from_slice(&[1, b'x', 0]);
            m.extend_from_slice(&rtype.to_be_bytes());
            m.extend_from_slice(&[0, 1, 0, 0, 0, 60]);
            m.extend_from_slice(&u16::try_from(rd.len()).unwrap().to_be_bytes());
            m.extend_from_slice(rd);
            parse_message(&m).unwrap().answers.remove(0).data
        };
        assert_eq!(rec(1, &[93, 184, 215, 14]), "93.184.215.14");
        let mut v6 = [0u8; 16];
        v6[0] = 0x20;
        v6[1] = 0x01;
        v6[2] = 0x0d;
        v6[3] = 0xb8;
        v6[15] = 1;
        assert_eq!(rec(28, &v6), "2001:db8::1");
        assert_eq!(rec(5, b"\x03www\x01x\x00"), "www.x.");
        assert_eq!(
            rec(16, b"\x05hello\x07a \"b\" \x01"),
            "\"hello\" \"a \\\"b\\\" \\001\""
        );
        assert_eq!(
            rec(33, b"\x00\x0a\x00\x05\x13\xc4\x03sip\x00"),
            "10 5 5060 sip."
        );
        assert_eq!(
            rec(257, b"\x00\x05issueletsencrypt.org"),
            "0 issue \"letsencrypt.org\""
        );
        let soa = b"\x02ns\x00\x05admin\x00\x00\x00\x00\x01\x00\x00\x0e\x10\x00\x00\x07\x08\x00\x12\x75\x00\x00\x00\x01\x2c";
        assert_eq!(rec(6, soa), "ns. admin. 1 3600 1800 1209600 300");
        assert_eq!(rec(99, b"\xff\x01"), "\\# 2 ff01");
    }

    #[test]
    fn hostile_answers_are_refused_not_followed() {
        // A pointer to itself, a truncated record, a label past the end.
        let mut lp = vec![0, 1, 0x81, 0x80, 0, 0, 0, 1, 0, 0, 0, 0];
        lp.extend_from_slice(&[0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 1, 2, 3, 4]);
        assert!(parse_message(&lp).is_none());
        let mut cut = mx_answer();
        cut.truncate(cut.len() - 3);
        assert!(parse_message(&cut).is_none());
        assert!(parse_message(&[0, 1, 0x81]).is_none());
        // NXDOMAIN and the TC bit.
        let nx = [0, 1, 0x83, 0x83, 0, 0, 0, 0, 0, 0, 0, 0];
        let m = parse_message(&nx).unwrap();
        assert_eq!(m.rcode, "NXDOMAIN");
        assert!(m.truncated);
    }

    #[test]
    fn reverse_names() {
        assert_eq!(
            reverse_name("8.8.4.4".parse().unwrap()),
            "4.4.8.8.in-addr.arpa."
        );
        let v6 = reverse_name("2001:db8::1".parse().unwrap());
        assert!(
            v6.starts_with("1.0.0.0.") && v6.ends_with(".8.b.d.0.1.0.0.2.ip6.arpa."),
            "{v6}"
        );
    }

    #[test]
    fn system_server_lists() {
        assert_eq!(
            resolv_conf_servers(
                "# x\nnameserver 127.0.0.53\nnameserver fe80::1%eth0\nsearch lan\nnameserver 127.0.0.53\n"
            ),
            vec![
                "127.0.0.53".parse::<IpAddr>().unwrap(),
                "fe80::1".parse().unwrap()
            ]
        );
        let reg = "HKEY_LOCAL_MACHINE\\...\\Interfaces\\{a}\r\n    NameServer    REG_SZ    \r\n    DhcpNameServer    REG_SZ    192.168.1.1 8.8.8.8\r\n\r\nHKEY_LOCAL_MACHINE\\...\\{b}\r\n    NameServer    REG_SZ    1.1.1.1,1.0.0.1\r\n";
        assert_eq!(
            windows_servers(reg),
            ["1.1.1.1", "1.0.0.1", "192.168.1.1", "8.8.8.8"]
                .iter()
                .map(|s| s.parse::<IpAddr>().unwrap())
                .collect::<Vec<_>>()
        );
    }

    /// A tiny UDP DNS server answering with a recorded message.
    #[tokio::test]
    async fn asks_a_server_over_udp_and_tcp() {
        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = udp.local_addr().unwrap();
        let tcp = tokio::net::TcpListener::bind(addr).await.unwrap();
        tokio::spawn(async move {
            let mut buf = [0u8; 512];
            let (n, from) = udp.recv_from(&mut buf).await.unwrap();
            // First a truncated answer: the client retries over TCP.
            let mut tc = buf[..n].to_vec();
            tc[2] = 0x83;
            tc[3] = 0x80;
            udp.send_to(&tc, from).await.unwrap();
        });
        tokio::spawn(async move {
            let (mut s, _) = tcp.accept().await.unwrap();
            let n = usize::from(s.read_u16().await.unwrap());
            let mut q = vec![0u8; n];
            s.read_exact(&mut q).await.unwrap();
            let mut a = mx_answer();
            a[0] = q[0];
            a[1] = q[1];
            let mut framed = u16::try_from(a.len()).unwrap().to_be_bytes().to_vec();
            framed.extend_from_slice(&a);
            s.write_all(&framed).await.unwrap();
        });
        let (msg, by) = lookup(&[addr], "example.com", 15).await.unwrap();
        assert_eq!(by, addr);
        assert_eq!(msg.answers.len(), 2);
        // Nobody listening: a timeout failure naming the server.
        let dead = {
            let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            s.local_addr().unwrap()
        };
        let started = std::time::Instant::now();
        let e = lookup(&[dead], "example.com", 1).await.unwrap_err();
        assert!(matches!(e.code.as_str(), "timeout"), "{e:?}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
