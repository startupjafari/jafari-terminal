//! What the rule editor sends ([`RuleSpec`], [`FirewallChange`]), checked
//! strictly, turned into each tool's own command, and the SSH lint: would
//! the ruleset after the change still let a NEW connection to this SSH
//! port through from where the user is (ТЗ §15 «предупреждать о риске
//! потери SSH-подключения»)?

use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::parse::{
    FirewallBackend, FirewallRule, FirewallRules, RuleAction, RuleDirection, cidr_contains,
    port_ranges,
};
use crate::remote::shell::Cmd;
use crate::{CoreError, CoreResult};

/// A rule as the editor describes it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RuleSpec {
    /// `in` or `out`.
    pub direction: RuleDirection,
    /// `allow`, `deny`, `reject` (and `limit` with ufw).
    pub action: RuleAction,
    /// `tcp`, `udp`; none = any.
    #[serde(default)]
    pub protocol: Option<String>,
    /// `22`, `80,443`, `6000-6007`.
    #[serde(default)]
    pub ports: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub interface: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
    /// iptables `filter/INPUT`, nftables `inet/filter/input`, firewalld zone.
    #[serde(default)]
    pub target: Option<String>,
    /// Insert at this position (1 = first); none = at the end.
    #[serde(default)]
    pub position: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export)]
pub enum FirewallChange {
    Add {
        spec: RuleSpec,
    },
    Delete {
        #[serde(rename = "ruleId")]
        rule_id: String,
    },
    Replace {
        #[serde(rename = "ruleId")]
        rule_id: String,
        spec: RuleSpec,
    },
    /// ufw only: `ufw enable` / `ufw disable`.
    SetEnabled {
        enabled: bool,
    },
}

// ---- validation ----

fn opt(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// An address or a network: `10.0.0.1`, `10.0.0.0/8`, `2001:db8::/32`.
pub fn check_cidr(field: &str, v: &str) -> CoreResult<IpAddr> {
    let (a, len) = match v.split_once('/') {
        Some((a, l)) => (a, Some(l)),
        None => (v, None),
    };
    let ip: IpAddr = a
        .parse()
        .map_err(|_| CoreError::invalid(field, "not an IP address or network"))?;
    if let Some(l) = len {
        let max = if ip.is_ipv4() { 32 } else { 128 };
        match l.parse::<u8>() {
            Ok(n) if n <= max => {}
            _ => return Err(CoreError::invalid(field, "bad prefix length")),
        }
    }
    Ok(ip)
}

/// `22`, `80,443`, `6000-6007` (or `6000:6007`): at most 15 items.
pub fn check_ports(v: &str) -> CoreResult<Vec<(u16, u16)>> {
    let bad = || CoreError::invalid("ports", "use 22, 80,443 or 6000-6007");
    if v.len() > 100
        || !v
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, ',' | ':' | '-'))
    {
        return Err(bad());
    }
    let mut out = Vec::new();
    for part in v.split(',') {
        let num = |s: &str| s.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(bad);
        let r = match part.split_once([':', '-']) {
            Some((a, b)) => (num(a)?, num(b)?),
            None => {
                let p = num(part)?;
                (p, p)
            }
        };
        if r.0 > r.1 {
            return Err(bad());
        }
        out.push(r);
    }
    if out.is_empty() || out.len() > 15 {
        return Err(bad());
    }
    Ok(out)
}

fn check_iface(v: &str) -> CoreResult<()> {
    let ok = !v.is_empty()
        && v.len() <= 15
        && !v.starts_with('-')
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("interface", "not an interface name"))
    }
}

fn check_comment(v: &str) -> CoreResult<()> {
    let ok = v.chars().count() <= 64
        && v.chars().all(|c| {
            c.is_alphanumeric()
                || matches!(
                    c,
                    ' ' | '.' | ',' | ':' | '_' | '-' | '/' | '(' | ')' | '@' | '+' | '='
                )
        });
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(
            "comment",
            "up to 64 letters, digits, spaces and . , : _ - / ( ) @ + =",
        ))
    }
}

/// Names of tables, chains and zones as the server reported them.
fn check_ident(field: &str, v: &str) -> CoreResult<()> {
    let ok = !v.is_empty()
        && v.len() <= 64
        && !v.starts_with('-')
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "unexpected characters"))
    }
}

