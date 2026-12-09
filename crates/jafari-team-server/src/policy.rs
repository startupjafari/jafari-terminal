//! Access policy evaluation: which certificate principals a member gets, for
//! how long and with which restrictions (ARCHITECTURE §3.1, threat T7).
//!
//! A member's certificate is one object, so everything that several matching
//! policies disagree on resolves to the most restrictive reading:
//! - principals: the union (each policy grants its own);
//! - lifetime: the shortest, clamped to what the CA signs at all;
//! - port/agent forwarding: only when every matching policy permits it;
//! - source addresses: the intersection of the restricted policies' networks.
//!   If two policies allow disjoint networks, no address satisfies both and
//!   the member gets no certificate until an admin fixes the policies.

use std::collections::BTreeSet;
use std::fmt;
use std::net::IpAddr;

use jafari_team_ca::{MAX_TTL_SECS, MIN_TTL_SECS};
use jafari_team_proto::{OsUser, Policy, Role, ServerGroup};

/// What a certificate for this member may carry right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    /// Sorted, without duplicates, never empty.
    pub principals: Vec<String>,
    pub ttl_secs: u64,
    pub permit_port_forwarding: bool,
    pub permit_agent_forwarding: bool,
    /// Normalised CIDRs; empty = anywhere.
    pub source_addresses: Vec<String>,
    /// Names of the policies that matched, for the audit record.
    pub policies: Vec<String>,
    /// End of the earliest time-limited grant that contributed a principal:
    /// a certificate must not be valid after it.
    pub deadline: Option<i64>,
    /// Ids of the approved access requests that contributed.
    pub access_requests: Vec<String>,
}

/// An approved, still running access request (just-in-time access).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveGrant {
    pub request_id: String,
    pub policy_id: String,
    pub principal: String,
    pub expires_at: i64,
}

/// The principals a policy can give: its environments and its server groups.
pub fn policy_principals(p: &Policy, groups: &[ServerGroup]) -> Vec<String> {
    p.environments
        .iter()
        .map(|e| e.principal().to_owned())
        .chain(
            p.group_ids
                .iter()
                .filter_map(|id| groups.iter().find(|g| &g.id == id))
                .map(|g| g.principal.clone()),
        )
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Denied {
    /// No enabled policy gives this member any principal.
    NoPolicy,
    /// Matching policies restrict the source address to disjoint networks.
    SourceConflict,
}

pub fn subject_matches(p: &Policy, member_id: &str, role: Role, idp_groups: &[String]) -> bool {
    p.subjects.member_ids.iter().any(|m| m == member_id)
        || p.subjects.roles.contains(&role)
        || p.subjects.idp_groups.iter().any(|g| idp_groups.contains(g))
}

pub fn evaluate(
    member_id: &str,
    role: Role,
    idp_groups: &[String],
    policies: &[Policy],
    groups: &[ServerGroup],
) -> Result<Grant, Denied> {
    evaluate_with_grants(member_id, role, idp_groups, policies, groups, &[])
}

/// [`evaluate`], plus what approved access requests add through just-in-time
/// policies.
pub fn evaluate_with_grants(
    member_id: &str,
    role: Role,
    idp_groups: &[String],
    policies: &[Policy],
    groups: &[ServerGroup],
    grants: &[ActiveGrant],
) -> Result<Grant, Denied> {
    let mut principals = BTreeSet::new();
    let mut ttl = u64::MAX;
    let mut port = true;
    let mut agent = true;
    let mut sources: Option<Vec<Cidr>> = None;
    let mut names = Vec::new();
    let mut deadline: Option<i64> = None;
    let mut requests = Vec::new();

    for p in policies
        .iter()
        .filter(|p| p.enabled && subject_matches(p, member_id, role, idp_groups))
    {
        let mut granted = policy_principals(p, groups);
        if p.requires_approval {
            // A just-in-time policy gives only what an approved request asked
            // for, and only while the policy itself still offers it.
            let mine: Vec<&ActiveGrant> = grants
                .iter()
                .filter(|g| g.policy_id == p.id && granted.contains(&g.principal))
                .collect();
            granted = mine.iter().map(|g| g.principal.clone()).collect();
            for g in mine {
                deadline = Some(deadline.map_or(g.expires_at, |d| d.min(g.expires_at)));
                requests.push(g.request_id.clone());
            }
        }
        // A policy that grants nothing (no environment, only deleted groups)
        // must not tighten what the others grant either.
        if granted.is_empty() {
            continue;
        }
        principals.extend(granted);
        names.push(p.name.clone());
        ttl = ttl.min(u64::from(p.ttl_secs));
        port &= p.permit_port_forwarding;
        agent &= p.permit_agent_forwarding;
        if !p.source_addresses.is_empty() {
            let nets: Vec<Cidr> = p
                .source_addresses
                .iter()
                .filter_map(|s| Cidr::parse(s))
                .collect();
            sources = Some(match sources {
                None => minimise(nets),
                Some(current) => intersect(&current, &nets),
            });
        }
    }

    if principals.is_empty() {
        return Err(Denied::NoPolicy);
    }
    if sources.as_ref().is_some_and(Vec::is_empty) {
        return Err(Denied::SourceConflict);
    }
    Ok(Grant {
        principals: principals.into_iter().collect(),
        ttl_secs: ttl.clamp(MIN_TTL_SECS, MAX_TTL_SECS),
        permit_port_forwarding: port,
        permit_agent_forwarding: agent,
        source_addresses: sources
            .unwrap_or_default()
            .iter()
            .map(Cidr::to_string)
            .collect(),
        policies: names,
        deadline,
        access_requests: requests,
    })
}

/// OS users of a server that a certificate with `principals` can log in as:
/// what sshd's `AuthorizedPrincipalsFile` check will accept.
pub fn reachable_os_users(os_users: &[OsUser], principals: &[String]) -> Vec<String> {
    os_users
        .iter()
        .filter(|u| u.principals.iter().any(|p| principals.contains(p)))
        .map(|u| u.user.clone())
        .collect()
}

/// An IPv4 or IPv6 network. Addresses are kept as integers with the host
/// bits cleared, so equality and containment are plain arithmetic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cidr {
    v6: bool,
    addr: u128,
    len: u8,
}

