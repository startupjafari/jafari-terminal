//! Parsers for the four firewall front-ends (ТЗ §15): `ufw status`,
//! `iptables-save`, `nft -j list ruleset` (JSON, with `nft -a` text for the
//! rule lines) and `firewall-cmd --list-all-zones`. All of them end up as the
//! same typed [`FirewallRule`]s: direction, protocol, port, source,
//! destination, action and order.

use std::collections::HashMap;
use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum FirewallBackend {
    Ufw,
    Firewalld,
    Nftables,
    Iptables,
}

impl FirewallBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ufw => "ufw",
            Self::Firewalld => "firewalld",
            Self::Nftables => "nftables",
            Self::Iptables => "iptables",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RuleDirection {
    In,
    Out,
    Forward,
    /// NAT, a user chain … (not tied to a direction).
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RuleAction {
    Allow,
    /// Silently dropped.
    Deny,
    /// Refused with an answer.
    Reject,
    /// Allowed with a rate limit (ufw `limit`).
    Limit,
    Log,
    /// Goes on in another chain (`action_detail` names it).
    Jump,
    /// Address translation (DNAT, masquerade …).
    Nat,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FirewallRule {
    /// How the rule is addressed for delete/replace: ufw `7`, iptables
    /// `filter/INPUT/3`, nftables `inet/filter/input/12` (the handle),
    /// firewalld `public/rich/<rule>` or `public/port/8080/tcp`.
    pub id: String,
    /// Order of evaluation, from 1 (the priority).
    pub position: u32,
    pub direction: RuleDirection,
    pub action: RuleAction,
    /// Jump target, reject type, NAT destination …
    pub action_detail: Option<String>,
    /// `tcp`, `udp`, `icmp` …; none = any.
    pub protocol: Option<String>,
    /// `22`, `80,443`, `6000:6007`, or a service name (`ssh`).
    pub ports: Option<String>,
    /// None = anywhere.
    pub source: Option<String>,
    pub destination: Option<String>,
    pub interface: Option<String>,
    /// `ipv4` / `ipv6`; none = both.
    pub family: Option<String>,
    pub table: Option<String>,
    pub chain: Option<String>,
    pub zone: Option<String>,
    pub comment: Option<String>,
    /// The rule as the tool prints it.
    pub raw: String,
    /// The editor can express it (and so replace it); delete works for all.
    pub editable: bool,
    /// Matches established connections only (conntrack): not a new SSH login.
    pub established_only: bool,
}

impl FirewallRule {
    fn new(id: String, position: u32, raw: String) -> Self {
        Self {
            id,
            position,
            direction: RuleDirection::Other,
            action: RuleAction::Other,
            action_detail: None,
            protocol: None,
            ports: None,
            source: None,
            destination: None,
            interface: None,
            family: None,
            table: None,
            chain: None,
            zone: None,
            comment: None,
            raw,
            editable: false,
            established_only: false,
        }
    }
}

/// A chain's default (ufw: incoming / outgoing / routed).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChainPolicy {
    /// `incoming`, `INPUT`, `inet filter input`, a firewalld zone …
    pub name: String,
    pub direction: RuleDirection,
    /// `deny`, `allow`, `reject`, `drop`, `accept` … as the tool says it.
    pub policy: String,
}

/// Where a new rule can go (iptables / nftables base chains, firewalld zones).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RuleTarget {
    /// `filter/INPUT`, `inet/filter/input`, `public`.
    pub id: String,
    pub direction: RuleDirection,
    /// nftables family (`inet`, `ip`, `ip6`).
    pub family: Option<String>,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FirewallRules {
    pub backend: FirewallBackend,
    /// ufw active / firewalld running; nftables and iptables are always on.
    pub enabled: bool,
    pub policies: Vec<ChainPolicy>,
    pub rules: Vec<FirewallRule>,
    pub targets: Vec<RuleTarget>,
    pub default_zone: Option<String>,
    /// ufw `Logging: on (low)`.
    pub logging: Option<String>,
    /// The ruleset text for the export (capped by the command's limit).
    pub raw: String,
    pub truncated: bool,
    #[ts(type = "number")]
    pub read_at: i64,
}

impl FirewallRules {
    pub fn empty(backend: FirewallBackend, raw: &str, truncated: bool, now_ms: i64) -> Self {
        Self {
            backend,
            enabled: true,
            policies: vec![],
            rules: vec![],
            targets: vec![],
            default_zone: None,
            logging: None,
            raw: raw.to_owned(),
            truncated,
            read_at: now_ms,
        }
    }
}

// ---- ports and addresses (shared with the lint) ----

/// Well-known names that ufw application profiles and firewalld services
/// use: (name, port, protocol; none = both).
const SERVICES: &[(&str, u16, Option<&str>)] = &[
    ("ssh", 22, Some("tcp")),
    ("openssh", 22, Some("tcp")),
    ("http", 80, Some("tcp")),
    ("www", 80, Some("tcp")),
    ("nginx http", 80, Some("tcp")),
    ("apache", 80, Some("tcp")),
    ("https", 443, Some("tcp")),
    ("nginx https", 443, Some("tcp")),
    ("apache secure", 443, Some("tcp")),
    ("ftp", 21, Some("tcp")),
    ("telnet", 23, Some("tcp")),
    ("smtp", 25, Some("tcp")),
    ("dns", 53, None),
    ("domain", 53, None),
    ("postgresql", 5432, Some("tcp")),
    ("mysql", 3306, Some("tcp")),
    ("dhcp", 67, Some("udp")),
    ("dhcpv6-client", 546, Some("udp")),
    ("mdns", 5353, Some("udp")),
    ("ntp", 123, Some("udp")),
    ("cockpit", 9090, Some("tcp")),
];

pub fn service_ports(name: &str) -> Option<Vec<(u16, u16)>> {
    let n = name.to_ascii_lowercase();
    SERVICES
        .iter()
        .find(|(s, _, _)| *s == n)
        .map(|(_, p, _)| vec![(*p, *p)])
}

/// The protocol of a well-known service, when it has only one.
pub fn service_protocol(name: &str) -> Option<&'static str> {
    let n = name.to_ascii_lowercase();
    SERVICES
        .iter()
        .find(|(s, _, _)| *s == n)
        .and_then(|(_, _, p)| *p)
}

