//! Tables the server pages (the web admin's lists).
//!
//! Every admin list route answers two ways. Without `page` it returns the
//! whole list as before (the Terminal client, the CLI and the admin's own
//! pickers rely on that). With `?page=` it returns one [`Paged`] page: the
//! server applies the free-text search (`q`), the list's own filters, the
//! sort (`sort` + `dir`) and only then cuts the page, so a filter or a sort
//! covers the whole list and not the rows the browser happens to hold.
//!
//! [`Paged::counts`] are counted over the whole list before search and
//! filters: what the KPI tiles above a table show. Each list documents its
//! tags (`active`, `role.owner`…) next to its route.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Role;

/// Rows on a page when `limit` is not given.
pub const PAGE_DEFAULT: u32 = 25;
/// The most rows one page may ask for.
pub const PAGE_MAX: u32 = 200;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum SortDir {
    #[default]
    Asc,
    Desc,
}

/// The paging part of a list's query string: `?page=2&limit=50&q=alice&sort=name&dir=desc`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ListParams {
    /// 1-based. Present = answer with a [`Paged`] page; absent = the whole list.
    pub page: Option<u32>,
    /// Rows on a page: [`PAGE_DEFAULT`] when absent, at most [`PAGE_MAX`].
    pub limit: Option<u32>,
    /// Free-text search: every word must occur (case-insensitive) in one of
    /// the row's searchable values.
    pub q: Option<String>,
    /// A sortable column of this list (named next to its route); `400` for
    /// any other. Absent: the list's own order.
    pub sort: Option<String>,
    pub dir: Option<SortDir>,
}

/// One page of a server-paged table.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Paged<T> {
    pub items: Vec<T>,
    /// Rows that match the search and the filters, on all pages.
    #[ts(type = "number")]
    pub total: u64,
    /// The page this is (moved to the last one when the asked one is past the end).
    pub page: u32,
    pub limit: u32,
    /// Rows of the list before search and filters («shown 3 of 120»).
    #[ts(type = "number")]
    pub unfiltered: u64,
    /// Counts over the whole list (before search and filters), by tag.
    #[ts(type = "Record<string, number>")]
    pub counts: BTreeMap<String, u64>,
}

// ───────────────────────── the lists' own filters ─────────────────────────

/// `GET /api/v1/admin/members` filters. Sort: `name`, `role`, `status`,
/// `seen`. Search: login, email, display name, IdP groups. Tags: `active`,
/// `inactive`, `privileged` (active owner or admin), `owner` (active),
/// `never` (active, never seen).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct MemberListQuery {
    pub role: Option<Role>,
    pub active: Option<bool>,
}

/// `GET /api/v1/admin/devices` filters. Sort: `name`, `member` (the owner's
/// display name), `status` (pending, active, disabled), `cert` (last
/// certificate; never issued last). Search: name, platform, fingerprint, the
/// owner's login and display name. Tags: `active`, `pending`, `disabled`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct DeviceListQuery {
    pub member_id: Option<String>,
    pub status: Option<crate::DeviceStatus>,
}

/// `GET /api/v1/devices` (the member's own devices) filters. Sort: `name`,
/// `status`, `cert`. Search: name, platform, fingerprint. Tags: `active`,
/// `pending`, `disabled`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct MyDeviceListQuery {
    pub status: Option<crate::DeviceStatus>,
}

// `GET /api/v1/me/webauthn` (the member's own security keys) has no
// filters of its own. Sort: `name`, `added`, `used` (never used last).
// Search: name, algorithm. Tags: `verified` (PIN or biometrics), `never`
// (never used).

/// The state filter of the policies table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub enum PolicyStateFilter {
    Enabled,
    Disabled,
    /// Just-in-time policies, switched on or off.
    OnRequest,
}

/// `GET /api/v1/admin/policies` filters. Sort: `name`, `mode` (standing,
/// on request, disabled). Search: name, the subjects (roles, member logins,
/// IdP groups), the environments and server group names. Tags: `enabled`,
/// `disabled`, `standing` (enabled, no approval), `onRequest` (enabled,
/// approval), `production` (enabled, grants the production environment).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PolicyListQuery {
    pub state: Option<PolicyStateFilter>,
}

/// `GET /api/v1/admin/revocations` filters. Sort: `target` (the target's
/// label: login, «device (owner)», `#serial`), `at`, `krl`. Search: the
/// target's label, the raw target, the reason. Tags: `certificate`,
/// `device`, `member`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct RevocationListQuery {
    pub kind: Option<crate::RevocationKind>,
}

/// Where a break-glass certificate is now, by the server's clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum BreakGlassState {
    Valid,
    Expired,
    Revoked,
}

/// `GET /api/v1/admin/break-glass` filters. Sort: `label`, `issued`,
/// `used` (never used last). Search: label, justification, the issuer's
/// login, serial, fingerprint. Tags: `valid`, `expired`, `revoked`, `used`
/// (used at least once).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct BreakGlassListQuery {
    pub state: Option<BreakGlassState>,
}

// `GET /api/v1/admin/cas` (the certificate authorities) has no filters of
// its own. A page comes in the table's order (user CAs first; signing,
// trust-only, retired; newest first) unless sorted. Sort: `kind` (user
// first), `state`, `created`. Search: kind, signer, fingerprint. Tags:
// `signing`, `trust-only`, `retired`, `trusted` (not retired), `hsm`
// (trusted and signed in a PKCS#11 token).

/// `GET /api/v1/admin/servers` filters (`id`: the one server a notification
/// links to). Sort: `name`, `access` (the group's name; no group last),
/// `agent` (the agent's health, worst first: KRL behind, silent, never
/// seen, error, healthy; no agent last). Search: name, host, notes, OS
/// users, the group's name. Tags: `production`, `enrolled`, `healthy`
/// (enrolled, the agent in touch, up to date and without errors),
/// `attention` (enrolled and not healthy), `noAgent`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerListQuery {
    pub environment: Option<crate::Environment>,
    pub id: Option<String>,
}

/// A row of the server groups page (`GET /api/v1/admin/groups?page=`): the
/// group with what refers to it. Without `page` the route still answers
/// bare [`crate::ServerGroup`]s.
///
/// The route has no filters of its own. Sort: `name`, `principal`,
/// `servers`, `policies`. Search: name, principal. Counts (not tags of the
/// groups): `servers` (all servers), `grouped` (servers in an existing
/// group), `ungrouped`, `policies` (all policies), `policiesWithGroups`
/// (policies that name a group).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerGroupRow {
    pub id: String,
    pub name: String,
    pub principal: String,
    /// Servers in the group.
    pub servers: u32,
    /// Policies that grant the group.
    pub policies: u32,
}

/// `GET /api/v1/admin/gateways` filters (`id`: the one gateway a link
/// shows). Sort: `name`, `state` (online, no host certificate, silent, not
/// enrolled), `seen` (never seen last), `live`. Search: name, address,
/// egress addresses, version. Tags: `enrolled`, `online`, `stale` (enrolled
/// and silent for two minutes), `setup` (not enrolled or without a host
/// certificate); count `live`: live sessions on all gateways.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayListQuery {
    pub id: Option<String>,
}
