//! Team servers behind the SSH gateway (phase 3, docs/teams/API.md §7).
//!
//! The catalog says how a server is reached (`direct`, `gateway`, `both`)
//! and the member's routes say through which gateway and under which SSH
//! username (`<os user>%<server>`). Both are cached with the catalog, so the
//! decision is made offline too, and it is made here only:
//!
//! * `gateway` — **never** a direct connection, whatever the caller asks;
//!   without a usable route the connect fails before any network traffic;
//! * `both` — direct unless the member picks the gateway;
//! * `direct` — direct; asking for the gateway is an error.
//!
//! The gateway is verified like any team host: its host certificate must be
//! signed by the space's host CA for the gateway's own address (no trust on
//! first use). Whether the session is recorded comes from the route.
//!
//! Every connection through a gateway takes a one-time connection ticket
//! from the Team Server first (TD-042, ADR-0042), for exactly the server,
//! OS user and gateway decided here; the SSH engine answers the gateway's
//! ticket prompt with it. So the decision needs the Team Server online,
//! which the gateway needs anyway.

use jafari_storage::TeamServerRecord;
use jafari_team_proto::gateway::{GatewayRoute, ServerAccess};
use serde::{Deserialize, Serialize};

use super::types::TeamVia;
use super::{err, proto};
use crate::CoreResult;

/// What `team_servers.gateway` holds (JSON; empty = direct only).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CachedGateway {
    pub access: ServerAccess,
    pub recorded: bool,
    pub route: Option<GatewayRoute>,
}

impl CachedGateway {
    /// From the catalog entry and the member's route to it. The stricter of
    /// the two wins: a route saying `gateway` makes the server gateway-only
    /// even if the catalog entry (an older cache, a race) says otherwise.
    pub fn of(server: &proto::AccessibleServer, route: Option<&GatewayRoute>) -> Self {
        let access = match (server.access, route.map(|r| r.access)) {
            (ServerAccess::Gateway, _) | (_, Some(ServerAccess::Gateway)) => ServerAccess::Gateway,
            (ServerAccess::Both, _) | (_, Some(ServerAccess::Both)) => ServerAccess::Both,
            _ => ServerAccess::Direct,
        };
        Self {
            access,
            recorded: server.recorded || route.is_some_and(|r| r.recorded),
            route: route.cloned(),
        }
    }

    pub fn encode(&self) -> String {
        if *self == Self::default() {
            return String::new();
        }
        serde_json::to_string(self).unwrap_or_default()
    }

    /// A cache this build cannot read is treated as gateway-only without a
    /// route: refused rather than dialled directly.
    pub fn decode(raw: &str) -> Self {
        if raw.is_empty() {
            return Self::default();
        }
        serde_json::from_str(raw).unwrap_or(Self {
            access: ServerAccess::Gateway,
            recorded: true,
            route: None,
        })
    }
}

/// How one session reaches its server through a gateway.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GatewayDial {
    /// The gateway's name (shown in the UI).
    pub gateway: String,
    /// Its id, for the connection ticket (empty from an older Team Server).
    pub gateway_id: String,
    pub host: String,
    pub port: u16,
    /// `<os user>%<server>` as the route gives it.
    pub username: String,
    pub recorded: bool,
    pub allow_sftp: bool,
}

/// `host[:port]`, `[v6]:port` or a bare v6 address; port 22 by default.
pub(crate) fn split_address(address: &str) -> Option<(String, u16)> {
    let address = address.trim();
    if let Some(rest) = address.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        let port = match tail.strip_prefix(':') {
            Some(p) => p.parse().ok()?,
            None if tail.is_empty() => 22,
            None => return None,
        };
        return (!host.is_empty() && port != 0).then(|| (host.to_owned(), port));
    }
    let (host, port) = match address.rsplit_once(':') {
        // More than one colon and no brackets: a bare IPv6 address.
        Some((h, _)) if h.contains(':') => (address, 22),
        Some((h, p)) => (h, p.parse().ok()?),
        None => (address, 22),
    };
    (!host.is_empty() && port != 0).then(|| (host.to_owned(), port))
}

