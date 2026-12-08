//! Network Overview (ТЗ §10): interfaces, IPv4/IPv6 addresses, MAC, MTU,
//! link speed, traffic and error counters, the routing table and DNS.
//!
//! Linux, agentless and read-only: `/sys/class/net` for the link facts,
//! `/proc/net/dev` for the counters, `ip -o addr` (iproute2 and BusyBox
//! alike) for addresses, `ip route` (or `/proc/net/route`) for routes,
//! `/etc/resolv.conf` and `resolvectl dns` for DNS. Every part is optional:
//! a missing tool gives fewer facts, never an error. Fixed text only.

use serde::Serialize;
use ts_rs::TS;

use super::sections;
use crate::remote::shell::Script;

/// Most interfaces and routes kept (hosts with hundreds of veth pairs).
const MAX_ITEMS: usize = 512;

pub fn script() -> Script {
    Script::new().raw(
        "echo @links; for d in /sys/class/net/*; do [ -d \"$d\" ] || continue; n=${d##*/}; \
         if [ -e \"$d/device\" ]; then p=phys; else p=virt; fi; \
         echo \"$n|$(cat \"$d/address\" 2>/dev/null)|$(cat \"$d/mtu\" 2>/dev/null)|$(cat \"$d/speed\" 2>/dev/null)|$(cat \"$d/operstate\" 2>/dev/null)|$(cat \"$d/type\" 2>/dev/null)|$p\"; done; \
         echo @addr; ip -o addr show 2>/dev/null; \
         echo @inet6; cat /proc/net/if_inet6 2>/dev/null; \
         echo @route4; ip -4 route show 2>/dev/null; \
         echo @route6; ip -6 route show 2>/dev/null; \
         echo @procroute; cat /proc/net/route 2>/dev/null; \
         echo @dev; cat /proc/net/dev 2>/dev/null; \
         echo @resolv; cat /etc/resolv.conf 2>/dev/null; \
         echo @resolved; command -v resolvectl >/dev/null 2>&1 && resolvectl dns 2>/dev/null | head -n 64; \
         echo @end",
    )
}

pub fn traffic_script() -> Script {
    Script::new().raw("echo @dev; cat /proc/net/dev 2>/dev/null; echo @end")
}