/// `22`, `80,443`, `6000:6007`, `8000-8100`, `{ 80, 443 }`, `ssh` → ranges.
pub fn port_ranges(text: &str) -> Option<Vec<(u16, u16)>> {
    let t = text
        .trim()
        .trim_start_matches('{')
        .trim_end_matches('}')
        .trim();
    if t.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for part in t.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let one = |s: &str| s.trim().parse::<u16>().ok();
        let range = match p.split_once([':', '-']) {
            Some((a, b)) => (one(a)?, one(b)?),
            None => match one(p) {
                Some(v) => (v, v),
                None => return service_ports(p),
            },
        };
        out.push(range);
    }
    (!out.is_empty()).then_some(out)
}

/// Whether `addr` is inside `net` (`10.0.0.0/8`, `192.0.2.1`, `2001:db8::/32`).
pub fn cidr_contains(net: &str, addr: IpAddr) -> Option<bool> {
    let (base, len) = match net.split_once('/') {
        Some((b, l)) => (b, Some(l.parse::<u8>().ok()?)),
        None => (net, None),
    };
    let base: IpAddr = base.trim().parse().ok()?;
    Some(match (base, addr) {
        (IpAddr::V4(b), IpAddr::V4(a)) => {
            let len = u32::from(len.unwrap_or(32).min(32));
            let mask = if len == 0 { 0 } else { u32::MAX << (32 - len) };
            u32::from(b) & mask == u32::from(a) & mask
        }
        (IpAddr::V6(b), IpAddr::V6(a)) => {
            let len = u32::from(len.unwrap_or(128).min(128));
            let mask = if len == 0 {
                0
            } else {
                u128::MAX << (128 - len)
            };
            u128::from(b) & mask == u128::from(a) & mask
        }
        _ => false,
    })
}

// ---- ufw ----

/// `Default: deny (incoming), allow (outgoing), deny (routed)`.
fn ufw_defaults(line: &str) -> Vec<ChainPolicy> {
    let Some(rest) = line.strip_prefix("Default:") else {
        return vec![];
    };
    rest.split(',')
        .filter_map(|p| {
            let p = p.trim();
            let (policy, name) = p.split_once(' ')?;
            let name = name.trim().trim_start_matches('(').trim_end_matches(')');
            Some(ChainPolicy {
                direction: match name {
                    "incoming" => RuleDirection::In,
                    "outgoing" => RuleDirection::Out,
                    "routed" => RuleDirection::Forward,
                    _ => RuleDirection::Other,
                },
                name: name.to_owned(),
                policy: policy.to_owned(),
            })
        })
        .collect()
}

/// Columns of a ufw table row: split on runs of 2+ spaces.
fn columns(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = None;
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b' ' && bytes.get(i + 1) == Some(&b' ') {
            if let Some(s) = start.take() {
                out.push(&line[s..i]);
            }
            while i < bytes.len() && bytes[i] == b' ' {
                i += 1;
            }
            continue;
        }
        if start.is_none() {
            start = Some(i);
        }
        i += 1;
    }
    if let Some(s) = start {
        out.push(&line[s..]);
    }
    out
}

/// `9090/tcp on eth0`, `10.0.0.5 22/tcp`, `Anywhere (v6)`, `OpenSSH` →
/// (address, ports, protocol, interface, v6).
type Endpoint = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
);

fn ufw_endpoint(text: &str) -> Endpoint {
    let mut t = text.trim().to_owned();
    let v6 = t.contains("(v6)");
    t = t.replace("(v6)", "").replace("(out)", "");
    let mut iface = None;
    if let Some((a, b)) = t.clone().split_once(" on ") {
        iface = Some(b.trim().to_owned());
        t = a.trim().to_owned();
    }
    let mut addr = None;
    let mut ports = None;
    let mut proto = None;
    for word in t.split_whitespace() {
        if word == "Anywhere" {
            continue;
        }
        let (p, pr) = match word.split_once('/') {
            Some((p, pr))
                if port_ranges(p).is_some() && !p.contains('.') && !p.contains(':')
                    || pr == "tcp"
                    || pr == "udp" =>
            {
                (p, Some(pr))
            }
            _ => (word, None),
        };
        if pr.is_some()
            || port_ranges(p).is_some() && p.parse::<IpAddr>().is_err() && !p.contains('/')
        {
            ports = Some(p.to_owned());
            proto = pr.map(str::to_owned);
        } else {
            addr = Some(word.to_owned());
        }
    }
    (addr, ports, proto, iface, v6)
}