fn gateway_unavailable(name: &str, why: &str) -> crate::CoreError {
    err(
        "team.gateway_unavailable",
        format!("{name} can only be reached through the team's gateway, and {why}"),
    )
}

/// Decides how to reach `record` as `os_user`: `None` = directly. Pure: the
/// whole rule lives here (module docs).
pub(crate) fn resolve(
    record: &TeamServerRecord,
    os_user: &str,
    via: TeamVia,
) -> CoreResult<Option<GatewayDial>> {
    let cached = CachedGateway::decode(&record.gateway);
    let gateway_only = cached.access == ServerAccess::Gateway;
    let want_gateway = match via {
        TeamVia::Direct if gateway_only => {
            return Err(err(
                "team.gateway_only",
                format!("{} is reached only through the team's gateway", record.name),
            ));
        }
        TeamVia::Direct => false,
        TeamVia::Gateway if cached.access == ServerAccess::Direct => {
            return Err(err(
                "team.gateway_unavailable",
                format!("{} is not reachable through a gateway", record.name),
            ));
        }
        TeamVia::Gateway => true,
        TeamVia::Auto => gateway_only,
    };
    if !want_gateway {
        return Ok(None);
    }
    let Some(route) = cached.route.as_ref() else {
        return Err(gateway_unavailable(
            &record.name,
            "this device has no route to it (refresh the catalog)",
        ));
    };
    let Some(index) = route.os_users.iter().position(|u| u == os_user) else {
        return Err(err(
            "team.os_user_not_allowed",
            format!(
                "your access to {} through the gateway does not include the OS user {os_user}",
                record.name
            ),
        ));
    };
    let Some(username) = route.usernames.get(index).filter(|u| {
        jafari_team_proto::gateway::split_target(u).is_some_and(|(user, _)| user == os_user)
    }) else {
        return Err(gateway_unavailable(
            &record.name,
            "the route has no username for this OS user",
        ));
    };
    let Some((endpoint, (host, port))) = route
        .gateways
        .iter()
        .find_map(|g| split_address(&g.address).map(|a| (g, a)))
    else {
        return Err(gateway_unavailable(&record.name, "no gateway is connected"));
    };
    Ok(Some(GatewayDial {
        gateway: endpoint.name.clone(),
        gateway_id: endpoint.id.clone(),
        host,
        port,
        username: username.clone(),
        recorded: route.recorded || cached.recorded,
        allow_sftp: route.allow_sftp,
    }))
}

#[cfg(test)]
mod tests {
    use jafari_team_proto::gateway::GatewayEndpoint;

    use super::*;

    fn route(access: ServerAccess) -> GatewayRoute {
        GatewayRoute {
            server_id: "srv".into(),
            server_name: "web".into(),
            environment: proto::Environment::Testing,
            access,
            recorded: true,
            os_users: vec!["deploy".into(), "app".into()],
            usernames: vec!["deploy%web".into(), "app%web".into()],
            gateways: vec![GatewayEndpoint {
                id: "gw-id-1".into(),
                name: "gw-1".into(),
                address: "gw.acme.test:2222".into(),
            }],
            allow_sftp: false,
        }
    }

    fn record(access: ServerAccess, route: Option<GatewayRoute>) -> TeamServerRecord {
        TeamServerRecord {
            id: "srv".into(),
            name: "web".into(),
            host: "web.acme.internal".into(),
            port: 22,
            environment: "testing".into(),
            group: None,
            os_users: vec!["deploy".into(), "app".into()],
            notes: String::new(),
            gateway: CachedGateway {
                access,
                recorded: route.as_ref().is_some_and(|r| r.recorded),
                route,
            }
            .encode(),
        }
    }

