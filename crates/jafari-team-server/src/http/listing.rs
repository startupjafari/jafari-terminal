//! Server-side paging of the admin lists (`jafari_team_proto::listing`).
//!
//! A list handler loads its rows as before and hands them to a [`Lister`]:
//! the list's own filters, the free-text search, the sort and the page cut
//! all happen here, in one place, with the same rules for every list. The
//! KPI counts are taken over the rows before search and filters.
//!
//! Without `?page=` a handler keeps answering with the whole list
//! ([`Listed::All`]): the Terminal client, the CLI and the admin's pickers
//! read these routes too.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use axum::Json;
use axum::response::{IntoResponse, Response};
use jafari_team_proto::listing::{ListParams, PAGE_DEFAULT, PAGE_MAX, Paged, SortDir};
use serde::Serialize;

use crate::error::{ApiErr, ApiResult};

/// A sort value. Within one column every row gives the same variant; `Null`
/// (no value: never seen, no expiry) sorts after the values in both directions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
    Null,
    Num(i64),
    Text(String),
}

impl Key {
    /// Case-insensitive text.
    pub fn text(s: &str) -> Self {
        Self::Text(s.to_lowercase())
    }
    pub fn num(n: impl Into<i64>) -> Self {
        Self::Num(n.into())
    }
    pub fn opt_num(n: Option<i64>) -> Self {
        n.map_or(Self::Null, Self::Num)
    }
    pub fn flag(b: bool) -> Self {
        Self::Num(i64::from(b))
    }

    fn cmp_dir(&self, other: &Self, dir: SortDir) -> Ordering {
        let ordered = match (self, other) {
            (Self::Null, Self::Null) => return Ordering::Equal,
            (Self::Null, _) => return Ordering::Greater,
            (_, Self::Null) => return Ordering::Less,
            (Self::Num(a), Self::Num(b)) => a.cmp(b),
            (Self::Text(a), Self::Text(b)) => a.cmp(b),
            (Self::Num(_), Self::Text(_)) => Ordering::Less,
            (Self::Text(_), Self::Num(_)) => Ordering::Greater,
        };
        match dir {
            SortDir::Asc => ordered,
            SortDir::Desc => ordered.reverse(),
        }
    }
}

/// Counts of tags over a list, for [`Paged::counts`].
#[derive(Debug, Default)]
pub struct Tags(BTreeMap<String, u64>);

impl Tags {
    pub fn add(&mut self, tag: &str) {
        *self.0.entry(tag.to_owned()).or_default() += 1;
    }
    /// Adds `tag` when `cond` holds.
    pub fn add_if(&mut self, cond: bool, tag: &str) {
        if cond {
            self.add(tag);
        }
    }
    /// A count computed elsewhere (rows of another list, a total).
    pub fn set(&mut self, tag: &str, n: u64) {
        self.0.insert(tag.to_owned(), n);
    }
}

type Pred<'a, T> = Box<dyn Fn(&T) -> bool + Send + 'a>;
type Texts<'a, T> = Box<dyn Fn(&T) -> Vec<String> + Send + 'a>;
type SortFn<'a, T> = Box<dyn Fn(&T) -> Key + Send + 'a>;
type TagFn<'a, T> = Box<dyn Fn(&T, &mut Tags) + Send + 'a>;

/// How one list is filtered, searched, sorted and counted.
pub struct Lister<'a, T> {
    filters: Vec<Pred<'a, T>>,
    search: Option<Texts<'a, T>>,
    sorts: Vec<(&'static str, SortFn<'a, T>)>,
    tags: Option<TagFn<'a, T>>,
    extra: Tags,
}

impl<T> std::fmt::Debug for Lister<'_, T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lister")
            .field("filters", &self.filters.len())
            .field(
                "sorts",
                &self.sorts.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
            )
            .finish_non_exhaustive()
    }
}

impl<'a, T> Default for Lister<'a, T> {
    fn default() -> Self {
        Self {
            filters: Vec::new(),
            search: None,
            sorts: Vec::new(),
            tags: None,
            extra: Tags::default(),
        }
    }
}