/// `ufw status numbered` + the `Default:`/`Logging:` lines of `ufw status verbose`.
pub fn parse_ufw(numbered: &str, verbose: &str, now_ms: i64) -> FirewallRules {
    let mut r = FirewallRules::empty(FirewallBackend::Ufw, numbered, false, now_ms);
    r.enabled = numbered.lines().any(|l| l.trim() == "Status: active");
    for line in verbose.lines() {
        let l = line.trim();
        if l.starts_with("Default:") {
            r.policies = ufw_defaults(l);
        } else if let Some(v) = l.strip_prefix("Logging:") {
            r.logging = Some(v.trim().to_owned());
        }
    }
    for line in numbered.lines() {
        let Some(rest) = line.strip_prefix('[') else {
            continue;
        };
        let Some((num, body)) = rest.split_once(']') else {
            continue;
        };
        let Ok(num) = num.trim().parse::<u32>() else {
            continue;
        };
        let (body, comment) = match body.split_once(" # ") {
            Some((b, c)) => (b, Some(c.trim().to_owned())),
            None => (body, None),
        };
        let cols = columns(body.trim());
        if cols.len() < 3 {
            continue;
        }
        let (to, action, from) = (cols[0], cols[1], cols[2]);
        let mut rule = FirewallRule::new(num.to_string(), num, line.trim().to_owned());
        let mut words = action.split_whitespace();
        rule.action = match words.next().unwrap_or("") {
            "ALLOW" => RuleAction::Allow,
            "DENY" => RuleAction::Deny,
            "REJECT" => RuleAction::Reject,
            "LIMIT" => RuleAction::Limit,
            _ => RuleAction::Other,
        };
        rule.direction = match words.next() {
            Some("OUT") => RuleDirection::Out,
            Some("FWD") => RuleDirection::Forward,
            _ => RuleDirection::In,
        };
        let (daddr, dports, dproto, diface, v6a) = ufw_endpoint(to);
        let (saddr, sports, sproto, siface, v6b) = ufw_endpoint(from);
        rule.destination = daddr;
        rule.source = saddr;
        rule.ports = dports.or(sports);
        rule.protocol = dproto.or(sproto);
        rule.interface = diface.or(siface);
        rule.family = (v6a || v6b).then(|| "ipv6".to_owned());
        rule.comment = comment;
        rule.editable =
            rule.action != RuleAction::Other && rule.direction != RuleDirection::Forward;
        r.rules.push(rule);
    }
    r
}

// ---- iptables-save ----

/// Shell-like words of an `iptables-save` line (double quotes group).
fn words(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut has = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                quoted = !quoted;
                has = true;
            }
            '\\' if quoted => {
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
            }
            ' ' if !quoted => {
                if has {
                    out.push(std::mem::take(&mut cur));
                    has = false;
                }
            }
            _ => {
                cur.push(c);
                has = true;
            }
        }
    }
    if has {
        out.push(cur);
    }
    out
}

fn chain_direction(chain: &str) -> RuleDirection {
    match chain {
        "INPUT" | "ufw-user-input" => RuleDirection::In,
        "OUTPUT" | "ufw-user-output" => RuleDirection::Out,
        "FORWARD" | "ufw-user-forward" => RuleDirection::Forward,
        _ => RuleDirection::Other,
    }
}

fn strip_host_mask(a: &str) -> String {
    let host = if a.contains(':') { "/128" } else { "/32" };
    a.strip_suffix(host).unwrap_or(a).to_owned()
}

/// One `-A CHAIN …` line of `iptables-save`.
fn iptables_rule(table: &str, chain: &str, n: u32, line: &str, family: &str) -> FirewallRule {
    let w = words(line);
    let mut rule = FirewallRule::new(format!("{family}/{table}/{chain}/{n}"), n, line.to_owned());
    rule.table = Some(table.to_owned());
    rule.chain = Some(chain.to_owned());
    rule.family = Some(family.to_owned());
    rule.direction = if table == "filter" {
        chain_direction(chain)
    } else {
        RuleDirection::Other
    };
    // Only what the editor itself writes can be edited.
    let mut plain = table == "filter" && matches!(chain, "INPUT" | "OUTPUT");
    let mut i = 2; // `-A CHAIN`
    let mut negate = false;
    while i < w.len() {
        let opt = w[i].as_str();
        let val = w.get(i + 1).cloned();
        let mut used = 2;
        match opt {
            "!" => {
                negate = true;
                plain = false;
                i += 1;
                continue;
            }
            "-s" => rule.source = val.map(|v| strip_host_mask(&v)),
            "-d" => rule.destination = val.map(|v| strip_host_mask(&v)),
            "-p" => rule.protocol = val,
            "-i" | "-o" => rule.interface = val,
            "--dport" | "--dports" => rule.ports = val,
            "--comment" => rule.comment = val,
            "-m" => {
                if !matches!(
                    val.as_deref(),
                    Some("tcp" | "udp" | "multiport" | "comment")
                ) {
                    plain = false;
                }
            }
            "--ctstate" | "--state" => {
                if val
                    .as_deref()
                    .is_some_and(|v| !v.split(',').any(|s| s == "NEW" || s == "INVALID"))
                {
                    rule.established_only = true;
                }
                plain = false;
            }
            "-j" | "-g" => {
                let target = val.unwrap_or_default();
                rule.action = match target.as_str() {
                    "ACCEPT" => RuleAction::Allow,
                    "DROP" => RuleAction::Deny,
                    "REJECT" => RuleAction::Reject,
                    "LOG" => RuleAction::Log,
                    "DNAT" | "SNAT" | "MASQUERADE" | "REDIRECT" => RuleAction::Nat,
                    "RETURN" | "QUEUE" | "NFQUEUE" | "MARK" | "CT" => RuleAction::Other,
                    _ => {
                        rule.action_detail = Some(target.clone());
                        RuleAction::Jump
                    }
                };
                if !matches!(
                    rule.action,
                    RuleAction::Allow | RuleAction::Deny | RuleAction::Reject
                ) {
                    plain = false;
                }
            }
            "--to-destination" | "--to-source" | "--to-ports" | "--reject-with"
            | "--log-prefix" => {
                if rule.action_detail.is_none() {
                    rule.action_detail = val;
                }
                if opt != "--reject-with" {
                    plain = false;
                }
            }
            "--sport" | "--sports" => plain = false,
            _ => {
                // An option with no value we track: skip it and its value
                // when the next word is not an option.
                used = if val.as_deref().is_some_and(|v| !v.starts_with('-')) {
                    2
                } else {
                    1
                };
                plain = false;
            }
        }
        if negate {
            negate = false;
        }
        i += used;
    }
    rule.editable = plain;
    rule
}