// ---- types --------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct IfCounters {
    #[ts(type = "number")]
    pub rx_bytes: u64,
    #[ts(type = "number")]
    pub rx_packets: u64,
    #[ts(type = "number")]
    pub rx_errors: u64,
    #[ts(type = "number")]
    pub rx_dropped: u64,
    #[ts(type = "number")]
    pub tx_bytes: u64,
    #[ts(type = "number")]
    pub tx_packets: u64,
    #[ts(type = "number")]
    pub tx_errors: u64,
    #[ts(type = "number")]
    pub tx_dropped: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetAddress {
    pub address: String,
    pub prefix: Option<u8>,
    /// `global`, `link`, `host` …
    pub scope: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetInterface {
    pub name: String,
    pub mac: Option<String>,
    pub mtu: Option<u32>,
    /// Mbit/s, when the driver reports it (not for virtual or down links).
    pub speed_mbps: Option<u32>,
    /// `up`, `down`, `unknown`, `dormant` … (`operstate`).
    pub state: String,
    pub loopback: bool,
    /// No device behind it: bridge, veth, tunnel, VLAN, bond …
    pub r#virtual: bool,
    pub ipv4: Vec<NetAddress>,
    pub ipv6: Vec<NetAddress>,
    pub counters: Option<IfCounters>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetRoute {
    /// 4 or 6.
    pub family: u8,
    /// `default` or a prefix.
    pub destination: String,
    pub gateway: Option<String>,
    pub dev: Option<String>,
    pub protocol: Option<String>,
    pub scope: Option<String>,
    pub src: Option<String>,
    pub metric: Option<u32>,
    /// `unicast` unless the line said otherwise (`blackhole`, `local` …).
    pub kind: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DnsLink {
    /// `Global` or the interface.
    pub link: String,
    pub servers: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DnsSettings {
    /// `nameserver` lines of `/etc/resolv.conf`.
    pub nameservers: Vec<String>,
    pub search: Vec<String>,
    pub options: Vec<String>,
    /// The local stub of systemd-resolved (127.0.0.53): the real servers
    /// are in `resolved`.
    pub stub: bool,
    pub resolved: Vec<DnsLink>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetOverview {
    #[ts(type = "number")]
    pub at: i64,
    pub interfaces: Vec<NetInterface>,
    pub routes: Vec<NetRoute>,
    pub dns: DnsSettings,
    /// `/sys/class/net` was there (a Linux server).
    pub sysfs: bool,
    /// `ip` answered (addresses and routes from it, not the fallbacks).
    pub iproute: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct IfTraffic {
    pub name: String,
    pub counters: IfCounters,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetTraffic {
    #[ts(type = "number")]
    pub at: i64,
    pub interfaces: Vec<IfTraffic>,
}

// ---- parsers -----------------------------------------------------------------------

/// `/proc/net/dev`: `  eth0: 1234 12 0 0 0 0 0 0 5678 34 0 0 0 0 0 0`
/// (big counters glue to the colon: `eth0:123456789`).
pub fn parse_dev(lines: &[&str]) -> Vec<IfTraffic> {
    let mut out = Vec::new();
    for l in lines {
        let Some((name, rest)) = l.split_once(':') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() || name.contains(['|', ' ']) {
            continue;
        }
        let n: Vec<u64> = rest
            .split_whitespace()
            .map_while(|x| x.parse().ok())
            .collect();
        if n.len() < 12 {
            continue;
        }
        out.push(IfTraffic {
            name: name.to_owned(),
            counters: IfCounters {
                rx_bytes: n[0],
                rx_packets: n[1],
                rx_errors: n[2],
                rx_dropped: n[3],
                tx_bytes: n[8],
                tx_packets: n[9],
                tx_errors: n[10],
                tx_dropped: n[11],
            },
        });
        if out.len() >= MAX_ITEMS {
            break;
        }
    }
    out
}

pub fn parse_traffic(output: &str, at: i64) -> NetTraffic {
    let s = sections(output);
    NetTraffic {
        at,
        interfaces: parse_dev(s.get("dev").map(Vec::as_slice).unwrap_or_default()),
    }
}

/// `ip -o addr show`:
/// `2: eth0    inet 172.17.0.2/16 brd 172.17.255.255 scope global eth0\       valid_lft …`
fn parse_ip_addr(lines: &[&str]) -> Vec<(String, bool, NetAddress)> {
    let mut out = Vec::new();
    for l in lines {
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.len() < 4 || !t[0].ends_with(':') {
            continue;
        }
        let name = t[1].trim_end_matches(':');
        let name = name.split('@').next().unwrap_or(name);
        let v6 = match t[2] {
            "inet" => false,
            "inet6" => true,
            _ => continue,
        };
        let (address, prefix) = match t[3].split_once('/') {
            Some((a, p)) => (a, p.parse().ok()),
            None => (t[3], None),
        };
        let scope = t
            .iter()
            .position(|x| *x == "scope")
            .and_then(|i| t.get(i + 1))
            .map(|s| (*s).to_owned());
        out.push((
            name.to_owned(),
            v6,
            NetAddress {
                address: address.to_owned(),
                prefix,
                scope,
            },
        ));
    }
    out
}

/// `/proc/net/if_inet6` (when `ip` is missing):
/// `fe800000000000000042acfffe110002 02 40 20 80     eth0`.
fn parse_if_inet6(lines: &[&str]) -> Vec<(String, NetAddress)> {
    let mut out = Vec::new();
    for l in lines {
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.len() < 6 || t[0].len() != 32 {
            continue;
        }
        let Ok(raw) = u128::from_str_radix(t[0], 16) else {
            continue;
        };
        let scope = match t[3] {
            "00" => "global",
            "10" => "host",
            "20" => "link",
            "40" => "site",
            _ => "other",
        };
        out.push((
            t[5].to_owned(),
            NetAddress {
                address: std::net::Ipv6Addr::from(raw).to_string(),
                prefix: u8::from_str_radix(t[2], 16).ok(),
                scope: Some(scope.to_owned()),
            },
        ));
    }
    out
}

const ROUTE_KINDS: &[&str] = &[
    "unicast",
    "local",
    "broadcast",
    "multicast",
    "throw",
    "unreachable",
    "prohibit",
    "blackhole",
    "nat",
    "anycast",
];

/// `ip route show`: `default via 10.0.0.1 dev eth0 proto dhcp src 10.0.0.5 metric 100`;
/// multipath routes continue on indented `nexthop via … dev …` lines.
pub fn parse_ip_route(lines: &[&str], family: u8) -> Vec<NetRoute> {
    let mut out: Vec<NetRoute> = Vec::new();
    for l in lines {
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.is_empty() {
            continue;
        }
        let continuation = l.starts_with([' ', '\t']);
        if continuation {
            if t[0] == "nexthop"
                && let Some(last) = out.last_mut()
            {
                let get = |k: &str| {
                    t.iter()
                        .position(|x| *x == k)
                        .and_then(|i| t.get(i + 1))
                        .map(|s| (*s).to_owned())
                };
                if last.gateway.is_none() {
                    last.gateway = get("via");
                }
                if last.dev.is_none() {
                    last.dev = get("dev");
                }
            }
            continue;
        }
        let (kind, rest) = if ROUTE_KINDS.contains(&t[0]) && t.len() > 1 {
            (t[0], &t[1..])
        } else {
            ("unicast", &t[..])
        };
        let get = |k: &str| {
            rest.iter()
                .position(|x| *x == k)
                .and_then(|i| rest.get(i + 1))
                .map(|s| (*s).to_owned())
        };
        out.push(NetRoute {
            family,
            destination: rest[0].to_owned(),
            gateway: get("via"),
            dev: get("dev"),
            protocol: get("proto"),
            scope: get("scope"),
            src: get("src"),
            metric: get("metric").and_then(|m| m.parse().ok()),
            kind: kind.to_owned(),
        });
        if out.len() >= MAX_ITEMS {
            break;
        }
    }
    out
}

/// `/proc/net/route`: hex, little-endian addresses.
pub fn parse_proc_route(lines: &[&str]) -> Vec<NetRoute> {
    let ip = |hex: &str| {
        u32::from_str_radix(hex, 16)
            .ok()
            .map(|v| std::net::Ipv4Addr::from(v.swap_bytes()))
    };
    let mut out = Vec::new();
    for l in lines.iter().skip_while(|l| l.starts_with("Iface")) {
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.len() < 8 {
            continue;
        }
        let (Some(dest), Some(gw), Some(mask)) = (ip(t[1]), ip(t[2]), ip(t[7])) else {
            continue;
        };
        let prefix = u32::from(mask).count_ones();
        out.push(NetRoute {
            family: 4,
            destination: if prefix == 0 && dest.is_unspecified() {
                "default".to_owned()
            } else {
                format!("{dest}/{prefix}")
            },
            gateway: (!gw.is_unspecified()).then(|| gw.to_string()),
            dev: Some(t[0].to_owned()),
            protocol: None,
            scope: None,
            src: None,
            metric: t[6].parse().ok(),
            kind: "unicast".to_owned(),
        });
    }
    out
}

pub fn parse_resolv(lines: &[&str], resolved: &[&str]) -> DnsSettings {
    let mut d = DnsSettings::default();
    for l in lines {
        let l = l.trim();
        if l.starts_with(['#', ';']) {
            continue;
        }
        let mut t = l.split_whitespace();
        match t.next() {
            Some("nameserver") => d.nameservers.extend(t.next().map(str::to_owned)),
            Some("search") | Some("domain") => d.search.extend(t.map(str::to_owned)),
            Some("options") => d.options.extend(t.map(str::to_owned)),
            _ => {}
        }
    }
    d.stub = d
        .nameservers
        .iter()
        .any(|n| n == "127.0.0.53" || n == "127.0.0.54");
    // `Global: 1.1.1.1#one.one.one.one 8.8.8.8` / `Link 2 (eth0): 10.0.0.1`
    for l in resolved {
        let Some((link, servers)) = l.split_once(':') else {
            continue;
        };
        let link = link.trim();
        let link = match (link.find('('), link.rfind(')')) {
            (Some(a), Some(b)) if a < b => &link[a + 1..b],
            _ => link,
        };
        // IPv6 servers contain colons: the split is on the first one only,
        // which belongs to the label (`Global` / `Link N (x)`).
        let servers: Vec<String> = servers
            .split_whitespace()
            .map(|s| s.split('#').next().unwrap_or(s).to_owned())
            .collect();
        if link.is_empty() || servers.is_empty() {
            continue;
        }
        d.resolved.push(DnsLink {
            link: link.to_owned(),
            servers,
        });
    }
    d
}

pub fn parse(output: &str, at: i64) -> NetOverview {
    let s = sections(output);
    let get = |k: &str| s.get(k).cloned().unwrap_or_default();
    let counters = parse_dev(&get("dev"));
    let addrs = parse_ip_addr(&get("addr"));
    let iproute = !addrs.is_empty();
    let links = get("links");
    let mut interfaces: Vec<NetInterface> = Vec::new();
    for l in &links {
        let f: Vec<&str> = l.split('|').collect();
        if f.len() < 7 || f[0].is_empty() {
            continue;
        }
        let kind: Option<u32> = f[5].trim().parse().ok();
        let loopback = kind == Some(772) || f[0] == "lo";
        let mac = Some(f[1].trim())
            .filter(|m| !m.is_empty() && *m != "00:00:00:00:00:00")
            .map(str::to_owned);
        interfaces.push(NetInterface {
            name: f[0].to_owned(),
            mac,
            mtu: f[2].trim().parse().ok(),
            // `-1` or garbage for a link that is down or virtual.
            speed_mbps: f[3]
                .trim()
                .parse::<i64>()
                .ok()
                .and_then(|v| if v > 0 { u32::try_from(v).ok() } else { None }),
            state: Some(f[4].trim())
                .filter(|x| !x.is_empty())
                .unwrap_or("unknown")
                .to_owned(),
            loopback,
            r#virtual: f[6].trim() != "phys" && !loopback,
            ipv4: Vec::new(),
            ipv6: Vec::new(),
            counters: None,
        });
        if interfaces.len() >= MAX_ITEMS {
            break;
        }
    }
    let sysfs = !interfaces.is_empty();
    // Without /sys (not Linux, a restricted container): what /proc/net/dev knows.
    if !sysfs {
        for c in &counters {
            interfaces.push(NetInterface {
                name: c.name.clone(),
                mac: None,
                mtu: None,
                speed_mbps: None,
                state: "unknown".to_owned(),
                loopback: c.name == "lo",
                r#virtual: false,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
                counters: None,
            });
        }
    }
    let find = |list: &mut Vec<NetInterface>, name: &str| list.iter().position(|i| i.name == name);
    for (name, v6, a) in addrs {
        if let Some(i) = find(&mut interfaces, &name) {
            let list = if v6 {
                &mut interfaces[i].ipv6
            } else {
                &mut interfaces[i].ipv4
            };
            if !list.contains(&a) {
                list.push(a);
            }
        }
    }
    if !iproute {
        for (name, a) in parse_if_inet6(&get("inet6")) {
            if let Some(i) = find(&mut interfaces, &name) {
                interfaces[i].ipv6.push(a);
            }
        }
    }
    for c in counters {
        if let Some(i) = find(&mut interfaces, &c.name) {
            interfaces[i].counters = Some(c.counters);
        }
    }
    let mut routes = parse_ip_route(&get("route4"), 4);
    if routes.is_empty() {
        routes = parse_proc_route(&get("procroute"));
    }
    routes.extend(parse_ip_route(&get("route6"), 6));
    routes.truncate(MAX_ITEMS);
    NetOverview {
        at,
        interfaces,
        routes,
        dns: parse_resolv(&get("resolv"), &get("resolved")),
        sysfs,
        iproute,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ubuntu 24.04 VM with Docker and systemd-resolved (recorded).
    const UBUNTU: &str = "@links
docker0|02:42:5e:1b:7c:01|1500|-1|down|1|virt
eth0|52:54:00:12:34:56|1500|1000|up|1|phys
lo|00:00:00:00:00:00|65536||unknown|772|virt
veth1a2b3c|7a:11:22:33:44:55|1500|10000|up|1|virt
@addr
1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever
1: lo    inet6 ::1/128 scope host noprefixroute \\       valid_lft forever preferred_lft forever
2: eth0    inet 192.168.122.15/24 metric 100 brd 192.168.122.255 scope global dynamic eth0\\       valid_lft 3012sec preferred_lft 3012sec
2: eth0    inet6 fe80::5054:ff:fe12:3456/64 scope link \\       valid_lft forever preferred_lft forever
3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever
@inet6
00000000000000000000000000000001 01 80 10 80       lo
@route4
default via 192.168.122.1 dev eth0 proto dhcp src 192.168.122.15 metric 100
172.17.0.0/16 dev docker0 proto kernel scope link src 172.17.0.1 linkdown
192.168.122.0/24 dev eth0 proto kernel scope link src 192.168.122.15 metric 100
blackhole 10.99.0.0/16 proto static
@route6
fe80::/64 dev eth0 proto kernel metric 256 pref medium
@procroute
Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
eth0\t00000000\t017AA8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0
@dev
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:   84562     912    0    0    0     0          0         0    84562     912    0    0    0     0       0          0
  eth0:9876543210 7654321    3   12    0     0          0       155 123456789  98765    0    1    0     0       0          0
docker0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
@resolv
# This is /run/systemd/resolve/stub-resolv.conf managed by man:systemd-resolved(8).
nameserver 127.0.0.53
options edns0 trust-ad
search lan corp.example
@resolved
Global:
Link 2 (eth0): 192.168.122.1 2001:4860:4860::8888#dns.google
Link 3 (docker0):
@end
";

    #[test]
    fn parses_an_ubuntu_host() {
        let o = parse(UBUNTU, 7);
        assert!(o.sysfs && o.iproute);
        assert_eq!(o.interfaces.len(), 4);
        let eth = o.interfaces.iter().find(|i| i.name == "eth0").unwrap();
        assert_eq!(eth.mac.as_deref(), Some("52:54:00:12:34:56"));
        assert_eq!(eth.mtu, Some(1500));
        assert_eq!(eth.speed_mbps, Some(1000));
        assert_eq!(eth.state, "up");
        assert!(!eth.r#virtual && !eth.loopback);
        assert_eq!(eth.ipv4[0].address, "192.168.122.15");
        assert_eq!(eth.ipv4[0].prefix, Some(24));
        assert_eq!(eth.ipv4[0].scope.as_deref(), Some("global"));
        assert_eq!(eth.ipv6[0].address, "fe80::5054:ff:fe12:3456");
        let c = eth.counters.as_ref().unwrap();
        assert_eq!(c.rx_bytes, 9_876_543_210);
        assert_eq!(c.rx_errors, 3);
        assert_eq!(c.rx_dropped, 12);
        assert_eq!(c.tx_bytes, 123_456_789);
        assert_eq!(c.tx_dropped, 1);
        let lo = o.interfaces.iter().find(|i| i.name == "lo").unwrap();
        assert!(lo.loopback && lo.mac.is_none() && lo.speed_mbps.is_none());
        // ip was there: /proc/net/if_inet6 is not added on top.
        assert_eq!(lo.ipv6.len(), 1);
        let docker = o.interfaces.iter().find(|i| i.name == "docker0").unwrap();
        assert!(docker.r#virtual);
        assert_eq!(docker.speed_mbps, None);

        assert_eq!(o.routes.len(), 5);
        let def = &o.routes[0];
        assert_eq!(def.destination, "default");
        assert_eq!(def.gateway.as_deref(), Some("192.168.122.1"));
        assert_eq!(def.dev.as_deref(), Some("eth0"));
        assert_eq!(def.metric, Some(100));
        assert_eq!(o.routes[3].kind, "blackhole");
        assert_eq!(o.routes[3].destination, "10.99.0.0/16");
        assert_eq!(o.routes[4].family, 6);

        assert!(o.dns.stub);
        assert_eq!(o.dns.search, ["lan", "corp.example"]);
        assert_eq!(o.dns.options, ["edns0", "trust-ad"]);
        assert_eq!(o.dns.resolved.len(), 1);
        assert_eq!(o.dns.resolved[0].link, "eth0");
        assert_eq!(
            o.dns.resolved[0].servers,
            ["192.168.122.1", "2001:4860:4860::8888"]
        );
    }

    /// Alpine container (BusyBox `ip`, no resolvectl), recorded on the
    /// OpenSSH test fixture.
    const ALPINE: &str = "@links
eth0|02:42:ac:11:00:02|1500|10000|up|1|virt
lo|00:00:00:00:00:00|65536|||772|virt
@addr
1: lo    inet 127.0.0.1/8 scope host lo
4: eth0    inet 172.17.0.2/16 brd 172.17.255.255 scope global eth0
@inet6
@route4
default via 172.17.0.1 dev eth0
172.17.0.0/16 dev eth0 scope link  src 172.17.0.2
@route6
@procroute
@dev
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  eth0:    5262      41    0    0    0     0          0         0     3010      24    0    0    0     0       0          0
@resolv
nameserver 8.8.8.8
@resolved
@end
";

    #[test]
    fn parses_busybox_in_a_container() {
        let o = parse(ALPINE, 1);
        let eth = o.interfaces.iter().find(|i| i.name == "eth0").unwrap();
        assert_eq!(eth.ipv4[0].address, "172.17.0.2");
        assert!(eth.ipv6.is_empty());
        assert_eq!(eth.counters.as_ref().unwrap().rx_bytes, 5262);
        assert_eq!(o.routes.len(), 2);
        assert_eq!(o.routes[1].src.as_deref(), Some("172.17.0.2"));
        assert_eq!(o.dns.nameservers, ["8.8.8.8"]);
        assert!(!o.dns.stub && o.dns.resolved.is_empty());
    }

    #[test]
    fn falls_back_without_ip_and_sysfs() {
        let out = "@links\n@addr\n@inet6\nfe800000000000000042acfffe110002 04 40 20 80     eth0\n\
@route4\n@route6\n@procroute\nIface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
eth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n\
@dev\n  eth0: 10 1 0 0 0 0 0 0 20 2 0 0 0 0 0 0\n@resolv\n@resolved\n@end\n";
        let o = parse(out, 1);
        assert!(!o.sysfs && !o.iproute);
        assert_eq!(o.interfaces.len(), 1);
        assert_eq!(o.interfaces[0].ipv6[0].address, "fe80::42:acff:fe11:2");
        assert_eq!(o.interfaces[0].ipv6[0].prefix, Some(64));
        assert_eq!(o.routes[0].destination, "default");
        assert_eq!(o.routes[0].gateway.as_deref(), Some("172.17.0.1"));
        assert_eq!(o.routes[1].destination, "172.17.0.0/16");
    }

    #[test]
    fn empty_and_garbage_give_nothing_not_errors() {
        let o = parse("", 1);
        assert!(o.interfaces.is_empty() && o.routes.is_empty());
        let o = parse("@links\n|||\nrandom text\n@dev\neth0: x y z\n@end\n", 1);
        assert!(o.interfaces.is_empty());
    }

    #[test]
    fn multipath_routes_take_their_first_hop() {
        let r = parse_ip_route(
            &[
                "default proto static metric 1024",
                "\tnexthop via 10.0.0.1 dev eth0 weight 1",
                "\tnexthop via 10.0.0.2 dev eth1 weight 1",
            ],
            4,
        );
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].gateway.as_deref(), Some("10.0.0.1"));
        assert_eq!(r[0].dev.as_deref(), Some("eth0"));
    }

    #[test]
    fn traffic_is_counters_only() {
        let t = parse_traffic(
            "@dev\nInter-|\n face |bytes\n  eth0:1 2 3 4 0 0 0 0 5 6 7 8 0 0 0 0\n@end\n",
            3,
        );
        assert_eq!(t.interfaces.len(), 1);
        assert_eq!(t.interfaces[0].counters.tx_dropped, 8);
    }

    #[test]
    fn the_scripts_only_read() {
        for body in [script().body(), traffic_script().body()] {
            for bad in [" rm ", ">>", "tee ", "sudo", "kill", "set "] {
                assert!(!body.contains(bad), "{bad:?}");
            }
            // The only redirections go to /dev/null.
            assert_eq!(
                body.matches('>').count(),
                body.matches(">/dev/null").count() + body.matches(">&1").count()
            );
        }
    }
}