/// The spec checked for `backend`; returns the address family it implies.
pub fn validate(spec: &RuleSpec, backend: FirewallBackend) -> CoreResult<Option<&'static str>> {
    if !matches!(spec.direction, RuleDirection::In | RuleDirection::Out) {
        return Err(CoreError::invalid("direction", "in or out"));
    }
    match spec.action {
        RuleAction::Allow | RuleAction::Deny | RuleAction::Reject => {}
        RuleAction::Limit if backend == FirewallBackend::Ufw => {}
        _ => {
            return Err(CoreError::invalid(
                "action",
                "not supported by this firewall",
            ));
        }
    }
    let proto = opt(&spec.protocol);
    if let Some(p) = proto
        && p != "tcp"
        && p != "udp"
    {
        return Err(CoreError::invalid("protocol", "tcp or udp"));
    }
    if let Some(p) = opt(&spec.ports) {
        let ranges = check_ports(p)?;
        let multi = ranges.len() > 1 || ranges[0].0 != ranges[0].1;
        // Only ufw takes a lone port for both protocols.
        if proto.is_none() && (backend != FirewallBackend::Ufw || multi) {
            return Err(CoreError::invalid(
                "protocol",
                "choose tcp or udp for these ports",
            ));
        }
        if backend == FirewallBackend::Firewalld && ranges.len() > 1 {
            return Err(CoreError::invalid(
                "ports",
                "firewalld takes one port or range per rule",
            ));
        }
    }
    let mut family = None;
    for (field, v) in [
        ("source", opt(&spec.source)),
        ("destination", opt(&spec.destination)),
    ] {
        if let Some(v) = v {
            let ip = check_cidr(field, v)?;
            let f = if ip.is_ipv4() { "ipv4" } else { "ipv6" };
            if family.is_some_and(|x| x != f) {
                return Err(CoreError::invalid(field, "mixes IPv4 and IPv6"));
            }
            family = Some(f);
        }
    }
    if let Some(i) = opt(&spec.interface) {
        check_iface(i)?;
    }
    if let Some(c) = opt(&spec.comment) {
        check_comment(c)?;
    }
    if spec.position == Some(0) {
        return Err(CoreError::invalid("position", "starts at 1"));
    }
    match backend {
        FirewallBackend::Ufw => {}
        FirewallBackend::Iptables | FirewallBackend::Nftables => {
            let t =
                opt(&spec.target).ok_or_else(|| CoreError::invalid("target", "choose a chain"))?;
            for part in t.split('/') {
                check_ident("target", part)?;
            }
            let n = t.split('/').count();
            if (backend == FirewallBackend::Iptables && n != 2)
                || (backend == FirewallBackend::Nftables && n != 3)
            {
                return Err(CoreError::invalid("target", "unknown chain"));
            }
        }
        FirewallBackend::Firewalld => {
            if spec.direction != RuleDirection::In {
                return Err(CoreError::invalid(
                    "direction",
                    "firewalld zones filter incoming traffic",
                ));
            }
            if opt(&spec.interface).is_some() {
                return Err(CoreError::invalid(
                    "interface",
                    "firewalld binds interfaces to zones",
                ));
            }
            if spec.position.is_some() {
                return Err(CoreError::invalid(
                    "position",
                    "firewalld orders rules itself",
                ));
            }
            if let Some(t) = opt(&spec.target) {
                check_ident("target", t)?;
            }
        }
    }
    Ok(family)
}

// ---- the rule the spec makes (for the lint and the preview) ----

pub fn rule_of(spec: &RuleSpec, backend: FirewallBackend, family: Option<&str>) -> FirewallRule {
    let target = opt(&spec.target).map(str::to_owned);
    let chain = match backend {
        FirewallBackend::Iptables => target
            .as_deref()
            .and_then(|t| t.split('/').nth(1))
            .map(str::to_owned),
        FirewallBackend::Nftables => target
            .as_deref()
            .and_then(|t| t.split('/').nth(2))
            .map(str::to_owned),
        _ => None,
    };
    FirewallRule {
        id: "new".into(),
        position: spec.position.unwrap_or(u32::MAX),
        direction: spec.direction,
        action: spec.action,
        action_detail: None,
        protocol: opt(&spec.protocol).map(str::to_owned),
        ports: opt(&spec.ports).map(str::to_owned),
        source: opt(&spec.source).map(str::to_owned),
        destination: opt(&spec.destination).map(str::to_owned),
        interface: opt(&spec.interface).map(str::to_owned),
        family: family.map(str::to_owned),
        table: match backend {
            FirewallBackend::Iptables => Some("filter".into()),
            FirewallBackend::Nftables => target
                .as_deref()
                .map(|t| t.split('/').take(2).collect::<Vec<_>>().join(" ")),
            _ => None,
        },
        chain,
        zone: (backend == FirewallBackend::Firewalld).then(|| target.unwrap_or_default()),
        comment: opt(&spec.comment).map(str::to_owned),
        raw: String::new(),
        editable: true,
        established_only: false,
    }
}

// ---- per-tool commands ----

fn ufw_ports(p: &str) -> String {
    p.replace('-', ":")
}

/// `ufw [insert N] allow in on eth0 proto tcp from X to Y port P comment C`.
pub fn ufw_add(spec: &RuleSpec, insert_at: Option<u32>) -> CoreResult<Cmd> {
    let mut c = Cmd::new("ufw");
    if let Some(n) = insert_at {
        c = c.flag("insert").arg(n.to_string())?;
    }
    c = c.flag(match spec.action {
        RuleAction::Allow => "allow",
        RuleAction::Deny => "deny",
        RuleAction::Reject => "reject",
        _ => "limit",
    });
    c = c.flag(if spec.direction == RuleDirection::Out {
        "out"
    } else {
        "in"
    });
    if let Some(i) = opt(&spec.interface) {
        c = c.flag("on").arg(i)?;
    }
    if let Some(p) = opt(&spec.protocol) {
        c = c.flag("proto").arg(p)?;
    }
    c = c.flag("from").arg(opt(&spec.source).unwrap_or("any"))?;
    c = c.flag("to").arg(opt(&spec.destination).unwrap_or("any"))?;
    if let Some(p) = opt(&spec.ports) {
        c = c.flag("port").arg(ufw_ports(p))?;
    }
    if let Some(m) = opt(&spec.comment) {
        c = c.flag("comment").arg(m)?;
    }
    Ok(c)
}

fn ipt_program(family: Option<&str>) -> &'static str {
    if family == Some("ipv6") {
        "ip6tables"
    } else {
        "iptables"
    }
}