impl<'a, T> Lister<'a, T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// One of the list's own filters (applied with the search, before paging).
    pub fn filter(mut self, keep: impl Fn(&T) -> bool + Send + 'a) -> Self {
        self.filters.push(Box::new(keep));
        self
    }

    /// The values the free-text search looks in.
    pub fn search(mut self, texts: impl Fn(&T) -> Vec<String> + Send + 'a) -> Self {
        self.search = Some(Box::new(texts));
        self
    }

    /// A sortable column.
    pub fn sort(mut self, column: &'static str, key: impl Fn(&T) -> Key + Send + 'a) -> Self {
        self.sorts.push((column, Box::new(key)));
        self
    }

    /// Tags of one row, counted over the whole list.
    pub fn tags(mut self, tag: impl Fn(&T, &mut Tags) + Send + 'a) -> Self {
        self.tags = Some(Box::new(tag));
        self
    }

    /// A count that does not come from this list's rows.
    pub fn count(mut self, tag: &str, n: u64) -> Self {
        self.extra.set(tag, n);
        self
    }

    /// Filters, searches, sorts and cuts the page `params` asks for.
    pub fn page(self, rows: Vec<T>, params: &ListParams) -> ApiResult<Paged<T>> {
        let Self {
            filters,
            search,
            sorts,
            tags,
            extra,
        } = self;

        let unfiltered = rows.len() as u64;
        let mut counts = Tags::default();
        if let Some(tag) = &tags {
            for row in &rows {
                tag(row, &mut counts);
            }
        }
        counts.0.extend(extra.0);

        let words: Vec<String> = params
            .q
            .as_deref()
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_lowercase)
            .collect();
        let mut kept: Vec<T> = rows
            .into_iter()
            .filter(|row| filters.iter().all(|keep| keep(row)))
            .filter(|row| {
                if words.is_empty() {
                    return true;
                }
                let Some(texts) = &search else { return true };
                let hay: Vec<String> = texts(row).iter().map(|s| s.to_lowercase()).collect();
                words
                    .iter()
                    .all(|w| hay.iter().any(|h| h.contains(w.as_str())))
            })
            .collect();

        if let Some(column) = params.sort.as_deref().filter(|s| !s.is_empty()) {
            let key = sorts
                .iter()
                .find(|(name, _)| *name == column)
                .map(|(_, key)| key)
                .ok_or_else(|| {
                    ApiErr::invalid(format!("this list cannot be sorted by {column}"))
                })?;
            let dir = params.dir.unwrap_or_default();
            // Stable: rows with equal values keep the list's own order.
            let mut keyed: Vec<(Key, T)> = kept.into_iter().map(|r| (key(&r), r)).collect();
            keyed.sort_by(|a, b| a.0.cmp_dir(&b.0, dir));
            kept = keyed.into_iter().map(|(_, r)| r).collect();
        }

        let limit = params.limit.unwrap_or(PAGE_DEFAULT).clamp(1, PAGE_MAX);
        let total = kept.len() as u64;
        let pages = total.div_ceil(u64::from(limit)).max(1);
        let page = u64::from(params.page.unwrap_or(1).max(1)).min(pages);
        let skip = usize::try_from((page - 1) * u64::from(limit)).unwrap_or(usize::MAX);
        let items: Vec<T> = kept.into_iter().skip(skip).take(limit as usize).collect();

        Ok(Paged {
            items,
            total,
            page: u32::try_from(page).unwrap_or(u32::MAX),
            limit,
            unfiltered,
            counts: counts.0,
        })
    }
}

/// The answer of a list route: the whole list, or one page of it.
#[derive(Debug)]
pub enum Listed<T> {
    All(Vec<T>),
    Page(Paged<T>),
}

impl<T: Serialize> IntoResponse for Listed<T> {
    fn into_response(self) -> Response {
        match self {
            Self::All(rows) => Json(rows).into_response(),
            Self::Page(page) => Json(page).into_response(),
        }
    }
}

/// Whole list without `?page=`, else the page `lister` cuts.
pub fn listed<T>(rows: Vec<T>, params: &ListParams, lister: Lister<'_, T>) -> ApiResult<Listed<T>> {
    if params.page.is_none() {
        return Ok(Listed::All(rows));
    }
    Ok(Listed::Page(lister.page(rows, params)?))
}

/// Search values of an optional string.
pub fn opt(s: Option<&str>) -> String {
    s.unwrap_or_default().to_owned()
}

/// The page of a list that grows without bound (the audit log, gateway
/// sessions), cut by the store (`LIMIT`/`OFFSET`) instead of in memory: the
/// same clamping as [`Lister::page`], from the count of matching rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub page: u32,
    pub limit: u32,
    /// Rows to skip in the store.
    pub offset: u64,
}