/// `iptables-save` (and `ip6tables-save` text appended after `@v6`).
pub fn parse_iptables(v4: &str, v6: &str, now_ms: i64) -> FirewallRules {
    let raw = if v6.trim().is_empty() {
        v4.to_owned()
    } else {
        format!("{v4}\n{v6}")
    };
    let mut r = FirewallRules::empty(FirewallBackend::Iptables, &raw, false, now_ms);
    for (text, family) in [(v4, "ipv4"), (v6, "ipv6")] {
        let mut table = String::new();
        let mut counts: HashMap<String, u32> = HashMap::new();
        for line in text.lines() {
            let line = line.trim_end();
            if let Some(t) = line.strip_prefix('*') {
                table = t.to_owned();
                counts.clear();
            } else if let Some(def) = line.strip_prefix(':') {
                // `:INPUT DROP [0:0]`
                let mut p = def.split_whitespace();
                let (Some(chain), Some(policy)) = (p.next(), p.next()) else {
                    continue;
                };
                if policy != "-" && table == "filter" {
                    r.policies.push(ChainPolicy {
                        name: format!("{chain} ({family})"),
                        direction: chain_direction(chain),
                        policy: policy.to_ascii_lowercase(),
                    });
                    if family == "ipv4" && matches!(chain, "INPUT" | "OUTPUT") {
                        r.targets.push(RuleTarget {
                            id: format!("filter/{chain}"),
                            direction: chain_direction(chain),
                            family: None,
                            label: chain.to_owned(),
                        });
                    }
                }
            } else if line.starts_with("-A ") {
                let chain = line.split_whitespace().nth(1).unwrap_or("").to_owned();
                let n = counts.entry(chain.clone()).or_insert(0);
                *n += 1;
                let n = *n;
                r.rules.push(iptables_rule(&table, &chain, n, line, family));
            }
        }
    }
    r
}

// ---- nftables ----

fn json_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// The right-hand side of a match: `22`, `{set:[80,443]}`, `{range:[a,b]}`,
/// `{prefix:{addr,len}}`, `"@setname"`.
fn nft_value(v: &Value) -> Option<String> {
    if let Some(s) = json_str(v) {
        return Some(s);
    }
    if let Some(set) = v.get("set").and_then(Value::as_array) {
        let items: Vec<String> = set.iter().filter_map(nft_value).collect();
        return Some(items.join(","));
    }
    if let Some(r) = v.get("range").and_then(Value::as_array)
        && r.len() == 2
    {
        return Some(format!("{}-{}", nft_value(&r[0])?, nft_value(&r[1])?));
    }
    if let Some(p) = v.get("prefix") {
        return Some(format!(
            "{}/{}",
            json_str(p.get("addr")?)?,
            json_str(p.get("len")?)?
        ));
    }
    if let Some(a) = v.as_array() {
        let items: Vec<String> = a.iter().filter_map(nft_value).collect();
        return Some(items.join(","));
    }
    None
}

/// `nft -a list ruleset`: `family table chain handle` → the rule line.
fn nft_rule_lines(text: &str) -> HashMap<(String, String, String, u64), String> {
    let mut out = HashMap::new();
    let (mut family, mut table, mut chain) = (String::new(), String::new(), String::new());
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("table ") {
            let mut p = rest.split_whitespace();
            family = p.next().unwrap_or("").to_owned();
            table = p.next().unwrap_or("").to_owned();
        } else if let Some(rest) = t.strip_prefix("chain ") {
            chain = rest.split_whitespace().next().unwrap_or("").to_owned();
        } else if let Some((body, h)) = t.rsplit_once(" # handle ")
            && let Ok(h) = h.trim().parse::<u64>()
            && !chain.is_empty()
            && !t.starts_with("set ")
            && !t.starts_with("map ")
        {
            out.insert(
                (family.clone(), table.clone(), chain.clone(), h),
                body.trim().to_owned(),
            );
        } else if t == "}" {
            // A chain or set block ended (sets are skipped above).
        }
    }
    out
}