/// The match and target part of an iptables rule.
fn ipt_spec(mut c: Cmd, spec: &RuleSpec) -> CoreResult<Cmd> {
    if let Some(i) = opt(&spec.interface) {
        c = c
            .flag(if spec.direction == RuleDirection::Out {
                "-o"
            } else {
                "-i"
            })
            .arg(i)?;
    }
    if let Some(p) = opt(&spec.protocol) {
        c = c.flag("-p").arg(p)?;
    }
    if let Some(s) = opt(&spec.source) {
        c = c.flag("-s").arg(s)?;
    }
    if let Some(d) = opt(&spec.destination) {
        c = c.flag("-d").arg(d)?;
    }
    if let Some(p) = opt(&spec.ports) {
        let p = p.replace('-', ":");
        c = if p.contains(',') {
            c.flag("-m").flag("multiport").flag("--dports").arg(p)?
        } else {
            c.flag("--dport").arg(p)?
        };
    }
    if let Some(m) = opt(&spec.comment) {
        c = c.flag("-m").flag("comment").flag("--comment").arg(m)?;
    }
    Ok(c.flag("-j").flag(match spec.action {
        RuleAction::Allow => "ACCEPT",
        RuleAction::Reject => "REJECT",
        _ => "DROP",
    }))
}

fn ipt_chain(spec: &RuleSpec) -> CoreResult<String> {
    let t = opt(&spec.target).unwrap_or("");
    match t.split_once('/') {
        Some(("filter", chain)) => Ok(chain.to_owned()),
        _ => Err(CoreError::invalid(
            "target",
            "only the filter table is edited",
        )),
    }
}

pub fn ipt_add(spec: &RuleSpec, family: Option<&str>) -> CoreResult<Cmd> {
    let chain = ipt_chain(spec)?;
    let mut c = Cmd::new(ipt_program(family)).flag("-t").flag("filter");
    c = match spec.position {
        Some(n) => c.flag("-I").arg(&chain)?.arg(n.to_string())?,
        None => c.flag("-A").arg(&chain)?,
    };
    ipt_spec(c, spec)
}

pub fn ipt_replace(spec: &RuleSpec, family: Option<&str>, n: u32) -> CoreResult<Cmd> {
    let chain = ipt_chain(spec)?;
    let c = Cmd::new(ipt_program(family))
        .flag("-t")
        .flag("filter")
        .flag("-R")
        .arg(&chain)?
        .arg(n.to_string())?;
    ipt_spec(c, spec)
}

/// The expression of an nftables rule (`ip saddr … tcp dport … accept`).
fn nft_expr(
    mut c: Cmd,
    spec: &RuleSpec,
    family: Option<&str>,
    table_family: &str,
) -> CoreResult<Cmd> {
    let ipf = match (family, table_family) {
        (Some("ipv6"), "ip") | (Some("ipv4"), "ip6") => {
            return Err(CoreError::invalid(
                "source",
                "does not fit the table's address family",
            ));
        }
        (Some("ipv6"), _) | (None, "ip6") => "ip6",
        _ => "ip",
    };
    if let Some(i) = opt(&spec.interface) {
        c = c
            .flag(if spec.direction == RuleDirection::Out {
                "oifname"
            } else {
                "iifname"
            })
            .arg(format!("\"{i}\""))?;
    }
    if let Some(s) = opt(&spec.source) {
        c = c
            .flag(if ipf == "ip6" { "ip6" } else { "ip" })
            .flag("saddr")
            .arg(s)?;
    }
    if let Some(d) = opt(&spec.destination) {
        c = c
            .flag(if ipf == "ip6" { "ip6" } else { "ip" })
            .flag("daddr")
            .arg(d)?;
    }
    match (opt(&spec.protocol), opt(&spec.ports)) {
        (Some(p), Some(ports)) => {
            let ports = ports.replace(':', "-");
            c = c.arg(p)?.flag("dport");
            c = if ports.contains(',') {
                c.flag("{").arg(ports)?.flag("}")
            } else {
                c.arg(ports)?
            };
        }
        (Some(p), None) => c = c.flag("meta").flag("l4proto").arg(p)?,
        _ => {}
    }
    c = c.flag(match spec.action {
        RuleAction::Allow => "accept",
        RuleAction::Reject => "reject",
        _ => "drop",
    });
    // nft takes the comment after the verdict (checked live, nft 1.0.9).
    if let Some(m) = opt(&spec.comment) {
        c = c.flag("comment").arg(format!("\"{m}\""))?;
    }
    Ok(c)
}

fn nft_target(spec: &RuleSpec) -> CoreResult<(String, String, String)> {
    let t = opt(&spec.target).unwrap_or("");
    let p: Vec<&str> = t.split('/').collect();
    match p.as_slice() {
        [f, tb, ch] => Ok(((*f).into(), (*tb).into(), (*ch).into())),
        _ => Err(CoreError::invalid("target", "unknown chain")),
    }
}

/// `nft add rule F T C …` or, before the rule with `before_handle`, `nft insert rule F T C position H …`.
pub fn nft_add(
    spec: &RuleSpec,
    family: Option<&str>,
    before_handle: Option<u64>,
) -> CoreResult<Cmd> {
    let (f, tb, ch) = nft_target(spec)?;
    let mut c = Cmd::new("nft")
        .flag(if before_handle.is_some() {
            "insert"
        } else {
            "add"
        })
        .flag("rule");
    c = c.arg(&f)?.arg(&tb)?.arg(&ch)?;
    if let Some(h) = before_handle {
        c = c.flag("position").arg(h.to_string())?;
    }
    nft_expr(c, spec, family, &f)
}

