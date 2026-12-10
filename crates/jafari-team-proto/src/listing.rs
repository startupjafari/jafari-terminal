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
