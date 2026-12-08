//! Saved workspaces (spec §2 item 7): tabs, pane layout and what each pane
//! runs. Live sessions are never stored — only how to recreate them. SSH
//! panes reconnect on open only when the workspace says so (`auto_connect`),
//! otherwise they wait for the user (spec §2 item 24).

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::util::{clean_name, is_hex_color, new_id, now_ms};
use crate::{Storage, StorageError, StorageResult};

pub const LAYOUT_VERSION: u32 = 1;
const MAX_TABS: usize = 50;
const MAX_PANES: usize = 64;
const MAX_DEPTH: usize = 4;
const MAX_LAYOUT_BYTES: usize = 256 * 1024;

/// What a pane runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum PaneSpec {
    #[serde(rename_all = "camelCase")]
    Local { shell_id: Option<String> },
    #[serde(rename_all = "camelCase")]
    Ssh { profile_id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SplitDirection {
    /// Children side by side (vertical divider).
    Row,
    /// Children stacked (horizontal divider).
    Column,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum LayoutNode {
    Leaf {
        spec: PaneSpec,
    },
    Split {
        direction: SplitDirection,
        /// Fractions of the space, one per child, summing to 1.
        sizes: Vec<f64>,
        children: Vec<LayoutNode>,
    },
}

/// What a tab shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TabKind {
    /// Terminal panes in a split tree.
    #[default]
    Terminal,
    /// A file browser over SFTP. Its `root` is one SSH leaf: the profile
    /// whose connection carries the SFTP channel.
    Sftp,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TabLayout {
    /// User-given title; `None` = follow the active pane.
    pub title: Option<String>,
    /// Colour label `#rrggbb`.
    pub color: Option<String>,
    pub pinned: bool,
    /// `None` = a terminal tab: layouts saved before SFTP tabs have no
    /// `kind`, and terminal tabs are still saved without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<TabKind>,
    pub root: LayoutNode,
    /// Index of the focused pane in depth-first leaf order.
    pub active_pane: u32,
    /// The Server Workspace's state for a terminal tab on a server: the
    /// open section and the mode. Absent in layouts saved before v0.2, and
    /// ignored by builds that do not know it (no `deny_unknown_fields`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub server: Option<ServerView>,
}

/// Section and mode are open strings on purpose: a layout saved by a newer
/// build (a section this one lacks) opens on the terminal instead of
/// failing — the UI maps what it does not know to its defaults.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServerView {
    pub section: String,
    pub mode: String,
    // ── s7d: per-tab panel sizes (ТЗ §28) ──
    /// Hybrid layout: width of the module column, px (absent: the last
    /// width used anywhere).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub side_width: Option<u32>,
    /// Hybrid layout: height of the files pane under the terminal, px.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub files_height: Option<u32>,
    /// Hybrid layout: the files pane under the terminal is collapsed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub files_closed: Option<bool>,
    // ── end s7d ──
}

impl TabLayout {
    pub fn kind(&self) -> TabKind {
        self.kind.unwrap_or_default()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceLayout {
    pub version: u32,
    pub tabs: Vec<TabLayout>,
    pub active_tab: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Workspace {
    pub id: String,
    /// `named` (saved by the user) or `autosave` (the last state, restored on start).
    pub kind: String,
    pub name: String,
    pub layout: WorkspaceLayout,
    /// Open SSH panes immediately when this workspace is opened.
    pub auto_connect: bool,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
    #[ts(type = "number | null")]
    pub last_opened_at: Option<i64>,
}

fn invalid(reason: impl Into<String>) -> StorageError {
    StorageError::invalid("layout", reason)
}

fn check_node(node: &LayoutNode, depth: usize, panes: &mut usize) -> StorageResult<()> {
    if depth > MAX_DEPTH {
        return Err(invalid(format!("splits nested deeper than {MAX_DEPTH}")));
    }
    match node {
        LayoutNode::Leaf { spec } => {
            *panes += 1;
            if *panes > MAX_PANES {
                return Err(invalid(format!("more than {MAX_PANES} panes")));
            }
            match spec {
                PaneSpec::Local { shell_id: Some(id) } if id.is_empty() || id.len() > 64 => {
                    Err(invalid("bad shell id"))
                }
                PaneSpec::Ssh { profile_id } if profile_id.is_empty() || profile_id.len() > 64 => {
                    Err(invalid("bad profile id"))
                }
                _ => Ok(()),
            }
        }
        LayoutNode::Split {
            sizes, children, ..
        } => {
            if children.len() < 2 || sizes.len() != children.len() {
                return Err(invalid("a split needs ≥ 2 children and one size per child"));
            }
            if sizes.iter().any(|s| !s.is_finite() || *s <= 0.0) {
                return Err(invalid("sizes must be positive"));
            }
            let sum: f64 = sizes.iter().sum();
            if (sum - 1.0).abs() > 0.01 {
                return Err(invalid("sizes must sum to 1"));
            }
            for c in children {
                check_node(c, depth + 1, panes)?;
            }
            Ok(())
        }
    }
}

impl WorkspaceLayout {
    pub fn validate(&self) -> StorageResult<()> {
        if self.version != LAYOUT_VERSION {
            return Err(invalid(format!(
                "unsupported layout version {}",
                self.version
            )));
        }
        if self.tabs.len() > MAX_TABS {
            return Err(invalid(format!("more than {MAX_TABS} tabs")));
        }
        if !self.tabs.is_empty() && self.active_tab as usize >= self.tabs.len() {
            return Err(invalid("active tab out of range"));
        }
        let mut panes = 0;
        for tab in &self.tabs {
            if let Some(t) = &tab.title {
                clean_name("title", t, 64)?;
            }
            if let Some(c) = &tab.color
                && !is_hex_color(c)
            {
                return Err(StorageError::invalid("color", "expected #rrggbb"));
            }
            if let Some(v) = &tab.server {
                let word = |s: &str| {
                    s.len() <= 32 && s.chars().all(|c| c.is_ascii_lowercase() || c == '-')
                };
                if !word(&v.section) || !word(&v.mode) {
                    return Err(StorageError::invalid(
                        "server",
                        "unexpected section or mode",
                    ));
                }
                // ── s7d: panel sizes ──
                if v.side_width.is_some_and(|w| w > 10_000)
                    || v.files_height.is_some_and(|h| h > 10_000)
                {
                    return Err(StorageError::invalid("server", "panel size out of range"));
                }
                // ── end s7d ──
            }
            if tab.kind() == TabKind::Sftp
                && !matches!(
                    tab.root,
                    LayoutNode::Leaf {
                        spec: PaneSpec::Ssh { .. }
                    }
                )
            {
                return Err(invalid("an SFTP tab needs one SSH leaf"));
            }
            let before = panes;
            check_node(&tab.root, 0, &mut panes)?;
            if tab.active_pane as usize >= panes - before {
                return Err(invalid("active pane out of range"));
            }
        }
        Ok(())
    }

    /// Profiles referenced by SSH panes and SFTP tabs.
    pub fn profile_ids(&self) -> Vec<String> {
        fn walk(n: &LayoutNode, out: &mut Vec<String>) {
            match n {
                LayoutNode::Leaf {
                    spec: PaneSpec::Ssh { profile_id },
                } => out.push(profile_id.clone()),
                LayoutNode::Leaf { .. } => {}
                LayoutNode::Split { children, .. } => children.iter().for_each(|c| walk(c, out)),
            }
        }
        let mut out = Vec::new();
        self.tabs.iter().for_each(|t| walk(&t.root, &mut out));
        out
    }
}

fn from_row(r: &Row<'_>) -> rusqlite::Result<Workspace> {
    let raw: String = r.get("layout")?;
    let layout = serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(Workspace {
        id: r.get("id")?,
        kind: r.get("kind")?,
        name: r.get("name")?,
        layout,
        auto_connect: r.get("auto_connect")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        last_opened_at: r.get("last_opened_at")?,
    })
}

fn encode(layout: &WorkspaceLayout) -> StorageResult<String> {
    layout.validate()?;
    let json = serde_json::to_string(layout).map_err(|e| invalid(e.to_string()))?;
    if json.len() > MAX_LAYOUT_BYTES {
        return Err(invalid("layout too large"));
    }
    Ok(json)
}

impl Storage {
    /// Named workspaces, most recently used first.
    pub fn list_workspaces(&self) -> StorageResult<Vec<Workspace>> {
        let conn = self.conn();
        let mut st = conn.prepare_cached(
            "SELECT * FROM workspaces WHERE kind = 'named'
             ORDER BY COALESCE(last_opened_at, updated_at) DESC, name COLLATE NOCASE",
        )?;
        let rows = st.query_map([], from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn get_workspace(&self, id: &str) -> StorageResult<Workspace> {
        self.conn()
            .query_row("SELECT * FROM workspaces WHERE id = ?1", [id], from_row)
            .optional()?
            .ok_or_else(|| StorageError::NotFound {
                entity: "workspace",
                id: id.to_owned(),
            })
    }

    /// Creates a named workspace, or overwrites the one with the same name.
    pub fn save_workspace(
        &self,
        name: &str,
        layout: &WorkspaceLayout,
        auto_connect: bool,
    ) -> StorageResult<Workspace> {
        let name = clean_name("name", name, 64)?;
        let json = encode(layout)?;
        let now = now_ms();
        // SQLite's NOCASE folds ASCII only; compare with Unicode case folding
        // so «Прод» and «прод» are the same workspace.
        let key = name.to_lowercase();
        let existing: Option<String> = {
            let conn = self.conn();
            let mut st =
                conn.prepare_cached("SELECT id, name FROM workspaces WHERE kind = 'named'")?;
            let rows =
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            let mut found = None;
            for row in rows {
                let (id, n) = row?;
                if n.to_lowercase() == key {
                    found = Some(id);
                }
            }
            found
        };
        let id = match existing {
            Some(id) => {
                self.conn().execute(
                    "UPDATE workspaces SET name = ?2, layout = ?3, auto_connect = ?4, updated_at = ?5 WHERE id = ?1",
                    params![id, name, json, auto_connect, now],
                )?;
                id
            }
            None => {
                let id = new_id();
                self.conn().execute(
                    "INSERT INTO workspaces (id, kind, name, layout, auto_connect, created_at, updated_at)
                     VALUES (?1, 'named', ?2, ?3, ?4, ?5, ?5)",
                    params![id, name, json, auto_connect, now],
                )?;
                id
            }
        };
        self.get_workspace(&id)
    }

    pub fn delete_workspace(&self, id: &str) -> StorageResult<()> {
        let n = self.conn().execute(
            "DELETE FROM workspaces WHERE id = ?1 AND kind = 'named'",
            [id],
        )?;
        if n == 0 {
            return Err(StorageError::NotFound {
                entity: "workspace",
                id: id.to_owned(),
            });
        }
        Ok(())
    }

    pub fn touch_workspace_opened(&self, id: &str) -> StorageResult<()> {
        self.conn().execute(
            "UPDATE workspaces SET last_opened_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// The current state, saved continuously and restored on start.
    pub fn put_autosave(&self, layout: &WorkspaceLayout) -> StorageResult<()> {
        let json = encode(layout)?;
        let now = now_ms();
        self.conn().execute(
            "INSERT INTO workspaces (id, kind, name, layout, auto_connect, created_at, updated_at)
             VALUES (?1, 'autosave', 'Последняя сессия', ?2, 0, ?3, ?3)
             ON CONFLICT(kind) WHERE kind = 'autosave' DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at",
            params![new_id(), json, now],
        )?;
        Ok(())
    }

    pub fn get_autosave(&self) -> StorageResult<Option<Workspace>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT * FROM workspaces WHERE kind = 'autosave'",
                [],
                from_row,
            )
            .optional()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf_local() -> LayoutNode {
        LayoutNode::Leaf {
            spec: PaneSpec::Local { shell_id: None },
        }
    }

    fn leaf_ssh(id: &str) -> LayoutNode {
        LayoutNode::Leaf {
            spec: PaneSpec::Ssh {
                profile_id: id.into(),
            },
        }
    }

    fn layout() -> WorkspaceLayout {
        WorkspaceLayout {
            version: LAYOUT_VERSION,
            active_tab: 1,
            tabs: vec![
                TabLayout {
                    title: Some("Логи".into()),
                    color: Some("#22d3ee".into()),
                    pinned: true,
                    kind: None,
                    root: leaf_local(),
                    active_pane: 0,
                    server: None,
                },
                TabLayout {
                    title: None,
                    color: None,
                    pinned: false,
                    kind: None,
                    root: LayoutNode::Split {
                        direction: SplitDirection::Row,
                        sizes: vec![0.6, 0.4],
                        children: vec![
                            leaf_ssh("p1"),
                            LayoutNode::Split {
                                direction: SplitDirection::Column,
                                sizes: vec![0.5, 0.5],
                                children: vec![leaf_ssh("p2"), leaf_local()],
                            },
                        ],
                    },
                    active_pane: 2,
                    server: None,
                },
            ],
        }
    }

    #[test]
    fn save_overwrite_list_and_delete() {
        let s = Storage::open_in_memory().unwrap();
        let w = s.save_workspace("Прод", &layout(), true).unwrap();
        assert_eq!(w.layout, layout(), "round trip through JSON");
        assert!(w.auto_connect);
        assert_eq!(w.layout.profile_ids(), ["p1", "p2"]);
        // Same name (any case) overwrites instead of duplicating.
        let mut smaller = layout();
        smaller.tabs.truncate(1);
        smaller.active_tab = 0;
        let w2 = s.save_workspace("прод", &smaller, false).unwrap();
        assert_eq!(w2.id, w.id);
        assert_eq!(s.list_workspaces().unwrap().len(), 1);
        assert_eq!(s.get_workspace(&w.id).unwrap().layout.tabs.len(), 1);
        s.touch_workspace_opened(&w.id).unwrap();
        s.delete_workspace(&w.id).unwrap();
        assert!(s.list_workspaces().unwrap().is_empty());
    }

    #[test]
    fn autosave_is_a_single_row_and_hidden_from_the_list() {
        let s = Storage::open_in_memory().unwrap();
        assert!(s.get_autosave().unwrap().is_none());
        s.put_autosave(&layout()).unwrap();
        let mut l = layout();
        l.active_tab = 0;
        s.put_autosave(&l).unwrap();
        let a = s.get_autosave().unwrap().unwrap();
        assert_eq!(a.kind, "autosave");
        assert_eq!(a.layout.active_tab, 0);
        assert!(s.list_workspaces().unwrap().is_empty());
        assert!(
            s.delete_workspace(&a.id).is_err(),
            "autosave cannot be deleted as a named one"
        );
    }

    #[test]
    fn rejects_broken_layouts() {
        let s = Storage::open_in_memory().unwrap();
        let mut bad = layout();
        bad.version = 99;
        assert!(s.save_workspace("x", &bad, false).is_err());

        let mut bad = layout();
        bad.active_tab = 5;
        assert!(s.save_workspace("x", &bad, false).is_err());

        let mut bad = layout();
        bad.tabs[1].active_pane = 3; // only 3 panes: 0..=2
        assert!(s.save_workspace("x", &bad, false).is_err());

        let mut bad = layout();
        if let LayoutNode::Split { sizes, .. } = &mut bad.tabs[1].root {
            *sizes = vec![0.9, 0.9];
        }
        assert!(s.save_workspace("x", &bad, false).is_err());

        let mut bad = layout();
        bad.tabs[0].color = Some("red".into());
        assert!(s.save_workspace("x", &bad, false).is_err());

        // Too deep.
        let mut node = leaf_local();
        for _ in 0..6 {
            node = LayoutNode::Split {
                direction: SplitDirection::Row,
                sizes: vec![0.5, 0.5],
                children: vec![node, leaf_local()],
            };
        }
        let deep = WorkspaceLayout {
            version: LAYOUT_VERSION,
            active_tab: 0,
            tabs: vec![TabLayout {
                title: None,
                color: None,
                pinned: false,
                kind: None,
                root: node,
                active_pane: 0,
                server: None,
            }],
        };
        assert!(s.save_workspace("x", &deep, false).is_err());
    }

    #[test]
    fn server_view_is_optional_tolerant_and_checked() {
        let leaf = r#"{"type":"leaf","spec":{"type":"local","shellId":null}}"#;
        let old: WorkspaceLayout = serde_json::from_str(&format!(
            r#"{{"version":1,"activeTab":0,"tabs":[{{"title":null,"color":null,"pinned":false,"root":{leaf},"activePane":0}}]}}"#
        ))
        .unwrap();
        assert_eq!(old.tabs[0].server, None);
        old.validate().unwrap();
        // A section a newer build added is kept, not refused.
        let mut l: WorkspaceLayout = serde_json::from_str(&format!(
            r#"{{"version":1,"activeTab":0,"tabs":[{{"title":null,"color":null,"pinned":false,"root":{leaf},"activePane":0,"server":{{"section":"kubernetes","mode":"hybrid"}}}}]}}"#
        ))
        .unwrap();
        l.validate().unwrap();
        assert!(!serde_json::to_string(&old).unwrap().contains("server"));
        l.tabs[0].server = Some(ServerView {
            section: "a;b".into(),
            mode: "visual".into(),
            side_width: None,
            files_height: None,
            files_closed: None,
        });
        assert!(l.validate().is_err());
        // ── s7d: panel sizes are optional, kept and bounded ──
        let mut sized: WorkspaceLayout = serde_json::from_str(&format!(
            r#"{{"version":1,"activeTab":0,"tabs":[{{"title":null,"color":null,"pinned":false,"root":{leaf},"activePane":0,"server":{{"section":"docker","mode":"hybrid","sideWidth":480,"filesHeight":220,"filesClosed":true}}}}]}}"#
        ))
        .unwrap();
        sized.validate().unwrap();
        let v = sized.tabs[0].server.clone().unwrap();
        assert_eq!(
            (v.side_width, v.files_height, v.files_closed),
            (Some(480), Some(220), Some(true))
        );
        assert!(
            serde_json::to_string(&sized)
                .unwrap()
                .contains("\"sideWidth\":480")
        );
        sized.tabs[0].server.as_mut().unwrap().side_width = Some(1_000_000);
        assert!(sized.validate().is_err());
        // ── end s7d ──
    }

    #[test]
    fn empty_workspace_is_valid() {
        let s = Storage::open_in_memory().unwrap();
        let empty = WorkspaceLayout {
            version: LAYOUT_VERSION,
            tabs: vec![],
            active_tab: 0,
        };
        s.put_autosave(&empty).unwrap();
    }

    #[test]
    fn sftp_tabs_round_trip_and_old_layouts_stay_terminal_tabs() {
        let s = Storage::open_in_memory().unwrap();
        let mut l = layout();
        l.tabs.push(TabLayout {
            title: None,
            color: None,
            pinned: false,
            kind: Some(TabKind::Sftp),
            root: leaf_ssh("p3"),
            active_pane: 0,
            server: None,
        });
        let w = s.save_workspace("sftp", &l, false).unwrap();
        assert_eq!(w.layout, l);
        assert_eq!(w.layout.tabs[2].kind(), TabKind::Sftp);
        assert_eq!(w.layout.profile_ids(), ["p1", "p2", "p3"]);

        // Terminal tabs are written without `kind`, as before SFTP tabs.
        let json = serde_json::to_value(&w.layout).unwrap();
        assert!(json["tabs"][0].get("kind").is_none());
        assert_eq!(json["tabs"][2]["kind"], "sftp");

        // A layout saved by an older version (no `kind`) reads as terminal tabs.
        let old: WorkspaceLayout = serde_json::from_str(
            r#"{"version":1,"activeTab":0,"tabs":[{"title":null,"color":null,"pinned":false,
                "root":{"type":"leaf","spec":{"type":"local","shellId":null}},"activePane":0}]}"#,
        )
        .unwrap();
        assert_eq!(old.tabs[0].kind, None);
        assert_eq!(old.tabs[0].kind(), TabKind::Terminal);
        s.put_autosave(&old).unwrap();

        // An SFTP tab is one SSH leaf: no local shell, no splits.
        let mut bad = l.clone();
        bad.tabs[2].root = leaf_local();
        assert!(s.save_workspace("x", &bad, false).is_err());
        let mut bad = l;
        bad.tabs[2].root = LayoutNode::Split {
            direction: SplitDirection::Row,
            sizes: vec![0.5, 0.5],
            children: vec![leaf_ssh("p3"), leaf_ssh("p3")],
        };
        assert!(s.save_workspace("x", &bad, false).is_err());
    }
}