    #[test]
    fn a_gateway_only_server_is_never_dialled_directly() {
        let r = record(ServerAccess::Gateway, Some(route(ServerAccess::Gateway)));
        for via in [TeamVia::Auto, TeamVia::Gateway] {
            let dial = resolve(&r, "app", via).unwrap().unwrap();
            assert_eq!(
                dial,
                GatewayDial {
                    gateway: "gw-1".into(),
                    gateway_id: "gw-id-1".into(),
                    host: "gw.acme.test".into(),
                    port: 2222,
                    username: "app%web".into(),
                    recorded: true,
                    allow_sftp: false,
                }
            );
        }
        let e = resolve(&r, "app", TeamVia::Direct).unwrap_err();
        assert_eq!(e.code(), "team.gateway_only");
        // Without a route, or with no gateway connected: refused, not direct.
        let no_route = record(ServerAccess::Gateway, None);
        let e = resolve(&no_route, "app", TeamVia::Auto).unwrap_err();
        assert_eq!(e.code(), "team.gateway_unavailable");
        let mut lonely = route(ServerAccess::Gateway);
        lonely.gateways.clear();
        let e = resolve(
            &record(ServerAccess::Gateway, Some(lonely)),
            "app",
            TeamVia::Auto,
        )
        .unwrap_err();
        assert_eq!(e.code(), "team.gateway_unavailable");
        // An OS user the route does not give.
        let e = resolve(&r, "root", TeamVia::Auto).unwrap_err();
        assert_eq!(e.code(), "team.os_user_not_allowed");
        // A cache this build cannot read: gateway-only without a route.
        let mut broken = r.clone();
        broken.gateway = "{not json".into();
        let e = resolve(&broken, "app", TeamVia::Auto).unwrap_err();
        assert_eq!(e.code(), "team.gateway_unavailable");
    }

    #[test]
    fn both_prefers_direct_unless_the_gateway_is_picked() {
        let r = record(ServerAccess::Both, Some(route(ServerAccess::Both)));
        assert_eq!(resolve(&r, "deploy", TeamVia::Auto).unwrap(), None);
        assert_eq!(resolve(&r, "deploy", TeamVia::Direct).unwrap(), None);
        let dial = resolve(&r, "deploy", TeamVia::Gateway).unwrap().unwrap();
        assert_eq!(dial.username, "deploy%web");
        let direct = record(ServerAccess::Direct, None);
        assert_eq!(resolve(&direct, "deploy", TeamVia::Auto).unwrap(), None);
        let e = resolve(&direct, "deploy", TeamVia::Gateway).unwrap_err();
        assert_eq!(e.code(), "team.gateway_unavailable");
    }

    #[test]
    fn a_username_for_another_os_user_is_refused() {
        let mut bad = route(ServerAccess::Gateway);
        bad.usernames.swap(0, 1);
        let r = record(ServerAccess::Gateway, Some(bad));
        let e = resolve(&r, "deploy", TeamVia::Auto).unwrap_err();
        assert_eq!(e.code(), "team.gateway_unavailable");
    }

    #[test]
    fn the_stricter_access_wins_and_direct_caches_stay_empty() {
        let server = proto::AccessibleServer {
            id: "srv".into(),
            name: "web".into(),
            host: "h".into(),
            port: 22,
            environment: proto::Environment::Testing,
            group: None,
            os_users: vec!["deploy".into()],
            notes: String::new(),
            access: ServerAccess::Both,
            recorded: false,
        };
        let cached = CachedGateway::of(&server, Some(&route(ServerAccess::Gateway)));
        assert_eq!(cached.access, ServerAccess::Gateway);
        assert!(cached.recorded);
        let plain = proto::AccessibleServer {
            access: ServerAccess::Direct,
            ..server
        };
        assert_eq!(CachedGateway::of(&plain, None).encode(), "");
        assert_eq!(CachedGateway::decode(""), CachedGateway::default());
    }

    #[test]
    fn gateway_addresses() {
        assert_eq!(split_address("gw:2222"), Some(("gw".into(), 2222)));
        assert_eq!(split_address("gw"), Some(("gw".into(), 22)));
        assert_eq!(split_address("[::1]:2200"), Some(("::1".into(), 2200)));
        assert_eq!(split_address("[::1]"), Some(("::1".into(), 22)));
        assert_eq!(split_address("fe80::1"), Some(("fe80::1".into(), 22)));
        for bad in ["", ":22", "gw:0", "gw:x", "[::1]x", "[]:22"] {
            assert_eq!(split_address(bad), None, "{bad}");
        }
    }
}