pub fn nft_replace(spec: &RuleSpec, family: Option<&str>, handle: u64) -> CoreResult<Cmd> {
    let (f, tb, ch) = nft_target(spec)?;
    let c = Cmd::new("nft")
        .flag("replace")
        .flag("rule")
        .arg(&f)?
        .arg(&tb)?
        .arg(&ch)?
        .flag("handle")
        .arg(handle.to_string())?;
    nft_expr(c, spec, family, &f)
}

/// A firewalld rich rule from the spec.
pub fn rich_rule_text(spec: &RuleSpec, family: Option<&str>) -> String {
    let mut parts = vec!["rule".to_owned()];
    if let Some(f) = family {
        parts.push(format!("family=\"{f}\""));
    }
    if let Some(s) = opt(&spec.source) {
        parts.push(format!("source address=\"{s}\""));
    }
    if let Some(d) = opt(&spec.destination) {
        parts.push(format!("destination address=\"{d}\""));
    }
    match (opt(&spec.ports), opt(&spec.protocol)) {
        (Some(port), Some(proto)) => {
            parts.push(format!(
                "port port=\"{}\" protocol=\"{proto}\"",
                port.replace(':', "-")
            ));
        }
        (None, Some(proto)) => parts.push(format!("protocol value=\"{proto}\"")),
        _ => {}
    }
    parts.push(
        match spec.action {
            RuleAction::Allow => "accept",
            RuleAction::Reject => "reject",
            _ => "drop",
        }
        .to_owned(),
    );
    parts.join(" ")
}

/// `firewall-cmd [--permanent] --zone=Z --add-rich-rule=…` (or remove).
pub fn firewalld_rich(zone: &str, rule: &str, add: bool, permanent: bool) -> CoreResult<Cmd> {
    check_ident("zone", zone)?;
    let mut c = Cmd::new("firewall-cmd");
    if permanent {
        c = c.flag("--permanent");
    }
    c = c.flag("--zone").arg(zone)?;
    c = c
        .flag(if add {
            "--add-rich-rule"
        } else {
            "--remove-rich-rule"
        })
        .arg(rule)?;
    Ok(c)
}

/// Removing (or adding back) a non-rich firewalld entry: `service`, `port`,
/// `protocol`, `source-port`, `forward-port`.
pub fn firewalld_item(
    zone: &str,
    kind: &str,
    value: &str,
    add: bool,
    permanent: bool,
) -> CoreResult<Cmd> {
    check_ident("zone", zone)?;
    let flag: &'static str = match (kind, add) {
        ("service", true) => "--add-service",
        ("service", false) => "--remove-service",
        ("port", true) => "--add-port",
        ("port", false) => "--remove-port",
        ("protocol", true) => "--add-protocol",
        ("protocol", false) => "--remove-protocol",
        ("source-port", true) => "--add-source-port",
        ("source-port", false) => "--remove-source-port",
        ("forward-port", true) => "--add-forward-port",
        ("forward-port", false) => "--remove-forward-port",
        _ => return Err(CoreError::invalid("ruleId", "unknown firewalld entry")),
    };
    if value.is_empty() || value.contains(['\n', '\r', '\0', '"', '\'']) || value.starts_with('-') {
        return Err(CoreError::invalid("ruleId", "unexpected characters"));
    }
    let mut c = Cmd::new("firewall-cmd");
    if permanent {
        c = c.flag("--permanent");
    }
    c.flag("--zone").arg(zone)?.flag(flag).arg(value)
}

// ---- the SSH lint ----

/// Where the user's SSH connection comes from and goes to, as the server
/// sees it (`$SSH_CONNECTION`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SshContext {
    pub client_ip: Option<String>,
    pub server_ip: Option<String>,
    pub server_port: Option<u16>,
}