pub fn parse_nft(
    json: &str,
    text: &str,
    truncated: bool,
    now_ms: i64,
) -> Result<FirewallRules, String> {
    let doc: Value = serde_json::from_str(json.trim()).map_err(|e| format!("nft JSON: {e}"))?;
    let items = doc
        .get("nftables")
        .and_then(Value::as_array)
        .ok_or("nft JSON: no `nftables` array")?;
    let lines = nft_rule_lines(text);
    let mut r = FirewallRules::empty(FirewallBackend::Nftables, text, truncated, now_ms);
    // Base chains: their hook decides the direction of their rules.
    let mut hooks: HashMap<(String, String, String), (RuleDirection, bool)> = HashMap::new();
    let mut positions: HashMap<(String, String, String), u32> = HashMap::new();
    for item in items {
        if let Some(c) = item.get("chain") {
            let s = |k: &str| c.get(k).and_then(json_str).unwrap_or_default();
            let (family, table, name) = (s("family"), s("table"), s("name"));
            let hook = s("hook");
            let filter = s("type") == "filter";
            let direction = match hook.as_str() {
                "input" if filter => RuleDirection::In,
                "output" if filter => RuleDirection::Out,
                "forward" if filter => RuleDirection::Forward,
                _ => RuleDirection::Other,
            };
            hooks.insert(
                (family.clone(), table.clone(), name.clone()),
                (direction, filter),
            );
            if let Some(policy) = c.get("policy").and_then(Value::as_str) {
                r.policies.push(ChainPolicy {
                    name: format!("{family} {table} {name}"),
                    direction,
                    policy: policy.to_owned(),
                });
            }
            if filter && matches!(direction, RuleDirection::In | RuleDirection::Out) {
                r.targets.push(RuleTarget {
                    id: format!("{family}/{table}/{name}"),
                    direction,
                    family: Some(family.clone()),
                    label: format!("{family} {table} {name}"),
                });
            }
        }
        let Some(rule) = item.get("rule") else {
            continue;
        };
        let s = |k: &str| rule.get(k).and_then(json_str).unwrap_or_default();
        let (family, table, chain) = (s("family"), s("table"), s("chain"));
        let handle = rule.get("handle").and_then(Value::as_u64).unwrap_or(0);
        let key = (family.clone(), table.clone(), chain.clone());
        let pos = positions.entry(key.clone()).or_insert(0);
        *pos += 1;
        let (direction, filter) = hooks
            .get(&key)
            .copied()
            .unwrap_or((RuleDirection::Other, false));
        let raw = lines
            .get(&(family.clone(), table.clone(), chain.clone(), handle))
            .cloned()
            .unwrap_or_default();
        let mut fr = FirewallRule::new(format!("{family}/{table}/{chain}/{handle}"), *pos, raw);
        fr.direction = direction;
        fr.table = Some(format!("{family} {table}"));
        fr.chain = Some(chain.clone());
        fr.comment = rule
            .get("comment")
            .and_then(Value::as_str)
            .map(str::to_owned);
        fr.family = match family.as_str() {
            "ip" => Some("ipv4".into()),
            "ip6" => Some("ipv6".into()),
            _ => None,
        };
        let mut plain = filter && matches!(direction, RuleDirection::In | RuleDirection::Out);
        for e in rule
            .get("expr")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(m) = e.get("match") {
                let left = m.get("left").unwrap_or(&Value::Null);
                let right = m.get("right").unwrap_or(&Value::Null);
                let op = m.get("op").and_then(Value::as_str).unwrap_or("==");
                if op != "==" && op != "in" {
                    plain = false;
                }
                let value = nft_value(right);
                if let Some(p) = left.get("payload") {
                    let proto = p.get("protocol").and_then(Value::as_str).unwrap_or("");
                    let field = p.get("field").and_then(Value::as_str).unwrap_or("");
                    match (proto, field) {
                        ("ip" | "ip6", "saddr") => {
                            fr.source = value;
                            fr.family = Some(if proto == "ip" { "ipv4" } else { "ipv6" }.into());
                        }
                        ("ip" | "ip6", "daddr") => {
                            fr.destination = value;
                            fr.family = Some(if proto == "ip" { "ipv4" } else { "ipv6" }.into());
                        }
                        ("tcp" | "udp" | "th", "dport") => {
                            if proto != "th" {
                                fr.protocol = Some(proto.to_owned());
                            }
                            fr.ports = value;
                        }
                        ("icmp" | "icmpv6", _) => {
                            fr.protocol = Some(proto.to_owned());
                            plain = false;
                        }
                        _ => plain = false,
                    }
                    if fr.source.as_deref().is_some_and(|s| s.starts_with('@'))
                        || fr
                            .destination
                            .as_deref()
                            .is_some_and(|s| s.starts_with('@'))
                    {
                        plain = false;
                    }
                } else if let Some(meta) = left.get("meta") {
                    match meta.get("key").and_then(Value::as_str) {
                        Some("iifname" | "oifname" | "iif" | "oif") => fr.interface = value,
                        Some("l4proto") => fr.protocol = value,
                        _ => plain = false,
                    }
                } else if let Some(ct) = left.get("ct") {
                    if ct.get("key").and_then(Value::as_str) == Some("state")
                        && value
                            .as_deref()
                            .is_some_and(|v| !v.split(',').any(|s| s == "new" || s == "invalid"))
                    {
                        fr.established_only = true;
                    }
                    plain = false;
                } else {
                    plain = false;
                }
            } else if e.get("accept").is_some() {
                fr.action = RuleAction::Allow;
            } else if e.get("drop").is_some() {
                fr.action = RuleAction::Deny;
            } else if let Some(rej) = e.get("reject") {
                fr.action = RuleAction::Reject;
                fr.action_detail = rej.get("type").and_then(Value::as_str).map(str::to_owned);
            } else if let Some(j) = e.get("jump").or_else(|| e.get("goto")) {
                fr.action = RuleAction::Jump;
                fr.action_detail = j.get("target").and_then(Value::as_str).map(str::to_owned);
                plain = false;
            } else if e.get("log").is_some() {
                if fr.action == RuleAction::Other {
                    fr.action = RuleAction::Log;
                }
                plain = false;
            } else if let Some(n) = e
                .get("dnat")
                .or_else(|| e.get("snat"))
                .or_else(|| e.get("masquerade"))
                .or_else(|| e.get("redirect"))
            {
                fr.action = RuleAction::Nat;
                fr.action_detail = n.get("addr").and_then(json_str).map(|a| {
                    match n.get("port").and_then(json_str) {
                        Some(p) => format!("{a}:{p}"),
                        None => a,
                    }
                });
                plain = false;
            } else if e.get("counter").is_some() {
                // Counting does not change what the rule does.
            } else {
                plain = false;
            }
        }
        fr.editable = plain
            && matches!(
                fr.action,
                RuleAction::Allow | RuleAction::Deny | RuleAction::Reject
            );
        r.rules.push(fr);
    }
    Ok(r)
}