impl Cidr {
    /// `10.0.0.0/8`, `2001:db8::/32`, or a bare address (a /32 or /128).
    pub fn parse(s: &str) -> Option<Self> {
        let (ip, len) = match s.trim().split_once('/') {
            Some((ip, len)) => (ip, Some(len.parse::<u8>().ok()?)),
            None => (s.trim(), None),
        };
        let (v6, addr, bits) = match ip.parse::<IpAddr>().ok()? {
            IpAddr::V4(a) => (false, u128::from(u32::from(a)), 32u8),
            IpAddr::V6(a) => (true, u128::from(a), 128u8),
        };
        let len = len.unwrap_or(bits);
        if len > bits {
            return None;
        }
        Some(Self {
            v6,
            addr: addr & Self::mask(bits, len),
            len,
        })
    }

    fn bits(&self) -> u8 {
        if self.v6 { 128 } else { 32 }
    }

    fn mask(bits: u8, len: u8) -> u128 {
        if len == 0 {
            0
        } else {
            let all = if bits == 128 {
                u128::MAX
            } else {
                (1u128 << bits) - 1
            };
            all & !((1u128 << (bits - len)) - 1)
        }
    }

    pub fn contains(&self, other: &Self) -> bool {
        self.v6 == other.v6
            && self.len <= other.len
            && other.addr & Self::mask(self.bits(), self.len) == self.addr
    }
}

impl fmt::Display for Cidr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.v6 {
            write!(f, "{}/{}", std::net::Ipv6Addr::from(self.addr), self.len)
        } else {
            write!(
                f,
                "{}/{}",
                std::net::Ipv4Addr::from(self.addr as u32),
                self.len
            )
        }
    }
}

/// Drops networks contained in another one of the list.
fn minimise(mut nets: Vec<Cidr>) -> Vec<Cidr> {
    nets.sort();
    nets.dedup();
    let all = nets.clone();
    nets.retain(|n| !all.iter().any(|o| o != n && o.contains(n)));
    nets
}

/// Two CIDR blocks either nest or are disjoint, so the intersection of two
/// unions is the set of the narrower block of every nesting pair.
fn intersect(a: &[Cidr], b: &[Cidr]) -> Vec<Cidr> {
    let mut out = Vec::new();
    for x in a {
        for y in b {
            if x.contains(y) {
                out.push(*y);
            } else if y.contains(x) {
                out.push(*x);
            }
        }
    }
    minimise(out)
}

