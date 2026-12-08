//! Port Manager (ТЗ §10): TCP and UDP sockets with their addresses, state
//! and owning processes — `ss -tunap` (iproute2), else `netstat -tunap`
//! (net-tools, BusyBox). Processes of other users are only visible as root:
//! the UI offers passwordless sudo for that, never assumes it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::sections;
use crate::remote::shell::Script;

/// Most sockets kept (a proxy with 100k connections must not freeze the UI).
pub const MAX_SOCKETS: usize = 20_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PortScope {
    /// Listening TCP sockets and bound UDP sockets.
    Listening,
    /// Every TCP/UDP socket, connections included.
    All,
}

pub fn script(scope: PortScope) -> Script {
    match scope {
        PortScope::Listening => Script::new().raw(
            "if command -v ss >/dev/null 2>&1; then echo @ss; ss -H -tulnp 2>/dev/null || ss -tulnp 2>/dev/null; \
             elif command -v netstat >/dev/null 2>&1; then echo @netstat; netstat -tulnp 2>/dev/null; \
             else echo @none; fi; echo @end",
        ),
        PortScope::All => Script::new().raw(
            "if command -v ss >/dev/null 2>&1; then echo @ss; ss -H -tuanp 2>/dev/null || ss -tuanp 2>/dev/null; \
             elif command -v netstat >/dev/null 2>&1; then echo @netstat; netstat -tuanp 2>/dev/null; \
             else echo @none; fi; echo @end",
        ),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SocketProcess {
    pub pid: u32,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetSocket {
    /// `tcp` or `udp`.
    pub protocol: String,
    pub ipv6: bool,
    /// `LISTEN`, `ESTAB`, `TIME-WAIT`, `UNCONN` … as the tool printed it
    /// (netstat's `ESTABLISHED` is shortened to ss's `ESTAB`).
    pub state: String,
    pub local_address: String,
    pub local_port: Option<u16>,
    pub remote_address: String,
    pub remote_port: Option<u16>,
    #[ts(type = "number | null")]
    pub recv_q: Option<u64>,
    #[ts(type = "number | null")]
    pub send_q: Option<u64>,
    pub processes: Vec<SocketProcess>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetPorts {
    #[ts(type = "number")]
    pub at: i64,
    /// `ss`, `netstat`, or `none` (neither installed).
    pub tool: String,
    pub sockets: Vec<NetSocket>,
    /// The list was cut (output cap or [`MAX_SOCKETS`]).
    pub truncated: bool,
    /// Some sockets have no process: they belong to other users and the
    /// list was not read as root.
    pub processes_hidden: bool,
    pub sudo: bool,
}

/// `0.0.0.0:22`, `[::]:22`, `*:53`, `127.0.0.53%lo:53`, `:::22`, `[::ffff:1.2.3.4]:5432`.
pub fn split_endpoint(s: &str) -> (String, Option<u16>) {
    let Some((host, port)) = s.rsplit_once(':') else {
        return (s.to_owned(), None);
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let host = if host.is_empty() { "*" } else { host };
    (host.to_owned(), port.parse().ok())
}

fn is_v6(addr: &str) -> bool {
    addr.contains(':')
}

/// `users:(("nginx",pid=812,fd=6),("nginx",pid=813,fd=6))` — names may
/// hold spaces and commas, so they are read between their quotes.
pub fn parse_users(s: &str) -> Vec<SocketProcess> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(at) = rest.find("(\"") {
        rest = &rest[at + 2..];
        let Some(end) = rest.find("\",") else { break };
        let name = &rest[..end];
        rest = &rest[end + 2..];
        let pid = rest
            .strip_prefix("pid=")
            .map(|r| {
                r.chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>()
            })
            .and_then(|d| d.parse().ok());
        if let Some(pid) = pid
            && !out.iter().any(|p: &SocketProcess| p.pid == pid)
        {
            out.push(SocketProcess {
                pid,
                name: name.to_owned(),
            });
        }
    }
    out
}

/// One line of `ss -H -tuanp`:
/// `tcp   LISTEN 0      4096   0.0.0.0:22   0.0.0.0:*    users:(("sshd",pid=812,fd=3))`.
pub fn ss_line(line: &str) -> Option<NetSocket> {
    let t: Vec<&str> = line.split_whitespace().collect();
    if t.len() < 6 || !matches!(t[0], "tcp" | "udp") {
        return None;
    }
    let (local_address, local_port) = split_endpoint(t[4]);
    let (remote_address, remote_port) = split_endpoint(t[5]);
    let processes = line
        .find("users:(")
        .map_or_else(Vec::new, |i| parse_users(&line[i..]));
    Some(NetSocket {
        protocol: t[0].to_owned(),
        ipv6: is_v6(&local_address),
        state: t[1].to_owned(),
        local_address,
        local_port,
        remote_address,
        remote_port,
        recv_q: t[2].parse().ok(),
        send_q: t[3].parse().ok(),
        processes,
    })
}

/// One line of `netstat -tuanp`:
/// `tcp  0  0 0.0.0.0:22  0.0.0.0:*  LISTEN  812/sshd: /usr/sbin`,
/// `udp  0  0 0.0.0.0:68  0.0.0.0:*          600/dhclient` (no state).
pub fn netstat_line(line: &str) -> Option<NetSocket> {
    let t: Vec<&str> = line.split_whitespace().collect();
    if t.len() < 5 {
        return None;
    }
    let (protocol, v6_proto) = match t[0] {
        "tcp" => ("tcp", false),
        "tcp6" => ("tcp", true),
        "udp" => ("udp", false),
        "udp6" => ("udp", true),
        _ => return None,
    };
    let (local_address, local_port) = split_endpoint(t[3]);
    let (remote_address, remote_port) = split_endpoint(t[4]);
    let looks_like_program = |s: &str| {
        s == "-"
            || s.split_once('/')
                .is_some_and(|(p, _)| p.parse::<u32>().is_ok())
    };
    let (state, prog_at) = match t.get(5) {
        Some(s) if !looks_like_program(s) => (*s, 6),
        _ => ("", 5),
    };
    let state = match state {
        "ESTABLISHED" => "ESTAB",
        "" if protocol == "udp" => "UNCONN",
        s => s,
    };
    let mut processes = Vec::new();
    if let Some(p) = t.get(prog_at)
        && let Some((pid, name)) = p.split_once('/')
        && let Ok(pid) = pid.parse()
    {
        // `812/sshd: /usr/sbin`: the program is `sshd`, the rest is its
        // (cut) title.
        processes.push(SocketProcess {
            pid,
            name: name.trim_end_matches(':').to_owned(),
        });
    }
    Some(NetSocket {
        protocol: protocol.to_owned(),
        ipv6: v6_proto || is_v6(&local_address),
        state: state.to_owned(),
        local_address,
        local_port,
        remote_address,
        remote_port,
        recv_q: t[1].parse().ok(),
        send_q: t[2].parse().ok(),
        processes,
    })
}

pub fn parse(output: &str, capped: bool, sudo: bool, at: i64) -> NetPorts {
    let s = sections(output);
    type LineParser = fn(&str) -> Option<NetSocket>;
    let (tool, lines, parse_line): (&str, Vec<&str>, LineParser) = if let Some(l) = s.get("ss") {
        ("ss", l.clone(), ss_line)
    } else if let Some(l) = s.get("netstat") {
        ("netstat", l.clone(), netstat_line)
    } else {
        ("none", Vec::new(), ss_line)
    };
    let mut sockets = Vec::new();
    let mut truncated = capped || !s.contains_key("end");
    for l in lines {
        if let Some(sock) = parse_line(l) {
            if sockets.len() >= MAX_SOCKETS {
                truncated = true;
                break;
            }
            sockets.push(sock);
        }
    }
    // A socket without a process that is not TIME-WAIT-like (those have none
    // for anyone): another user's, hidden without root.
    let processes_hidden = !sudo
        && sockets.iter().any(|s| {
            s.processes.is_empty() && matches!(s.state.as_str(), "LISTEN" | "ESTAB" | "UNCONN")
        });
    NetPorts {
        at,
        tool: tool.to_owned(),
        sockets,
        truncated,
        processes_hidden,
        sudo,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// iproute2 6.1 (Debian 12), as a normal user and as root (recorded).
    const SS: &str = "@ss
udp   UNCONN 0      0          127.0.0.53%lo:53         0.0.0.0:*    users:((\"systemd-resolve\",pid=611,fd=13))
udp   UNCONN 0      0                   [::]:5353          [::]:*
tcp   LISTEN 0      4096             0.0.0.0:22         0.0.0.0:*    users:((\"sshd\",pid=812,fd=3))
tcp   LISTEN 0      511                    *:80               *:*    users:((\"nginx\",pid=1301,fd=6),(\"nginx\",pid=1300,fd=6),(\"nginx\",pid=1299,fd=6))
tcp   ESTAB  0      52        192.168.122.15:22   192.168.122.1:51234 users:((\"sshd\",pid=2201,fd=4),(\"sshd\",pid=2190,fd=4))
tcp   TIME-WAIT 0   0         192.168.122.15:443  203.0.113.9:40000
tcp   LISTEN 0      128   [::ffff:127.0.0.1]:5432          *:*    users:((\"postgres: main\",pid=900,fd=5))
tcp   LISTEN 0      4096                [::]:22            [::]:*    users:((\"sshd\",pid=812,fd=4))
@end
";

    #[test]
    fn parses_ss() {
        let p = parse(SS, false, false, 1);
        assert_eq!(p.tool, "ss");
        assert_eq!(p.sockets.len(), 8);
        assert!(!p.truncated);
        let dns = &p.sockets[0];
        assert_eq!(dns.protocol, "udp");
        assert_eq!(dns.local_address, "127.0.0.53%lo");
        assert_eq!(dns.local_port, Some(53));
        assert_eq!(dns.processes[0].name, "systemd-resolve");
        assert_eq!(dns.processes[0].pid, 611);
        assert!(p.sockets[1].ipv6);
        assert!(p.sockets[1].processes.is_empty());
        let ssh = &p.sockets[2];
        assert_eq!(ssh.state, "LISTEN");
        assert_eq!(ssh.remote_port, None);
        assert_eq!(ssh.send_q, Some(4096));
        let nginx = &p.sockets[3];
        assert_eq!(nginx.local_address, "*");
        assert_eq!(nginx.processes.len(), 3);
        let est = &p.sockets[4];
        assert_eq!(est.remote_address, "192.168.122.1");
        assert_eq!(est.remote_port, Some(51234));
        assert_eq!(est.processes.len(), 2);
        assert_eq!(p.sockets[5].state, "TIME-WAIT");
        let pg = &p.sockets[6];
        assert_eq!(pg.local_address, "::ffff:127.0.0.1");
        assert_eq!(pg.processes[0].name, "postgres: main");
        assert!(p.processes_hidden);
    }

    #[test]
    fn old_ss_prints_a_header() {
        let p = parse(
            "@ss\nNetid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n\
tcp   LISTEN 0      128    0.0.0.0:22 0.0.0.0:*\n@end\n",
            false,
            true,
            1,
        );
        assert_eq!(p.sockets.len(), 1);
        assert!(!p.processes_hidden, "read as root");
    }

    /// net-tools netstat (CentOS 7) and BusyBox netstat (Alpine), recorded.
    const NETSTAT: &str = "@netstat
Active Internet connections (servers and established)
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      1093/sshd: /usr/sbi
tcp        0     36 10.0.2.15:22            10.0.2.2:52144          ESTABLISHED 2342/sshd: vagrant
tcp6       0      0 :::22                   :::*                    LISTEN      -
udp        0      0 0.0.0.0:68              0.0.0.0:*                           600/dhclient
udp6       0      0 :::111                  :::*                                -
@end
";

    #[test]
    fn parses_netstat() {
        let p = parse(NETSTAT, false, false, 1);
        assert_eq!(p.tool, "netstat");
        assert_eq!(p.sockets.len(), 5);
        assert_eq!(p.sockets[0].processes[0].name, "sshd");
        assert_eq!(p.sockets[0].processes[0].pid, 1093);
        assert_eq!(p.sockets[1].state, "ESTAB");
        assert_eq!(p.sockets[1].send_q, Some(36));
        let v6 = &p.sockets[2];
        assert!(v6.ipv6);
        assert_eq!(v6.local_address, "::");
        assert_eq!(v6.local_port, Some(22));
        assert!(v6.processes.is_empty());
        let dhcp = &p.sockets[3];
        assert_eq!(dhcp.state, "UNCONN");
        assert_eq!(dhcp.processes[0].name, "dhclient");
        assert_eq!(p.sockets[4].state, "UNCONN");
    }

    #[test]
    fn busybox_netstat() {
        let p = parse(
            "@netstat\nActive Internet connections (only servers)\n\
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name\n\
tcp        0      0 0.0.0.0:2222            0.0.0.0:*               LISTEN      1/sshd.pam\n\
tcp        0      0 :::2222                 :::*                    LISTEN      1/sshd.pam\n@end\n",
            false,
            false,
            1,
        );
        assert_eq!(p.sockets.len(), 2);
        assert_eq!(p.sockets[0].local_port, Some(2222));
        assert_eq!(p.sockets[1].processes[0].pid, 1);
    }

    #[test]
    fn no_tool_and_cut_output() {
        let p = parse("@none\n@end\n", false, false, 1);
        assert_eq!(p.tool, "none");
        assert!(p.sockets.is_empty());
        // The output cap hit: no `@end`.
        let p = parse(
            "@ss\ntcp LISTEN 0 1 0.0.0.0:1 0.0.0.0:*\ntcp LIS",
            true,
            false,
            1,
        );
        assert!(p.truncated);
        assert_eq!(p.sockets.len(), 1);
    }

    #[test]
    fn huge_lists_are_capped() {
        let mut out = String::from("@ss\n");
        for i in 0..(MAX_SOCKETS + 10) {
            out.push_str(&format!(
                "tcp ESTAB 0 0 10.0.0.1:{} 10.0.0.2:443\n",
                i % 60000 + 1
            ));
        }
        out.push_str("@end\n");
        let p = parse(&out, false, false, 1);
        assert_eq!(p.sockets.len(), MAX_SOCKETS);
        assert!(p.truncated);
    }

    #[test]
    fn users_with_odd_names() {
        let u = parse_users(
            "users:((\"Web Content\",pid=7,fd=1),(\"x,y\",pid=8,fd=2),(\"dup\",pid=8,fd=3))",
        );
        assert_eq!(u[0].name, "Web Content");
        assert_eq!(u[0].pid, 7);
        assert_eq!(u.len(), 2);
    }

    #[test]
    fn endpoints() {
        assert_eq!(split_endpoint("0.0.0.0:22"), ("0.0.0.0".into(), Some(22)));
        assert_eq!(split_endpoint("[::]:22"), ("::".into(), Some(22)));
        assert_eq!(split_endpoint("*:*"), ("*".into(), None));
        assert_eq!(split_endpoint(":::22"), ("::".into(), Some(22)));
        assert_eq!(split_endpoint("noport"), ("noport".into(), None));
    }
}