impl Window {
    /// The page `params` asks for, moved to the last one past the end.
    pub fn new(params: &ListParams, total: u64) -> Self {
        let limit = params.limit.unwrap_or(PAGE_DEFAULT).clamp(1, PAGE_MAX);
        let pages = total.div_ceil(u64::from(limit)).max(1);
        let page = u64::from(params.page.unwrap_or(1).max(1)).min(pages);
        Self {
            page: u32::try_from(page).unwrap_or(u32::MAX),
            limit,
            offset: (page - 1) * u64::from(limit),
        }
    }

    /// `limit` and `offset` as the store's filters take them.
    pub fn sql(self) -> (i64, i64) {
        (
            i64::from(self.limit),
            i64::try_from(self.offset).unwrap_or(i64::MAX),
        )
    }

    pub fn paged<T>(
        self,
        items: Vec<T>,
        total: u64,
        unfiltered: u64,
        counts: BTreeMap<String, u64>,
    ) -> Paged<T> {
        Paged {
            items,
            total,
            page: self.page,
            limit: self.limit,
            unfiltered,
            counts,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(page: u32, limit: u32) -> ListParams {
        ListParams {
            page: Some(page),
            limit: Some(limit),
            ..ListParams::default()
        }
    }

    fn lister<'a>() -> Lister<'a, (&'static str, Option<i64>)> {
        Lister::new()
            .search(|r: &(&str, Option<i64>)| vec![r.0.to_owned()])
            .sort("name", |r| Key::text(r.0))
            .sort("seen", |r| Key::opt_num(r.1))
            .tags(|r, t| t.add_if(r.1.is_none(), "never"))
    }

    const ROWS: [(&str, Option<i64>); 5] = [
        ("Erlan", Some(5)),
        ("alice", None),
        ("Timur", Some(9)),
        ("Bob", Some(1)),
        ("olga", None),
    ];

    #[test]
    fn cuts_pages_and_moves_past_the_end_to_the_last_page() {
        let p = lister().page(ROWS.to_vec(), &params(2, 2)).unwrap();
        assert_eq!((p.total, p.page, p.items.len()), (5, 2, 2));
        assert_eq!(p.items[0].0, "Timur");
        let last = lister().page(ROWS.to_vec(), &params(9, 2)).unwrap();
        assert_eq!((last.page, last.items.len()), (3, 1));
    }

    #[test]
    fn searches_every_word_case_insensitively_and_counts_before_it() {
        let q = ListParams {
            q: Some("  TI  mu ".into()),
            ..params(1, 25)
        };
        let p = lister().page(ROWS.to_vec(), &q).unwrap();
        assert_eq!(p.items, vec![("Timur", Some(9))]);
        assert_eq!((p.total, p.unfiltered), (1, 5));
        assert_eq!(p.counts.get("never"), Some(&2));
    }

    #[test]
    fn sorts_text_without_case_and_empty_values_last_both_ways() {
        let by = |sort: &str, dir| {
            let q = ListParams {
                sort: Some(sort.into()),
                dir: Some(dir),
                ..params(1, 25)
            };
            let p = lister().page(ROWS.to_vec(), &q).unwrap();
            p.items.iter().map(|r| r.0).collect::<Vec<_>>()
        };
        assert_eq!(
            by("name", SortDir::Asc),
            ["alice", "Bob", "Erlan", "olga", "Timur"]
        );
        assert_eq!(
            by("seen", SortDir::Asc),
            ["Bob", "Erlan", "Timur", "alice", "olga"]
        );
        assert_eq!(
            by("seen", SortDir::Desc),
            ["Timur", "Erlan", "Bob", "alice", "olga"]
        );
    }

    #[test]
    fn rejects_a_column_the_list_does_not_sort_by() {
        let q = ListParams {
            sort: Some("password".into()),
            ..params(1, 25)
        };
        assert!(lister().page(ROWS.to_vec(), &q).is_err());
    }

    #[test]
    fn clamps_the_page_size() {
        let p = lister().page(ROWS.to_vec(), &params(1, 0)).unwrap();
        assert_eq!(p.limit, 1);
        let p = lister().page(ROWS.to_vec(), &params(1, 10_000)).unwrap();
        assert_eq!(p.limit, PAGE_MAX);
    }
}