/// A label that is safe as a certificate principal, key id part, OS user or
/// host name: what `jafari-team-ca` accepts, minus the separators of key ids.
pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && s.chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Lower-case slug for logins, device names and group principals.
pub fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_end_matches('-').chars().take(32).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use jafari_team_proto::{Environment, PolicySubjects};

    fn policy(name: &str, subjects: PolicySubjects, envs: &[Environment]) -> Policy {
        Policy {
            id: name.into(),
            name: name.into(),
            subjects,
            environments: envs.to_vec(),
            group_ids: vec![],
            ttl_secs: 8 * 3600,
            permit_port_forwarding: true,
            permit_agent_forwarding: true,
            source_addresses: vec![],
            enabled: true,
            requires_approval: false,
            approver_member_ids: vec![],
            max_request_secs: 0,
        }
    }

    fn roles(r: &[Role]) -> PolicySubjects {
        PolicySubjects {
            roles: r.to_vec(),
            ..Default::default()
        }
    }

    fn groups() -> Vec<ServerGroup> {
        vec![ServerGroup {
            id: "g1".into(),
            name: "Billing".into(),
            principal: "grp-billing".into(),
        }]
    }

    #[test]
    fn a_just_in_time_policy_grants_only_what_was_approved() {
        let mut jit = policy(
            "prod-jit",
            roles(&[Role::Member]),
            &[Environment::Production, Environment::Staging],
        );
        jit.requires_approval = true;
        jit.ttl_secs = 3600;
        let dev = policy("dev", roles(&[Role::Member]), &[Environment::Development]);
        let ps = [dev, jit];
        // Without an approved request the policy is as good as absent: it
        // does not even shorten the lifetime of what the others grant.
        let g = evaluate("m", Role::Member, &[], &ps, &[]).unwrap();
        assert_eq!(g.principals, vec!["env-dev"]);
        assert_eq!((g.ttl_secs, g.deadline), (8 * 3600, None));
        let grant = |policy: &str, principal: &str| ActiveGrant {
            request_id: "r1".into(),
            policy_id: policy.into(),
            principal: principal.into(),
            expires_at: 5000,
        };
        let g = evaluate_with_grants(
            "m",
            Role::Member,
            &[],
            &ps,
            &[],
            &[grant("prod-jit", "env-prod")],
        )
        .unwrap();
        assert_eq!(g.principals, vec!["env-dev", "env-prod"]);
        assert_eq!((g.ttl_secs, g.deadline), (3600, Some(5000)));
        assert_eq!(g.access_requests, vec!["r1"]);
        // A grant for something the policy does not offer, for another
        // policy, or for a member the policy no longer matches gives nothing.
        for (who, role, g) in [
            ("m", Role::Member, grant("prod-jit", "env-test")),
            ("m", Role::Member, grant("dev", "env-prod")),
            ("m", Role::Auditor, grant("prod-jit", "env-prod")),
        ] {
            let out = evaluate_with_grants(who, role, &[], &ps, &[], &[g]);
            assert!(out.is_err() || !out.unwrap().principals.contains(&"env-prod".into()));
        }
    }

    #[test]
    fn subjects_match_by_id_role_or_idp_group() {
        let by_id = policy(
            "a",
            PolicySubjects {
                member_ids: vec!["m1".into()],
                ..Default::default()
            },
            &[Environment::Development],
        );
        let by_group = policy(
            "b",
            PolicySubjects {
                idp_groups: vec!["sre".into()],
                ..Default::default()
            },
            &[Environment::Production],
        );
        let ps = [
            by_id,
            by_group,
            policy("c", roles(&[Role::Admin]), &[Environment::Staging]),
        ];
        let g = evaluate("m1", Role::Member, &[], &ps, &[]).unwrap();
        assert_eq!(g.principals, ["env-dev"]);
        let g = evaluate("m2", Role::Member, &["sre".into()], &ps, &[]).unwrap();
        assert_eq!(g.principals, ["env-prod"]);
        let g = evaluate("m1", Role::Admin, &["sre".into()], &ps, &[]).unwrap();
        assert_eq!(g.principals, ["env-dev", "env-prod", "env-staging"]);
        assert_eq!(g.policies, ["a", "b", "c"]);
        assert_eq!(
            evaluate("m3", Role::Auditor, &[], &ps, &[]),
            Err(Denied::NoPolicy)
        );
    }

    #[test]
    fn disabled_policies_and_unknown_groups_grant_nothing() {
        let mut off = policy("off", roles(&[Role::Member]), &[Environment::Production]);
        off.enabled = false;
        let mut ghost = policy("ghost", roles(&[Role::Member]), &[]);
        ghost.group_ids = vec!["deleted".into()];
        ghost.ttl_secs = 900;
        assert_eq!(
            evaluate(
                "m",
                Role::Member,
                &[],
                &[off.clone(), ghost.clone()],
                &groups()
            ),
            Err(Denied::NoPolicy)
        );
        // …and an empty policy does not shorten what a real one grants.
        let real = policy("real", roles(&[Role::Member]), &[Environment::Testing]);
        let g = evaluate("m", Role::Member, &[], &[off, ghost, real], &groups()).unwrap();
        assert_eq!(g.principals, ["env-test"]);
        assert_eq!(g.ttl_secs, 8 * 3600);
    }

    #[test]
    fn most_restrictive_ttl_and_forwarding() {
        let mut dev = policy("dev", roles(&[Role::Member]), &[Environment::Development]);
        dev.group_ids = vec!["g1".into()];
        let mut prod = policy("prod", roles(&[Role::Member]), &[Environment::Production]);
        prod.ttl_secs = 3600;
        prod.permit_port_forwarding = false;
        let g = evaluate("m", Role::Member, &[], &[dev.clone(), prod], &groups()).unwrap();
        assert_eq!(g.principals, ["env-dev", "env-prod", "grp-billing"]);
        assert_eq!(g.ttl_secs, 3600);
        assert!(!g.permit_port_forwarding && g.permit_agent_forwarding);

        // Clamped to what the CA signs.
        dev.ttl_secs = 60;
        assert_eq!(
            evaluate("m", Role::Member, &[], &[dev.clone()], &groups())
                .unwrap()
                .ttl_secs,
            MIN_TTL_SECS
        );
        dev.ttl_secs = 7 * 86_400;
        assert_eq!(
            evaluate("m", Role::Member, &[], &[dev], &groups())
                .unwrap()
                .ttl_secs,
            MAX_TTL_SECS
        );
    }

    #[test]
    fn source_addresses_intersect() {
        let mut open = policy("open", roles(&[Role::Member]), &[Environment::Development]);
        let mut vpn = policy("vpn", roles(&[Role::Member]), &[Environment::Production]);
        vpn.source_addresses = vec!["10.0.0.0/8".into(), "192.168.7.9".into()];
        let mut office = policy("office", roles(&[Role::Member]), &[Environment::Staging]);
        office.source_addresses = vec!["10.20.0.5/16".into(), "2001:db8::/32".into()];

        let g = evaluate("m", Role::Member, &[], &[open.clone(), vpn.clone()], &[]).unwrap();
        assert_eq!(g.source_addresses, ["10.0.0.0/8", "192.168.7.9/32"]);

        let g = evaluate(
            "m",
            Role::Member,
            &[],
            &[open.clone(), vpn.clone(), office.clone()],
            &[],
        )
        .unwrap();
        assert_eq!(g.source_addresses, ["10.20.0.0/16"]);

        let mut elsewhere = policy("else", roles(&[Role::Member]), &[Environment::Testing]);
        elsewhere.source_addresses = vec!["172.16.0.0/12".into()];
        assert_eq!(
            evaluate("m", Role::Member, &[], &[vpn, elsewhere], &[]),
            Err(Denied::SourceConflict)
        );
        open.source_addresses = vec![];
        assert!(
            evaluate("m", Role::Member, &[], &[open], &[])
                .unwrap()
                .source_addresses
                .is_empty()
        );
    }

    #[test]
    fn cidr_parsing_and_containment() {
        let a = Cidr::parse("10.0.0.0/8").unwrap();
        let b = Cidr::parse("10.1.2.3/24").unwrap();
        assert_eq!(b.to_string(), "10.1.2.0/24");
        assert!(a.contains(&b) && !b.contains(&a));
        assert!(Cidr::parse("0.0.0.0/0").unwrap().contains(&a));
        assert!(
            !Cidr::parse("::/0").unwrap().contains(&a),
            "families differ"
        );
        assert_eq!(
            Cidr::parse("2001:DB8::1/64").unwrap().to_string(),
            "2001:db8::/64"
        );
        assert_eq!(Cidr::parse("::1").unwrap().to_string(), "::1/128");
        for bad in [
            "",
            "10.0.0.0/33",
            "10.0.0/8",
            "::/129",
            "host/8",
            "10.0.0.0/x",
        ] {
            assert!(Cidr::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn os_users_by_principal() {
        let users = vec![
            OsUser {
                user: "deploy".into(),
                principals: vec!["env-prod".into()],
            },
            OsUser {
                user: "dev".into(),
                principals: vec!["env-dev".into(), "grp-billing".into()],
            },
            OsUser {
                user: "root".into(),
                principals: vec![],
            },
        ];
        assert_eq!(reachable_os_users(&users, &["grp-billing".into()]), ["dev"]);
        assert!(reachable_os_users(&users, &["env-test".into()]).is_empty());
    }

    #[test]
    fn names_and_slugs() {
        assert!(valid_name("laptop-1") && valid_name("alice.b") && valid_name("_svc"));
        for bad in ["", "a/b", "a@b", "a b", "-x", ".x", "a,b", &"x".repeat(65)] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert_eq!(slug("  Billing & Payments! "), "billing-payments");
        assert_eq!(slug("Alice.Smith@acme.test"), "alice-smith-acme-test");
    }
}