impl SshContext {
    /// `10.0.0.2 51234 10.0.0.5 22`.
    pub fn parse(line: &str) -> Self {
        let w: Vec<&str> = line.split_whitespace().collect();
        if w.len() != 4 {
            return Self::default();
        }
        let ip = |s: &str| s.parse::<IpAddr>().ok().map(|a| a.to_string());
        Self {
            client_ip: ip(w[0]),
            server_ip: ip(w[2]),
            server_port: w[3].parse().ok(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SshVerdict {
    Allowed,
    Blocked,
    /// A jump, a set, an unknown service, an interface …: cannot tell.
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Hit {
    Yes,
    No,
    Maybe,
}

fn rule_hits_ssh(r: &FirewallRule, ssh: &SshContext, port: u16) -> Hit {
    if r.direction != RuleDirection::In || r.established_only {
        return Hit::No;
    }
    if r.protocol
        .as_deref()
        .is_some_and(|p| p != "tcp" && p != "all")
    {
        return Hit::No;
    }
    let client: Option<IpAddr> = ssh.client_ip.as_deref().and_then(|c| c.parse().ok());
    if let (Some(f), Some(c)) = (r.family.as_deref(), client) {
        // ufw's `(v6)` twins and family-specific tables.
        let v4 = c.is_ipv4() || c.to_string().starts_with("::ffff:");
        if (f == "ipv6" && v4) || (f == "ipv4" && !v4) {
            return Hit::No;
        }
    }
    let mut hit = Hit::Yes;
    if let Some(p) = &r.ports {
        match port_ranges(p) {
            Some(ranges) => {
                if !ranges.iter().any(|(a, b)| (*a..=*b).contains(&port)) {
                    return Hit::No;
                }
            }
            None => hit = Hit::Maybe,
        }
    }
    for (net, addr) in [
        (&r.source, client),
        (
            &r.destination,
            ssh.server_ip.as_deref().and_then(|s| s.parse().ok()),
        ),
    ] {
        if let Some(net) = net {
            match addr.and_then(|a| cidr_contains(net, a)) {
                Some(true) => {}
                Some(false) => return Hit::No,
                None => hit = Hit::Maybe,
            }
        }
    }
    if r.interface.as_deref().is_some_and(|i| i == "lo") {
        return Hit::No;
    }
    hit
}

/// The first rule that decides, in order; then the policy. A rule that
/// may or may not match only matters when it would decide differently.
fn first_match<'a>(
    rules: impl Iterator<Item = &'a FirewallRule>,
    ssh: &SshContext,
    port: u16,
    policy: Option<&str>,
) -> SshVerdict {
    let mut maybes: Vec<SshVerdict> = Vec::new();
    let settle = |v: SshVerdict, maybes: &[SshVerdict]| {
        if maybes.iter().all(|m| *m == v) {
            v
        } else {
            SshVerdict::Unknown
        }
    };
    for r in rules {
        let hit = rule_hits_ssh(r, ssh, port);
        if hit == Hit::No {
            continue;
        }
        let verdict = match r.action {
            RuleAction::Allow | RuleAction::Limit => SshVerdict::Allowed,
            RuleAction::Deny | RuleAction::Reject => SshVerdict::Blocked,
            RuleAction::Log | RuleAction::Nat | RuleAction::Other => continue,
            RuleAction::Jump => SshVerdict::Unknown,
        };
        if hit == Hit::Yes {
            return settle(verdict, &maybes);
        }
        maybes.push(verdict);
    }
    let fallback = match policy.map(str::to_ascii_lowercase).as_deref() {
        Some("deny" | "drop" | "reject") => SshVerdict::Blocked,
        Some("allow" | "accept") | None => SshVerdict::Allowed,
        _ => SshVerdict::Unknown,
    };
    settle(fallback, &maybes)
}

/// Whether a new SSH connection from `ssh.client_ip` to `ssh.server_port`
/// passes `rules`, as far as the model can tell.
pub fn ssh_verdict(rules: &FirewallRules, ssh: &SshContext) -> SshVerdict {
    let Some(port) = ssh.server_port else {
        return SshVerdict::Unknown;
    };
    let policy = |dir: RuleDirection, name: Option<&str>| {
        rules
            .policies
            .iter()
            .find(|p| p.direction == dir && name.is_none_or(|n| p.name == n))
            .map(|p| p.policy.as_str())
    };
    match rules.backend {
        FirewallBackend::Ufw => {
            if !rules.enabled {
                return SshVerdict::Allowed;
            }
            first_match(
                rules.rules.iter(),
                ssh,
                port,
                policy(RuleDirection::In, Some("incoming")),
            )
        }
        FirewallBackend::Iptables => {
            let v6 = ssh
                .client_ip
                .as_deref()
                .and_then(|c| c.parse::<IpAddr>().ok())
                .is_some_and(|c| c.is_ipv6());
            let fam = if v6 { "ipv6" } else { "ipv4" };
            let chain = rules.rules.iter().filter(|r| {
                r.table.as_deref() == Some("filter")
                    && r.chain.as_deref() == Some("INPUT")
                    && r.family.as_deref() == Some(fam)
            });
            first_match(
                chain,
                ssh,
                port,
                policy(RuleDirection::In, Some(&format!("INPUT ({fam})"))),
            )
        }
        FirewallBackend::Nftables => {
            // Every base chain on the input hook must let it through.
            let chains: Vec<&str> = rules
                .policies
                .iter()
                .filter(|p| p.direction == RuleDirection::In)
                .map(|p| p.name.as_str())
                .collect();
            let mut out = SshVerdict::Allowed;
            for name in chains {
                let rs = rules.rules.iter().filter(|r| {
                    r.table
                        .as_deref()
                        .zip(r.chain.as_deref())
                        .is_some_and(|(t, c)| format!("{t} {c}") == name)
                });
                match first_match(rs, ssh, port, policy(RuleDirection::In, Some(name))) {
                    SshVerdict::Blocked => return SshVerdict::Blocked,
                    SshVerdict::Unknown => out = SshVerdict::Unknown,
                    SshVerdict::Allowed => {}
                }
            }
            out
        }
        FirewallBackend::Firewalld => {
            if !rules.enabled {
                return SshVerdict::Allowed;
            }
            let Some(zone) = rules.default_zone.as_deref() else {
                return SshVerdict::Unknown;
            };
            let in_zone: Vec<&FirewallRule> = rules
                .rules
                .iter()
                .filter(|r| r.zone.as_deref() == Some(zone))
                .collect();
            // firewalld order: deny rich rules before anything that allows.
            let denies = in_zone
                .iter()
                .copied()
                .filter(|r| matches!(r.action, RuleAction::Deny | RuleAction::Reject));
            let allows = in_zone
                .iter()
                .copied()
                .filter(|r| r.action == RuleAction::Allow);
            let target = policy(RuleDirection::In, Some(zone)).unwrap_or("default");
            let fallback = if target.eq_ignore_ascii_case("ACCEPT") {
                "accept"
            } else {
                "reject"
            };
            first_match(denies.chain(allows), ssh, port, Some(fallback))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RiskLevel {
    None,
    Warning,
    /// Refused: the change would cut new SSH connections to this server.
    Block,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RiskReason {
    /// After the change a new SSH connection from here is blocked.
    BlocksSsh,
    /// The rule changed matches the SSH connection.
    TouchesSsh,
    /// The model cannot tell whether SSH stays open.
    SshUncertain,
    /// The model says SSH is blocked already (you connect some other way).
    AlreadyBlocked,
    /// The server did not say where the SSH connection comes from.
    NoSshContext,
    /// Turns the firewall off.
    DisablesFirewall,
    /// Another front-end (ufw, firewalld) manages these rules and may
    /// overwrite the change on its next reload.
    ManagedByOther,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChangeRisk {
    pub level: RiskLevel,
    pub reasons: Vec<RiskReason>,
    pub before: SshVerdict,
    pub after: SshVerdict,
}

/// The ruleset as it would be after `change` (for the lint only).
pub fn simulate(
    rules: &FirewallRules,
    change: &FirewallChange,
    added: Option<FirewallRule>,
) -> FirewallRules {
    let mut next = rules.clone();
    let place = |next: &mut FirewallRules, new: FirewallRule, at: Option<usize>| {
        // Among the rules of the same chain (zone): the n-th of them.
        let same =
            |r: &FirewallRule| r.chain == new.chain && r.table == new.table && r.zone == new.zone;
        let idx = match (at, new.position) {
            (Some(i), _) => i,
            (None, u32::MAX) => next
                .rules
                .iter()
                .rposition(same)
                .map_or(next.rules.len(), |i| i + 1),
            (None, n) => next
                .rules
                .iter()
                .enumerate()
                .filter(|(_, r)| same(r))
                .nth(n as usize - 1)
                .map_or(next.rules.len(), |(i, _)| i),
        };
        next.rules.insert(idx.min(next.rules.len()), new);
    };
    match change {
        FirewallChange::Add { .. } => {
            if let Some(new) = added {
                place(&mut next, new, None);
            }
        }
        FirewallChange::Delete { rule_id } => next.rules.retain(|r| &r.id != rule_id),
        FirewallChange::Replace { rule_id, .. } => {
            if let Some(i) = next.rules.iter().position(|r| &r.id == rule_id) {
                next.rules.remove(i);
                if let Some(new) = added {
                    place(&mut next, new, Some(i));
                }
            }
        }
        FirewallChange::SetEnabled { enabled } => next.enabled = *enabled,
    }
    next
}

/// The lint: how risky `change` is for the SSH connection.
pub fn assess(
    rules: &FirewallRules,
    change: &FirewallChange,
    added: Option<FirewallRule>,
    ssh: &SshContext,
    managed_by_other: bool,
) -> ChangeRisk {
    let before = ssh_verdict(rules, ssh);
    let after = ssh_verdict(&simulate(rules, change, added.clone()), ssh);
    let mut reasons = Vec::new();
    let mut level = RiskLevel::None;
    let mut raise = |l: RiskLevel, r: RiskReason, reasons: &mut Vec<RiskReason>| {
        level = level.max(l);
        if !reasons.contains(&r) {
            reasons.push(r);
        }
    };
    if ssh.server_port.is_none() {
        raise(RiskLevel::Warning, RiskReason::NoSshContext, &mut reasons);
    }
    match (before, after) {
        (SshVerdict::Blocked, SshVerdict::Blocked) => {
            raise(RiskLevel::Warning, RiskReason::AlreadyBlocked, &mut reasons);
        }
        (_, SshVerdict::Blocked) => raise(RiskLevel::Block, RiskReason::BlocksSsh, &mut reasons),
        (_, SshVerdict::Unknown) => {
            raise(RiskLevel::Warning, RiskReason::SshUncertain, &mut reasons)
        }
        _ => {}
    }
    if let Some(port) = ssh.server_port {
        let touched: Vec<&FirewallRule> = match change {
            FirewallChange::Delete { rule_id } | FirewallChange::Replace { rule_id, .. } => {
                rules.rules.iter().filter(|r| &r.id == rule_id).collect()
            }
            _ => vec![],
        };
        let hits = touched
            .into_iter()
            .chain(added.as_ref())
            .any(|r| rule_hits_ssh(r, ssh, port) != Hit::No);
        if hits {
            raise(RiskLevel::Warning, RiskReason::TouchesSsh, &mut reasons);
        }
    }
    if matches!(change, FirewallChange::SetEnabled { enabled: false }) {
        raise(
            RiskLevel::Warning,
            RiskReason::DisablesFirewall,
            &mut reasons,
        );
    }
    if managed_by_other {
        raise(RiskLevel::Warning, RiskReason::ManagedByOther, &mut reasons);
    }
    ChangeRisk {
        level,
        reasons,
        before,
        after,
    }
}

#[cfg(test)]
mod tests {
    use super::super::parse::{parse_firewalld, parse_iptables, parse_nft, parse_ufw};
    use super::*;

    fn fx(name: &str) -> String {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/remote/firewall/fixtures")
            .join(name);
        std::fs::read_to_string(p).unwrap()
    }

    fn spec(action: RuleAction, ports: Option<&str>, source: Option<&str>) -> RuleSpec {
        RuleSpec {
            direction: RuleDirection::In,
            action,
            protocol: Some("tcp".into()),
            ports: ports.map(Into::into),
            source: source.map(Into::into),
            destination: None,
            interface: None,
            comment: None,
            target: None,
            position: None,
        }
    }

    fn ssh(client: &str, port: u16) -> SshContext {
        SshContext::parse(&format!("{client} 50000 10.0.0.5 {port}"))
    }

    #[test]
    fn validation() {
        let ok = spec(RuleAction::Allow, Some("80,443"), Some("10.0.0.0/8"));
        assert_eq!(validate(&ok, FirewallBackend::Ufw).unwrap(), Some("ipv4"));
        let mut bad = ok.clone();
        bad.ports = Some("22;reboot".into());
        assert!(validate(&bad, FirewallBackend::Ufw).is_err());
        bad.ports = Some("70000".into());
        assert!(validate(&bad, FirewallBackend::Ufw).is_err());
        bad.ports = Some("90-80".into());
        assert!(validate(&bad, FirewallBackend::Ufw).is_err());
        let mut s = ok.clone();
        s.source = Some("10.0.0.0/33".into());
        assert!(validate(&s, FirewallBackend::Ufw).is_err());
        s.source = Some("$(id)".into());
        assert!(validate(&s, FirewallBackend::Ufw).is_err());
        let mut c = ok.clone();
        c.comment = Some("web \"x\"".into());
        assert!(validate(&c, FirewallBackend::Ufw).is_err());
        c.comment = Some("веб-сервер (prod)".into());
        assert!(validate(&c, FirewallBackend::Ufw).is_ok());
        let mut no_proto = ok.clone();
        no_proto.protocol = None;
        assert!(
            validate(&no_proto, FirewallBackend::Ufw).is_err(),
            "a list needs a protocol"
        );
        no_proto.ports = Some("23".into());
        assert!(validate(&no_proto, FirewallBackend::Ufw).is_ok());
        assert!(validate(&no_proto, FirewallBackend::Iptables).is_err());
        let mut lim = ok.clone();
        lim.action = RuleAction::Limit;
        assert!(validate(&lim, FirewallBackend::Nftables).is_err());
        let mut mixed = ok.clone();
        mixed.destination = Some("2001:db8::1".into());
        assert!(validate(&mixed, FirewallBackend::Ufw).is_err());
        let mut ipt = ok.clone();
        ipt.target = Some("filter/INPUT".into());
        assert!(validate(&ipt, FirewallBackend::Iptables).is_ok());
        ipt.target = Some("filter/IN PUT".into());
        assert!(validate(&ipt, FirewallBackend::Iptables).is_err());
        let mut fwd = ok;
        fwd.ports = Some("80".into());
        fwd.direction = RuleDirection::Out;
        assert!(validate(&fwd, FirewallBackend::Firewalld).is_err());
    }

    #[test]
    fn commands_per_tool() {
        let mut s = spec(RuleAction::Allow, Some("5432"), Some("10.0.0.0/8"));
        s.comment = Some("postgres LAN".into());
        assert_eq!(
            ufw_add(&s, Some(2)).unwrap().line(),
            "ufw insert 2 allow in proto tcp from 10.0.0.0/8 to any port 5432 comment 'postgres LAN'"
        );
        s.target = Some("filter/INPUT".into());
        assert_eq!(
            ipt_add(&s, Some("ipv4")).unwrap().line(),
            "iptables -t filter -A INPUT -p tcp -s 10.0.0.0/8 --dport 5432 -m comment --comment 'postgres LAN' -j ACCEPT"
        );
        let mut web = spec(RuleAction::Reject, Some("80,443"), None);
        web.target = Some("inet/filter/input".into());
        web.interface = Some("eth0".into());
        assert_eq!(
            nft_add(&web, None, Some(7)).unwrap().line(),
            "nft insert rule inet filter input position 7 iifname '\"eth0\"' tcp dport { 80,443 } reject"
        );
        let mut v6 = spec(RuleAction::Deny, None, Some("2001:db8::/32"));
        v6.target = Some("ip/filter/input".into());
        assert!(nft_add(&v6, Some("ipv6"), None).is_err());
        v6.target = Some("inet/filter/input".into());
        assert_eq!(
            nft_add(&v6, Some("ipv6"), None).unwrap().line(),
            "nft add rule inet filter input ip6 saddr 2001:db8::/32 meta l4proto tcp drop"
        );
        let rich = rich_rule_text(
            &spec(RuleAction::Allow, Some("6000:6007"), Some("10.0.0.0/8")),
            Some("ipv4"),
        );
        assert_eq!(
            rich,
            "rule family=\"ipv4\" source address=\"10.0.0.0/8\" port port=\"6000-6007\" protocol=\"tcp\" accept"
        );
        assert_eq!(
            firewalld_rich("public", &rich, true, false).unwrap().line(),
            format!("firewall-cmd --zone public --add-rich-rule '{rich}'")
        );
        assert!(firewalld_item("public", "service", "ssh", false, true).is_ok());
        assert!(firewalld_item("public", "service", "-x", false, true).is_err());
        assert!(firewalld_item("pub lic", "service", "ssh", false, true).is_err());
    }

    #[test]
    fn ssh_context() {
        let c = SshContext::parse("192.0.2.7 51234 10.0.0.5 2222");
        assert_eq!(c.client_ip.as_deref(), Some("192.0.2.7"));
        assert_eq!(c.server_port, Some(2222));
        assert_eq!(SshContext::parse(""), SshContext::default());
        assert_eq!(
            SshContext::parse("::1 5 ::1 22").client_ip.as_deref(),
            Some("::1")
        );
    }

    #[test]
    fn ufw_lint() {
        let rules = parse_ufw(&fx("ufw-numbered.txt"), &fx("ufw-verbose.txt"), 0);
        let me = ssh("192.0.2.7", 22);
        assert_eq!(ssh_verdict(&rules, &me), SshVerdict::Allowed);
        // Deleting the only IPv4 SSH allow: default deny → blocked.
        let del = FirewallChange::Delete {
            rule_id: "1".into(),
        };
        let r = assess(&rules, &del, None, &me, false);
        assert_eq!(r.level, RiskLevel::Block);
        assert_eq!(r.reasons, [RiskReason::BlocksSsh, RiskReason::TouchesSsh]);
        // Deleting something else is fine.
        let r = assess(
            &rules,
            &FirewallChange::Delete {
                rule_id: "4".into(),
            },
            None,
            &me,
            false,
        );
        assert_eq!(r.level, RiskLevel::None);
        // A deny for my address inserted first: blocked.
        let mut deny = spec(RuleAction::Deny, None, Some("192.0.2.0/24"));
        deny.protocol = None;
        deny.position = Some(1);
        let new = rule_of(&deny, FirewallBackend::Ufw, Some("ipv4"));
        let add = FirewallChange::Add { spec: deny.clone() };
        assert_eq!(
            assess(&rules, &add, Some(new), &me, false).level,
            RiskLevel::Block
        );
        // The same deny appended after the SSH allow: only a warning.
        deny.position = None;
        let new = rule_of(&deny, FirewallBackend::Ufw, Some("ipv4"));
        let r = assess(
            &rules,
            &FirewallChange::Add { spec: deny },
            Some(new),
            &me,
            false,
        );
        assert_eq!(r.level, RiskLevel::Warning);
        // From another network the deny does not matter.
        let other = ssh("198.51.100.9", 22);
        let mut deny = spec(RuleAction::Deny, None, Some("192.0.2.0/24"));
        deny.position = Some(1);
        let new = rule_of(&deny, FirewallBackend::Ufw, Some("ipv4"));
        assert_eq!(
            assess(
                &rules,
                &FirewallChange::Add { spec: deny },
                Some(new),
                &other,
                false
            )
            .level,
            RiskLevel::None
        );
        // Turning ufw off: a warning, never a block.
        let off = assess(
            &rules,
            &FirewallChange::SetEnabled { enabled: false },
            None,
            &me,
            false,
        );
        assert_eq!(off.level, RiskLevel::Warning);
        assert_eq!(off.after, SshVerdict::Allowed);
        // An SSH server on 2222 (LIMIT rule): deleting it blocks.
        let alt = ssh("192.0.2.7", 2222);
        assert_eq!(
            assess(
                &rules,
                &FirewallChange::Delete {
                    rule_id: "2".into()
                },
                None,
                &alt,
                false
            )
            .level,
            RiskLevel::Block
        );
        // No $SSH_CONNECTION: a warning, the model cannot judge.
        let none = assess(&rules, &del, None, &SshContext::default(), false);
        assert_eq!(none.level, RiskLevel::Warning);
        assert!(none.reasons.contains(&RiskReason::NoSshContext));
    }

    #[test]
    fn iptables_nft_and_firewalld_lint() {
        let ipt = parse_iptables(
            &fx("iptables-save-legacy.txt"),
            &fx("ip6tables-save-legacy.txt"),
            0,
        );
        let me = ssh("192.0.2.7", 22);
        assert_eq!(ssh_verdict(&ipt, &me), SshVerdict::Allowed);
        let r = assess(
            &ipt,
            &FirewallChange::Delete {
                rule_id: "ipv4/filter/INPUT/3".into(),
            },
            None,
            &me,
            false,
        );
        assert_eq!(r.level, RiskLevel::Block, "INPUT policy is DROP");
        // A jump before the decision: cannot tell.
        let me23 = ssh("192.0.2.7", 23);
        assert_eq!(ssh_verdict(&ipt, &me23), SshVerdict::Unknown);

        let nft = parse_nft(&fx("nft-json.txt"), &fx("nft-a.txt"), false, 0).unwrap();
        assert_eq!(ssh_verdict(&nft, &me), SshVerdict::Allowed);
        let r = assess(
            &nft,
            &FirewallChange::Delete {
                rule_id: "inet/filter/input/7".into(),
            },
            None,
            &me,
            false,
        );
        assert_eq!(r.level, RiskLevel::Block);
        let mut rej = spec(RuleAction::Reject, Some("22"), None);
        rej.target = Some("inet/filter/input".into());
        rej.position = Some(1);
        let new = rule_of(&rej, FirewallBackend::Nftables, None);
        assert_eq!(
            assess(
                &nft,
                &FirewallChange::Add { spec: rej },
                Some(new),
                &me,
                true
            )
            .reasons,
            [
                RiskReason::BlocksSsh,
                RiskReason::TouchesSsh,
                RiskReason::ManagedByOther
            ]
        );

        let fwd = parse_firewalld(&fx("firewalld-list-all-zones.txt"), "public", true, 0);
        assert_eq!(ssh_verdict(&fwd, &me), SshVerdict::Allowed);
        let r = assess(
            &fwd,
            &FirewallChange::Delete {
                rule_id: "public/service/ssh".into(),
            },
            None,
            &me,
            false,
        );
        assert_eq!(r.level, RiskLevel::Block);
        // 203.0.113.7 is dropped by a rich rule already.
        let banned = ssh("203.0.113.7", 22);
        assert_eq!(ssh_verdict(&fwd, &banned), SshVerdict::Blocked);
    }
}