// ---- firewalld ----

/// `rule family="ipv4" source address="10.0.0.0/8" port port="5432" protocol="tcp" accept`.
fn rich_attr<'a>(rule: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("{key}=\"");
    let start = rule.find(&pat)? + pat.len();
    let end = rule[start..].find('"')?;
    Some(&rule[start..start + end])
}

fn rich_rule(zone: &str, n: u32, text: &str) -> FirewallRule {
    let mut r = FirewallRule::new(format!("{zone}/rich/{text}"), n, text.to_owned());
    r.zone = Some(zone.to_owned());
    r.direction = RuleDirection::In;
    r.family = rich_attr(text, "family").map(str::to_owned);
    let after = |kw: &str| text.find(kw).map(|i| &text[i..]);
    r.source = after("source ")
        .and_then(|s| rich_attr(s, "address"))
        .map(str::to_owned);
    r.destination = after("destination ")
        .and_then(|s| rich_attr(s, "address"))
        .map(str::to_owned);
    if let Some(p) = after("port ") {
        r.ports = rich_attr(p, "port").map(str::to_owned);
        r.protocol = rich_attr(p, "protocol").map(str::to_owned);
    }
    if let Some(s) = after("service ") {
        r.ports = rich_attr(s, "name").map(str::to_owned);
    }
    let words: Vec<&str> = text.split_whitespace().collect();
    r.action = if words.contains(&"accept") {
        RuleAction::Allow
    } else if words.contains(&"drop") {
        RuleAction::Deny
    } else if words
        .iter()
        .any(|w| *w == "reject" || w.starts_with("reject"))
    {
        RuleAction::Reject
    } else if words.contains(&"mark") {
        RuleAction::Other
    } else if words.first() == Some(&"rule") && text.contains(" log") {
        RuleAction::Log
    } else {
        RuleAction::Other
    };
    if let Some(p) = rich_attr(text, "priority") {
        r.action_detail = Some(format!("priority {p}"));
    }
    r.editable = !text.contains(" log")
        && !text.contains(" audit")
        && !text.contains(" limit ")
        && !text.contains(" not ")
        && !text.contains("priority=")
        && matches!(
            r.action,
            RuleAction::Allow | RuleAction::Deny | RuleAction::Reject
        );
    r
}

/// `firewall-cmd --list-all-zones` (zones that are active or the default),
/// with `--get-default-zone` and `--state`.
pub fn parse_firewalld(
    all_zones: &str,
    default_zone: &str,
    running: bool,
    now_ms: i64,
) -> FirewallRules {
    let mut r = FirewallRules::empty(FirewallBackend::Firewalld, all_zones, false, now_ms);
    r.enabled = running;
    let default_zone = default_zone.trim();
    r.default_zone = (!default_zone.is_empty()).then(|| default_zone.to_owned());
    let mut zone = String::new();
    let mut active = false;
    let mut key = String::new();
    let mut n = 0u32;
    let add = |r: &mut FirewallRules, rule: FirewallRule| {
        r.rules.push(rule);
    };
    for line in all_zones.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') {
            let mut p = line.split_whitespace();
            zone = p.next().unwrap_or("").to_owned();
            active =
                line.contains("(active)") || line.contains("(default)") || zone == default_zone;
            key.clear();
            if active {
                r.targets.push(RuleTarget {
                    id: zone.clone(),
                    direction: RuleDirection::In,
                    family: None,
                    label: zone.clone(),
                });
            }
            continue;
        }
        if !active {
            continue;
        }
        let t = line.trim();
        let (k, v) = match t.split_once(':') {
            Some((k, v)) if !line.starts_with('\t') && !t.starts_with("rule ") => {
                (k.trim().to_owned(), v.trim())
            }
            _ => (key.clone(), t),
        };
        key = k.clone();
        match k.as_str() {
            "target" => r.policies.push(ChainPolicy {
                name: zone.clone(),
                direction: RuleDirection::In,
                policy: v.to_owned(),
            }),
            "services" | "ports" | "protocols" | "source-ports" => {
                for item in v.split_whitespace() {
                    n += 1;
                    let mut rule = FirewallRule::new(
                        format!("{zone}/{}/{item}", k.trim_end_matches('s')),
                        n,
                        format!("{k}: {item}"),
                    );
                    rule.zone = Some(zone.clone());
                    rule.direction = RuleDirection::In;
                    rule.action = RuleAction::Allow;
                    match k.as_str() {
                        "services" => {
                            rule.ports = Some(item.to_owned());
                            rule.protocol = service_protocol(item).map(str::to_owned);
                        }
                        "ports" | "source-ports" => {
                            let (p, proto) = item.split_once('/').unwrap_or((item, ""));
                            rule.ports = Some(p.to_owned());
                            rule.protocol = (!proto.is_empty()).then(|| proto.to_owned());
                        }
                        _ => rule.protocol = Some(item.to_owned()),
                    }
                    // Delete works for every kind; the editor writes rich rules.
                    rule.editable = false;
                    add(&mut r, rule);
                }
            }
            "forward-ports" => {
                for item in v.split_whitespace() {
                    n += 1;
                    let mut rule = FirewallRule::new(
                        format!("{zone}/forward-port/{item}"),
                        n,
                        format!("forward-port: {item}"),
                    );
                    rule.zone = Some(zone.clone());
                    rule.action = RuleAction::Nat;
                    rule.action_detail = Some(item.to_owned());
                    add(&mut r, rule);
                }
            }
            "rich rules" if !v.is_empty() => {
                n += 1;
                add(&mut r, rich_rule(&zone, n, v));
            }
            _ => {}
        }
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_796_700_000_000;

    fn fx(name: &str) -> String {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/remote/firewall/fixtures")
            .join(name);
        std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
    }

    #[test]
    fn ports_and_addresses() {
        assert_eq!(port_ranges("22"), Some(vec![(22, 22)]));
        assert_eq!(port_ranges("80,443"), Some(vec![(80, 80), (443, 443)]));
        assert_eq!(port_ranges("6000:6007"), Some(vec![(6000, 6007)]));
        assert_eq!(port_ranges("{ 80, 443 }"), Some(vec![(80, 80), (443, 443)]));
        assert_eq!(port_ranges("ssh"), Some(vec![(22, 22)]));
        assert_eq!(port_ranges("x"), None);
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(cidr_contains("10.0.0.0/8", ip("10.2.3.4")), Some(true));
        assert_eq!(cidr_contains("10.0.0.0/8", ip("11.0.0.1")), Some(false));
        assert_eq!(cidr_contains("0.0.0.0/0", ip("8.8.8.8")), Some(true));
        assert_eq!(cidr_contains("192.0.2.1", ip("192.0.2.1")), Some(true));
        assert_eq!(
            cidr_contains("2001:db8::/32", ip("2001:db8::5")),
            Some(true)
        );
        assert_eq!(cidr_contains("2001:db8::/32", ip("10.0.0.1")), Some(false));
        assert_eq!(cidr_contains("@set", ip("10.0.0.1")), None);
    }

    #[test]
    fn ufw_numbered_and_verbose() {
        let r = parse_ufw(&fx("ufw-numbered.txt"), &fx("ufw-verbose.txt"), NOW);
        assert!(r.enabled);
        assert_eq!(r.rules.len(), 15);
        assert_eq!(r.policies.len(), 3);
        assert_eq!(r.policies[0].policy, "deny");
        assert_eq!(r.policies[0].direction, RuleDirection::In);
        assert_eq!(r.logging.as_deref(), Some("on (low)"));
        let ssh = &r.rules[0];
        assert_eq!(ssh.id, "1");
        assert_eq!(ssh.action, RuleAction::Allow);
        assert_eq!(ssh.direction, RuleDirection::In);
        assert_eq!(ssh.ports.as_deref(), Some("22"));
        assert_eq!(ssh.protocol.as_deref(), Some("tcp"));
        assert_eq!(ssh.source, None);
        assert_eq!(ssh.comment.as_deref(), Some("ssh"));
        assert_eq!(r.rules[1].action, RuleAction::Limit);
        let pg = &r.rules[2];
        assert_eq!(pg.source.as_deref(), Some("10.0.0.0/8"));
        assert_eq!(pg.comment.as_deref(), Some("postgres from LAN"));
        let telnet = &r.rules[3];
        assert_eq!(telnet.action, RuleAction::Deny);
        assert_eq!(telnet.ports.as_deref(), Some("23"));
        assert_eq!(telnet.protocol, None);
        assert_eq!(r.rules[4].ports.as_deref(), Some("80,443"));
        assert_eq!(r.rules[5].ports.as_deref(), Some("6000:6007"));
        assert_eq!(r.rules[5].protocol.as_deref(), Some("udp"));
        let out = &r.rules[6];
        assert_eq!(out.direction, RuleDirection::Out);
        assert_eq!(out.action, RuleAction::Reject);
        let iface = &r.rules[7];
        assert_eq!(iface.interface.as_deref(), Some("eth0"));
        assert_eq!(iface.source.as_deref(), Some("192.168.1.10"));
        assert_eq!(iface.ports.as_deref(), Some("9090"));
        assert_eq!(r.rules[8].family.as_deref(), Some("ipv6"));
        let v6deny = &r.rules[14];
        assert_eq!(v6deny.source.as_deref(), Some("2001:db8::/32"));
        assert_eq!(v6deny.ports, None);
        assert_eq!(v6deny.destination, None);
        let after = parse_ufw(&fx("ufw-numbered-after.txt"), "", NOW);
        assert_eq!(after.rules[0].source.as_deref(), Some("203.0.113.7"));
        assert_eq!(after.rules[0].action, RuleAction::Deny);
        let off = parse_ufw(&fx("ufw-inactive.txt"), "Status: inactive\n", NOW);
        assert!(!off.enabled && off.rules.is_empty());
    }

    #[test]
    fn iptables_legacy_and_v6() {
        let r = parse_iptables(
            &fx("iptables-save-legacy.txt"),
            &fx("ip6tables-save-legacy.txt"),
            NOW,
        );
        let input: Vec<&FirewallRule> = r
            .rules
            .iter()
            .filter(|x| x.chain.as_deref() == Some("INPUT") && x.family.as_deref() == Some("ipv4"))
            .collect();
        assert_eq!(input.len(), 9);
        assert!(input[0].established_only);
        assert!(!input[0].editable);
        assert_eq!(input[1].interface.as_deref(), Some("lo"));
        let ssh = input[2];
        assert_eq!(ssh.id, "ipv4/filter/INPUT/3");
        assert_eq!(ssh.ports.as_deref(), Some("22"));
        assert_eq!(ssh.comment.as_deref(), Some("ssh access"));
        assert_eq!(ssh.action, RuleAction::Allow);
        assert!(ssh.editable);
        assert_eq!(input[3].source.as_deref(), Some("10.0.0.0/8"));
        assert_eq!(input[4].ports.as_deref(), Some("80,443"));
        assert_eq!(input[5].action, RuleAction::Deny);
        assert_eq!(input[6].action, RuleAction::Reject);
        assert_eq!(
            input[6].action_detail.as_deref(),
            Some("icmp-port-unreachable")
        );
        assert_eq!(input[8].action, RuleAction::Jump);
        assert_eq!(input[8].action_detail.as_deref(), Some("LOGDROP"));
        let out = r
            .rules
            .iter()
            .find(|x| x.chain.as_deref() == Some("OUTPUT"))
            .unwrap();
        assert_eq!(out.destination.as_deref(), Some("192.0.2.10"));
        assert_eq!(out.direction, RuleDirection::Out);
        let nat = r
            .rules
            .iter()
            .find(|x| x.table.as_deref() == Some("nat"))
            .unwrap();
        assert_eq!(nat.action, RuleAction::Nat);
        assert_eq!(nat.direction, RuleDirection::Other);
        let v6 = r
            .rules
            .iter()
            .find(|x| x.family.as_deref() == Some("ipv6"))
            .unwrap();
        assert_eq!(v6.source.as_deref(), Some("2001:db8::/32"));
        assert!(
            r.policies
                .iter()
                .any(|p| p.name == "INPUT (ipv4)" && p.policy == "drop")
        );
        assert_eq!(r.targets.len(), 2);
    }

    #[test]
    fn iptables_under_ufw() {
        let r = parse_iptables(&fx("iptables-save-ufw.txt"), "", NOW);
        assert!(r.rules.len() > 50);
        let user: Vec<_> = r
            .rules
            .iter()
            .filter(|x| x.chain.as_deref() == Some("ufw-user-input"))
            .collect();
        assert!(!user.is_empty());
        assert!(user.iter().all(|x| x.direction == RuleDirection::In));
    }

    #[test]
    fn nftables_json() {
        let r = parse_nft(&fx("nft-json.txt"), &fx("nft-a.txt"), false, NOW).unwrap();
        assert_eq!(r.rules.len(), 12);
        let input: Vec<_> = r
            .rules
            .iter()
            .filter(|x| x.chain.as_deref() == Some("input"))
            .collect();
        assert!(input[0].established_only);
        assert_eq!(input[1].interface.as_deref(), Some("lo"));
        let ssh = input[2];
        assert_eq!(ssh.id, "inet/filter/input/7");
        assert_eq!(ssh.position, 3);
        assert_eq!(ssh.ports.as_deref(), Some("22"));
        assert_eq!(ssh.protocol.as_deref(), Some("tcp"));
        assert_eq!(ssh.comment.as_deref(), Some("ssh"));
        assert_eq!(ssh.raw, "tcp dport 22 accept comment \"ssh\"");
        assert!(ssh.editable);
        assert_eq!(input[3].source.as_deref(), Some("10.0.0.0/8"));
        assert_eq!(input[3].family.as_deref(), Some("ipv4"));
        assert_eq!(input[4].ports.as_deref(), Some("80,443"));
        assert_eq!(input[6].family.as_deref(), Some("ipv6"));
        assert_eq!(input[6].action, RuleAction::Deny);
        assert_eq!(input[7].ports.as_deref(), Some("8000-8100"));
        assert_eq!(input[7].action, RuleAction::Reject);
        assert!(input[7].editable, "a counter does not make it special");
        assert_eq!(input[8].source.as_deref(), Some("@allowed_v4"));
        assert!(!input[8].editable);
        assert!(!input[9].editable, "icmp + limit");
        let nat = r
            .rules
            .iter()
            .find(|x| x.chain.as_deref() == Some("prerouting"))
            .unwrap();
        assert_eq!(nat.action, RuleAction::Nat);
        assert_eq!(nat.action_detail.as_deref(), Some("10.0.0.5:80"));
        assert_eq!(r.targets.len(), 2);
        assert!(
            r.policies
                .iter()
                .any(|p| p.name == "inet filter input" && p.policy == "drop")
        );
        let empty = parse_nft(&fx("nft-json-empty.txt"), "", false, NOW).unwrap();
        assert!(empty.rules.is_empty() && empty.policies.is_empty());
        assert!(parse_nft("Error: Could not process rule", "", false, NOW).is_err());
    }

    #[test]
    fn iptables_words() {
        assert_eq!(
            words(r#"-A INPUT -m comment --comment "a \"b\" c" -j ACCEPT"#),
            [
                "-A",
                "INPUT",
                "-m",
                "comment",
                "--comment",
                "a \"b\" c",
                "-j",
                "ACCEPT"
            ]
        );
    }
}
