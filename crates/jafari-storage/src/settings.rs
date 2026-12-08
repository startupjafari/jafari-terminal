//! Application settings, stored as one validated JSON document.
//!
//! Unknown or missing fields fall back to defaults, so older and newer builds
//! can share a database without failing on settings they do not know.

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::util::now_ms;
use crate::{Storage, StorageError, StorageResult};

const KEY: &str = "app.settings";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Theme {
    Dark,
    Light,
    /// Follows the OS light/dark preference, live. The default for new
    /// installs; saved settings keep whatever the user had.
    #[default]
    System,
}

/// How tightly the interface is laid out. `Compact` is the desktop density
/// (28 px controls, 24 px toolbar and table rows); `Comfortable` adds about
/// 4 px to controls and rows for touch screens and larger pointers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum UiDensity {
    #[default]
    Compact,
    Comfortable,
}

/// Who draws the main windows' title bar (ADR-0019). Settings and
/// Diagnostics keep the system one either way.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum WindowChrome {
    /// The system title bar above the tab row, as before.
    Native,
    /// The tab row is the title bar: macOS keeps its traffic lights over it,
    /// Windows and Linux get the app's own window buttons. The default, also
    /// for settings saved before the option existed. A value from a newer
    /// build that this one does not know reads as this one, so the rest of
    /// the settings survive (serde's `other` must be the last variant).
    #[default]
    #[serde(other)]
    Integrated,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct Settings {
    pub theme: Theme,
    /// Interface density; settings saved before it existed get `Compact`.
    pub ui_density: UiDensity,
    /// Interface scale, percent of the WebView's zoom (every window); settings
    /// saved before it existed get 100.
    pub ui_scale: u16,
    /// The main windows' title bar. Windows and Linux switch at once; macOS
    /// on the next start (ADR-0019).
    pub window_chrome: WindowChrome,
    /// Paint primary controls, selection and focus in the accent picked in
    /// the OS instead of the brand blue. Off by default (and for settings
    /// saved before it existed); where the OS has no accent to follow (macOS
    /// «Multicolor», desktops other than GNOME 47+) the brand blue stays.
    pub use_system_accent: bool,
    pub terminal: TerminalSettings,
    /// Reopen the last tabs and panes on start (SSH panes wait for the user).
    pub restore_on_startup: bool,
    /// Ask before closing the window while terminal or SSH sessions are live.
    pub confirm_close_with_sessions: bool,
    /// Keep running in the background while tunnels are active: closing the
    /// last window hides it and a tray / menu bar icon stays (ADR-0018,
    /// «Трей и фоновый режим»). Off by default and for settings saved before
    /// it existed.
    pub run_in_background: bool,
    /// System notifications for background events (lost SSH connection,
    /// stopped tunnel, long transfer finished) while the window is not focused.
    pub system_notifications: bool,
    pub session_logging: SessionLogSettings,
    /// Custom shortcuts: action id → chord (`Ctrl+Shift+T`). Missing = default.
    #[ts(type = "Record<string, string>")]
    pub keybindings: std::collections::BTreeMap<String, String>,
    // ── s7d: monitoring intervals ──
    /// How often the server tools refresh what they monitor (ТЗ §29).
    pub monitoring: MonitoringSettings,
    // ── end s7d ──
    // ── s7b: smart command visualization ──
    /// Smart Command Visualization (ТЗ §23, ADR-0031): suggestions to open a
    /// command's result in its section. Settings saved before it existed get
    /// the defaults (on, nothing muted).
    pub smart_viz: SmartVizSettings,
    // ── end s7b ──
    /// Application updates (ADR-0036).
    pub updates: UpdateSettings,
}

/// Application updates (ADR-0036): the app asks the release feed whether a
/// newer version exists; it downloads and installs only when the user says so.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct UpdateSettings {
    /// Check at start and once a day while running. On by default, also for
    /// settings saved before it existed; «Проверить сейчас» works either way.
    pub check_automatically: bool,
    /// A version the user chose to skip: not offered again by the automatic
    /// check (a manual check still shows it). Empty = none.
    pub skipped_version: String,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            check_automatically: true,
            skipped_version: String::new(),
        }
    }
}

// ── s7d: monitoring intervals ──
/// Refresh intervals of the server monitors, in seconds, by monitor id
/// (`overview`, `dockerStats` …). Only what the user changed is stored: a
/// monitor without an entry uses the default the UI defines for it, so a
/// better default later reaches everyone who never touched it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct MonitoringSettings {
    #[ts(type = "Record<string, number>")]
    pub intervals: std::collections::BTreeMap<String, u32>,
    /// Load thresholds of the status bar's metrics, percent, by metric id
    /// (`cpu`, `ram`, `disk`, `load`). Only what the user changed is stored,
    /// as with `intervals`; a metric without an entry uses the UI's 70 / 90.
    pub thresholds: std::collections::BTreeMap<String, MetricThreshold>,
}

/// Where a metric turns amber (`warn`, at or above) and red (`crit`, above), percent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MetricThreshold {
    pub warn: u8,
    pub crit: u8,
}

/// Bounds of the interface scale, percent (the UI offers a few steps within).
pub const UI_SCALE_PERCENT: std::ops::RangeInclusive<u16> = 80..=150;

/// Bounds every stored interval must keep (each monitor has tighter ones in the UI).
pub const MONITOR_INTERVAL_SECS: std::ops::RangeInclusive<u32> = 1..=3600;
// ── end s7d ──

// ── s7b: smart command visualization ──
/// Most command kinds the user can mute (more than the app knows of).
pub const SMART_VIZ_MAX_MUTED: usize = 64;

/// Smart Command Visualization settings (ТЗ §23 «Предусмотреть отключение
/// визуализации»).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct SmartVizSettings {
    /// Offer to open a supported command's result in its section.
    pub enabled: bool,
    /// Command kinds not to suggest for (`docker.ps`, `files.ls` …), as the
    /// UI names them; a kind this build does not know is kept as is.
    pub muted: Vec<String>,
}

impl Default for SmartVizSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            muted: Vec::new(),
        }
    }
}

impl SmartVizSettings {
    fn validate(&self) -> StorageResult<()> {
        if self.muted.len() > SMART_VIZ_MAX_MUTED
            || self.muted.iter().any(|k| {
                k.is_empty()
                    || k.len() > 40
                    || !k
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c))
            })
        {
            return Err(StorageError::invalid(
                "smartViz.muted",
                format!(
                    "at most {SMART_VIZ_MAX_MUTED} command kinds of [A-Za-z0-9._-], 1..=40 long"
                ),
            ));
        }
        Ok(())
    }
}
// ── end s7b ──

/// Session logs (spec §2 item 16): off unless the user turns them on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct SessionLogSettings {
    /// Start logging every new session automatically.
    pub auto_log: bool,
    /// Remove colours and control sequences, keep readable text.
    pub strip_ansi: bool,
    /// Rotate when a log file reaches this size.
    pub max_file_mib: u32,
    /// Rotated files kept per session.
    pub keep_files: u32,
}

impl Default for SessionLogSettings {
    fn default() -> Self {
        Self {
            auto_log: false,
            strip_ansi: true,
            max_file_mib: 10,
            keep_files: 5,
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            ui_density: UiDensity::Compact,
            ui_scale: 100,
            window_chrome: WindowChrome::Integrated,
            use_system_accent: false,
            terminal: TerminalSettings::default(),
            restore_on_startup: true,
            confirm_close_with_sessions: true,
            run_in_background: false,
            system_notifications: true,
            session_logging: SessionLogSettings::default(),
            keybindings: Default::default(),
            // ── s7d ──
            monitoring: MonitoringSettings::default(),
            // ── end s7d ──
            // ── s7b ──
            smart_viz: SmartVizSettings::default(),
            // ── end s7b ──
            updates: UpdateSettings::default(),
        }
    }
}

/// How terminals draw (Phase 8). `Auto` uses WebGL unless the WebView only
/// has a software GL implementation (llvmpipe, SwiftShader…), where WebGL
/// costs more memory and CPU than the DOM renderer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TerminalRenderer {
    #[default]
    Auto,
    Webgl,
    Dom,
}

/// Terminal behaviour (spec §2 items 3 and 22).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct TerminalSettings {
    pub font_size: u8,
    /// CSS font-family list; empty = the built-in monospace stack.
    pub font_family: String,
    /// Lines kept per terminal. Bounded: scrollback is the main per-tab RAM cost.
    pub scrollback: u32,
    pub cursor_blink: bool,
    /// Copy the selection to the clipboard as soon as it is made.
    pub copy_on_select: bool,
    /// Ask before pasting text that contains line breaks (it may run commands).
    pub confirm_multiline_paste: bool,
    /// Shell id for new local terminals; the system default when empty.
    pub default_shell: String,
    pub renderer: TerminalRenderer,
}

pub const SCROLLBACK_MIN: u32 = 100;
pub const SCROLLBACK_MAX: u32 = 100_000;

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            font_size: 13,
            font_family: String::new(),
            scrollback: 5_000,
            cursor_blink: true,
            copy_on_select: false,
            confirm_multiline_paste: true,
            default_shell: String::new(),
            renderer: TerminalRenderer::Auto,
        }
    }
}

impl Settings {
    pub fn validate(&self) -> StorageResult<()> {
        let v = &self.updates.skipped_version;
        if v.len() > 32
            || !v
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        {
            return Err(StorageError::invalid(
                "updates.skippedVersion",
                "a version: at most 32 characters of [A-Za-z0-9.+-]",
            ));
        }
        if !UI_SCALE_PERCENT.contains(&self.ui_scale) {
            return Err(StorageError::invalid(
                "uiScale",
                format!(
                    "must be {}..={} percent",
                    UI_SCALE_PERCENT.start(),
                    UI_SCALE_PERCENT.end()
                ),
            ));
        }
        let t = &self.terminal;
        if !(8..=32).contains(&t.font_size) {
            return Err(StorageError::invalid("terminal.fontSize", "must be 8..=32"));
        }
        if !(SCROLLBACK_MIN..=SCROLLBACK_MAX).contains(&t.scrollback) {
            return Err(StorageError::invalid(
                "terminal.scrollback",
                format!("must be {SCROLLBACK_MIN}..={SCROLLBACK_MAX}"),
            ));
        }
        if t.font_family.chars().count() > 200
            || t.font_family
                .chars()
                .any(|c| c.is_control() || matches!(c, ';' | '{' | '}'))
        {
            return Err(StorageError::invalid(
                "terminal.fontFamily",
                "at most 200 characters, no control characters, ';' or braces",
            ));
        }
        let l = &self.session_logging;
        if !(1..=1024).contains(&l.max_file_mib) || !(1..=100).contains(&l.keep_files) {
            return Err(StorageError::invalid(
                "sessionLogging",
                "file size 1..=1024 MiB, 1..=100 files",
            ));
        }
        if self.keybindings.len() > 128
            || self.keybindings.iter().any(|(k, v)| {
                k.is_empty()
                    || k.len() > 40
                    || !k
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || ".:-_".contains(c))
                    || v.len() > 40
                    || !v
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "+-_".contains(c))
            })
        {
            return Err(StorageError::invalid("keybindings", "invalid shortcut"));
        }
        // ── s7d: monitoring intervals ──
        let m = &self.monitoring.intervals;
        if m.len() > 32
            || m.iter().any(|(k, v)| {
                k.is_empty()
                    || k.len() > 32
                    || !k.chars().all(|c| c.is_ascii_alphanumeric())
                    || !MONITOR_INTERVAL_SECS.contains(v)
            })
        {
            return Err(StorageError::invalid(
                "monitoring.intervals",
                "monitor ids of letters and digits, 1..=3600 seconds",
            ));
        }
        let th = &self.monitoring.thresholds;
        if th.len() > 16
            || th.iter().any(|(k, v)| {
                k.is_empty()
                    || k.len() > 32
                    || !k.chars().all(|c| c.is_ascii_alphanumeric())
                    || v.warn == 0
                    || v.warn >= v.crit
                    || v.crit > 100
            })
        {
            return Err(StorageError::invalid(
                "monitoring.thresholds",
                "metric ids of letters and digits, 1 <= warn < crit <= 100",
            ));
        }
        // ── end s7d ──
        if t.default_shell.len() > 64 || t.default_shell.chars().any(char::is_control) {
            return Err(StorageError::invalid(
                "terminal.defaultShell",
                "invalid shell id",
            ));
        }
        // ── s7b ──
        self.smart_viz.validate()?;
        // ── end s7b ──
        Ok(())
    }
}

impl Storage {
    pub fn load_settings(&self) -> StorageResult<Settings> {
        let raw: Option<String> = self
            .conn()
            .query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |r| {
                r.get(0)
            })
            .optional()?;
        match raw {
            None => Ok(Settings::default()),
            Some(json) => match serde_json::from_str::<Settings>(&json) {
                Ok(s) if s.validate().is_ok() => Ok(s),
                // A hand-edited or damaged row (or a value of a newer build)
                // must not brick the app, nor reset every other setting.
                Ok(_) | Err(_) => {
                    tracing::warn!("stored settings are partly invalid; keeping the valid ones");
                    Ok(salvage(&json))
                }
            },
        }
    }

    pub fn save_settings(&self, settings: &Settings) -> StorageResult<Settings> {
        settings.validate()?;
        let json = serde_json::to_string(settings)
            .map_err(|e| StorageError::Corrupt(format!("cannot serialise settings: {e}")))?;
        self.conn().execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![KEY, json, now_ms()],
        )?;
        self.load_settings()
    }
}

/// Settings from a stored document that does not load as a whole: every
/// field that loads and validates on its own is kept — in a group (`terminal`,
/// `sessionLogging`, `keybindings`) field by field — and the rest get their
/// defaults. Not JSON at all: the defaults.
fn salvage(json: &str) -> Settings {
    use serde_json::{Map, Value};

    /// `kept` with `key` set to `value`, if that still makes valid settings.
    fn accept(kept: &Map<String, Value>, key: &str, value: Value) -> Option<Map<String, Value>> {
        let mut trial = kept.clone();
        trial.insert(key.to_owned(), value);
        let settings: Settings = serde_json::from_value(Value::Object(trial.clone())).ok()?;
        settings.validate().ok()?;
        Some(trial)
    }

    let Ok(Value::Object(stored)) = serde_json::from_str::<Value>(json) else {
        return Settings::default();
    };
    let mut kept = Map::new();
    for (key, value) in stored {
        if let Some(next) = accept(&kept, &key, value.clone()) {
            kept = next;
            continue;
        }
        let Value::Object(fields) = value else {
            continue;
        };
        let mut group = Map::new();
        for (field, v) in fields {
            let mut trial = group.clone();
            trial.insert(field, v);
            if accept(&kept, &key, Value::Object(trial.clone())).is_some() {
                group = trial;
            }
        }
        if let Some(next) = accept(&kept, &key, Value::Object(group)) {
            kept = next;
        }
    }
    serde_json::from_value(Value::Object(kept)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_then_round_trip() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(s.load_settings().unwrap(), Settings::default());
        let saved = s
            .save_settings(&Settings {
                theme: Theme::Light,
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(saved.theme, Theme::Light);
        assert_eq!(s.load_settings().unwrap().theme, Theme::Light);
    }

    #[test]
    fn damaged_row_falls_back_to_defaults() {
        let s = Storage::open_in_memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, '{not json', 0)",
                [KEY],
            )
            .unwrap();
        assert_eq!(s.load_settings().unwrap(), Settings::default());
    }

    #[test]
    fn terminal_settings_are_validated() {
        let s = Storage::open_in_memory().unwrap();
        let mut bad = Settings::default();
        bad.terminal.scrollback = SCROLLBACK_MAX + 1;
        assert!(matches!(
            s.save_settings(&bad),
            Err(StorageError::Invalid { .. })
        ));
        let mut bad = Settings::default();
        bad.terminal.font_size = 4;
        assert!(s.save_settings(&bad).is_err());
        let mut bad = Settings::default();
        bad.terminal.font_family = "x; } body { display:none".into();
        assert!(s.save_settings(&bad).is_err(), "CSS injection rejected");
        let mut ok = Settings::default();
        ok.terminal.scrollback = 20_000;
        ok.terminal.font_family = "'JetBrains Mono', monospace".into();
        assert_eq!(s.save_settings(&ok).unwrap().terminal.scrollback, 20_000);
    }

    #[test]
    fn settings_from_an_older_build_get_terminal_defaults() {
        let s = Storage::open_in_memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light"}"#],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::Light);
        assert_eq!(loaded.terminal, TerminalSettings::default());
    }

    #[test]
    fn logging_and_keybindings_are_validated() {
        let s = Storage::open_in_memory().unwrap();
        let d = Settings::default();
        assert!(
            !d.session_logging.auto_log,
            "session logging is off by default"
        );
        let mut bad = Settings::default();
        bad.session_logging.max_file_mib = 0;
        assert!(s.save_settings(&bad).is_err());
        let mut bad = Settings::default();
        bad.keybindings
            .insert("newTerminal".into(), "Ctrl+Shift+<script>".into());
        assert!(s.save_settings(&bad).is_err());
        let mut ok = Settings::default();
        ok.keybindings
            .insert("newTerminal".into(), "Ctrl+Alt+T".into());
        assert_eq!(
            s.save_settings(&ok).unwrap().keybindings["newTerminal"],
            "Ctrl+Alt+T"
        );
    }

    #[test]
    fn new_installs_follow_the_system_theme_and_ask_before_closing() {
        let s = Storage::open_in_memory().unwrap();
        let fresh = s.load_settings().unwrap();
        assert_eq!(fresh.theme, Theme::System);
        assert!(fresh.confirm_close_with_sessions);
        let mut off = fresh;
        off.confirm_close_with_sessions = false;
        assert!(!s.save_settings(&off).unwrap().confirm_close_with_sessions);
        assert!(!s.load_settings().unwrap().confirm_close_with_sessions);
    }

    #[test]
    fn settings_saved_by_an_older_build_keep_their_theme() {
        // The full document an older build wrote: explicit dark theme, no
        // close confirmation field yet.
        let s = Storage::open_in_memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![
                    KEY,
                    r#"{"theme":"dark","terminal":{"fontSize":14},"restoreOnStartup":false,
                        "sessionLogging":{"autoLog":false},"keybindings":{}}"#
                ],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::Dark, "a saved choice is not reset");
        assert!(!loaded.restore_on_startup);
        assert_eq!(loaded.terminal.font_size, 14);
        assert!(loaded.confirm_close_with_sessions, "new field: its default");
        assert!(loaded.system_notifications, "new field: its default");
    }

    #[test]
    fn system_notifications_are_on_by_default_and_can_be_turned_off() {
        let s = Storage::open_in_memory().unwrap();
        assert!(s.load_settings().unwrap().system_notifications);
        let off = Settings {
            system_notifications: false,
            ..Settings::default()
        };
        assert!(!s.save_settings(&off).unwrap().system_notifications);
        assert!(!s.load_settings().unwrap().system_notifications);
        // The wire name the WebView sends and reads.
        let json = serde_json::to_value(&off).unwrap();
        assert_eq!(json["systemNotifications"], serde_json::Value::Bool(false));
    }

    #[test]
    fn ui_density_defaults_to_compact_and_round_trips() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(s.load_settings().unwrap().ui_density, UiDensity::Compact);
        // A document saved before the field existed keeps its choices and
        // gets the compact density.
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light","restoreOnStartup":false}"#],
            )
            .unwrap();
        let old = s.load_settings().unwrap();
        assert_eq!(old.theme, Theme::Light);
        assert!(!old.restore_on_startup);
        assert_eq!(old.ui_density, UiDensity::Compact);
        let comfortable = Settings {
            ui_density: UiDensity::Comfortable,
            ..old
        };
        assert_eq!(
            s.save_settings(&comfortable).unwrap().ui_density,
            UiDensity::Comfortable
        );
        assert_eq!(
            s.load_settings().unwrap().ui_density,
            UiDensity::Comfortable
        );
        // The wire name and values the WebView sends and reads.
        let json = serde_json::to_value(&comfortable).unwrap();
        assert_eq!(json["uiDensity"], "comfortable");
        assert_eq!(
            serde_json::to_value(Settings::default()).unwrap()["uiDensity"],
            "compact"
        );
    }

    #[test]
    fn system_accent_is_off_by_default_and_round_trips() {
        let s = Storage::open_in_memory().unwrap();
        assert!(!s.load_settings().unwrap().use_system_accent);
        // A document saved before the field existed keeps its choices and
        // stays on the brand blue.
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light","uiDensity":"comfortable"}"#],
            )
            .unwrap();
        let old = s.load_settings().unwrap();
        assert_eq!(old.theme, Theme::Light);
        assert_eq!(old.ui_density, UiDensity::Comfortable);
        assert!(!old.use_system_accent);
        let on = Settings {
            use_system_accent: true,
            ..old
        };
        assert!(s.save_settings(&on).unwrap().use_system_accent);
        assert!(s.load_settings().unwrap().use_system_accent);
        // The wire name the WebView sends and reads.
        let json = serde_json::to_value(&on).unwrap();
        assert_eq!(json["useSystemAccent"], serde_json::Value::Bool(true));
    }

    #[test]
    fn background_mode_is_off_by_default_and_round_trips() {
        let s = Storage::open_in_memory().unwrap();
        assert!(!s.load_settings().unwrap().run_in_background);
        // A document saved before the field existed keeps its choices and
        // does not start running in the background.
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![
                    KEY,
                    r#"{"theme":"light","confirmCloseWithSessions":false,"systemNotifications":false}"#
                ],
            )
            .unwrap();
        let old = s.load_settings().unwrap();
        assert_eq!(old.theme, Theme::Light);
        assert!(!old.confirm_close_with_sessions);
        assert!(!old.system_notifications);
        assert!(!old.run_in_background, "new field: off");
        let on = Settings {
            run_in_background: true,
            ..old
        };
        assert!(s.save_settings(&on).unwrap().run_in_background);
        assert!(s.load_settings().unwrap().run_in_background);
        // The wire name the WebView sends and reads.
        let json = serde_json::to_value(&on).unwrap();
        assert_eq!(json["runInBackground"], serde_json::Value::Bool(true));
    }

    #[test]
    fn window_chrome_defaults_to_integrated_and_round_trips() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(
            s.load_settings().unwrap().window_chrome,
            WindowChrome::Integrated
        );
        // A document saved before the field existed keeps its choices and
        // gets the integrated title bar (the owner's default, ADR-0019).
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light","uiDensity":"comfortable"}"#],
            )
            .unwrap();
        let old = s.load_settings().unwrap();
        assert_eq!(old.theme, Theme::Light);
        assert_eq!(old.ui_density, UiDensity::Comfortable);
        assert_eq!(old.window_chrome, WindowChrome::Integrated);
        let native = Settings {
            window_chrome: WindowChrome::Native,
            ..old
        };
        assert_eq!(
            s.save_settings(&native).unwrap().window_chrome,
            WindowChrome::Native
        );
        assert_eq!(
            s.load_settings().unwrap().window_chrome,
            WindowChrome::Native
        );
        // The wire name and values the WebView sends and reads.
        let json = serde_json::to_value(&native).unwrap();
        assert_eq!(json["windowChrome"], "native");
        assert_eq!(
            serde_json::to_value(Settings::default()).unwrap()["windowChrome"],
            "integrated"
        );
    }

    #[test]
    fn a_window_chrome_from_a_newer_build_keeps_the_other_settings() {
        let s = Storage::open_in_memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![
                    KEY,
                    r#"{"theme":"light","windowChrome":"floating","restoreOnStartup":false}"#
                ],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.window_chrome, WindowChrome::Integrated);
        assert_eq!(loaded.theme, Theme::Light, "not reset to the defaults");
        assert!(!loaded.restore_on_startup);
    }

    #[test]
    fn one_bad_value_keeps_every_other_setting() {
        let s = Storage::open_in_memory().unwrap();
        // A theme and a renderer of a newer build, a font size out of range,
        // one shortcut that is not one; everything else must survive.
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![
                    KEY,
                    r#"{"theme":"highContrast","uiDensity":"comfortable","restoreOnStartup":false,
                        "terminal":{"fontSize":99,"scrollback":20000,"renderer":"vulkan","cursorBlink":false},
                        "sessionLogging":{"autoLog":true,"keepFiles":0},
                        "keybindings":{"newTerminal":"Ctrl+Alt+T","palette":"Ctrl+<b>"}}"#
                ],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::System, "unknown value: its default");
        assert_eq!(loaded.ui_density, UiDensity::Comfortable);
        assert!(!loaded.restore_on_startup);
        assert_eq!(loaded.terminal.font_size, 13, "out of range: its default");
        assert_eq!(loaded.terminal.scrollback, 20_000);
        assert_eq!(loaded.terminal.renderer, TerminalRenderer::Auto);
        assert!(!loaded.terminal.cursor_blink);
        assert!(loaded.session_logging.auto_log);
        assert_eq!(loaded.session_logging.keep_files, 5);
        assert_eq!(loaded.keybindings.len(), 1);
        assert_eq!(loaded.keybindings["newTerminal"], "Ctrl+Alt+T");
        assert!(loaded.validate().is_ok());
        // Saving writes the repaired document back.
        s.save_settings(&loaded).unwrap();
        assert_eq!(s.load_settings().unwrap(), loaded);
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let s = Storage::open_in_memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light","fromTheFuture":true}"#],
            )
            .unwrap();
        assert_eq!(s.load_settings().unwrap().theme, Theme::Light);
    }

    #[test]
    fn renderer_defaults_to_auto_and_round_trips() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(
            s.load_settings().unwrap().terminal.renderer,
            TerminalRenderer::Auto
        );
        let mut d = Settings::default();
        d.terminal.renderer = TerminalRenderer::Dom;
        s.save_settings(&d).unwrap();
        assert_eq!(
            s.load_settings().unwrap().terminal.renderer,
            TerminalRenderer::Dom
        );
        s.conn()
            .execute(
                "UPDATE settings SET value = ?2 WHERE key = ?1",
                params![KEY, r#"{"terminal":{"renderer":"webgl"}}"#],
            )
            .unwrap();
        let t = s.load_settings().unwrap().terminal;
        assert_eq!(t.renderer, TerminalRenderer::Webgl);
        assert_eq!(t.scrollback, 5_000);
    }

    // ── s7d: monitoring intervals ──
    #[test]
    fn monitoring_intervals_default_empty_round_trip_and_are_bounded() {
        let s = Storage::open_in_memory().unwrap();
        assert!(s.load_settings().unwrap().monitoring.intervals.is_empty());
        let mut v = Settings::default();
        v.monitoring.intervals.insert("dockerStats".into(), 15);
        assert_eq!(
            s.save_settings(&v).unwrap().monitoring.intervals["dockerStats"],
            15
        );
        for (k, secs) in [("overview", 0), ("overview", 3601), ("a b", 5), ("", 5)] {
            let mut bad = v.clone();
            bad.monitoring.intervals.insert(k.into(), secs);
            assert!(s.save_settings(&bad).is_err(), "{k:?} = {secs}");
        }
        // A stored value out of bounds costs only the intervals.
        s.conn()
            .execute(
                "UPDATE settings SET value = ?1 WHERE key = ?2",
                params![
                    r#"{"theme":"light","monitoring":{"intervals":{"overview":0}}}"#,
                    KEY
                ],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::Light);
        assert!(loaded.monitoring.intervals.is_empty());
    }

    #[test]
    fn ui_scale_defaults_to_100_round_trips_and_is_bounded() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(s.load_settings().unwrap().ui_scale, 100);
        let v = Settings {
            ui_scale: 125,
            ..Settings::default()
        };
        assert_eq!(s.save_settings(&v).unwrap().ui_scale, 125);
        for bad in [0, 79, 151, 400] {
            let v = Settings {
                ui_scale: bad,
                ..Settings::default()
            };
            assert!(s.save_settings(&v).is_err(), "{bad}");
        }
        // A stored value out of bounds costs only the scale.
        s.conn()
            .execute(
                "UPDATE settings SET value = ?1 WHERE key = ?2",
                params![r#"{"theme":"light","uiScale":5}"#, KEY],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::Light);
        assert_eq!(loaded.ui_scale, 100);
    }

    #[test]
    fn updates_default_on_round_trip_and_are_bounded() {
        let s = Storage::open_in_memory().unwrap();
        let u = s.load_settings().unwrap().updates;
        assert!(u.check_automatically && u.skipped_version.is_empty());
        let mut v = Settings::default();
        v.updates.check_automatically = false;
        v.updates.skipped_version = "1.0.1".into();
        assert_eq!(s.save_settings(&v).unwrap().updates, v.updates);
        for bad in ["1.0.1; rm", &"9".repeat(33), "1 2"] {
            let mut v = Settings::default();
            v.updates.skipped_version = bad.into();
            assert!(s.save_settings(&v).is_err(), "{bad}");
        }
        // Settings saved before the field existed get the default (on).
        s.conn()
            .execute(
                "UPDATE settings SET value = ?1 WHERE key = ?2",
                params![r#"{"theme":"light"}"#, KEY],
            )
            .unwrap();
        assert!(s.load_settings().unwrap().updates.check_automatically);
    }

    /// The defaults, for the Settings window's «Сбросить раздел»: written as a
    /// TypeScript module beside the generated types whenever `cargo test`
    /// regenerates them (`TS_RS_EXPORT_DIR`), so the two never drift.
    #[test]
    fn export_settings_defaults_for_the_ui() {
        let Ok(dir) = std::env::var("TS_RS_EXPORT_DIR") else {
            return;
        };
        let json = serde_json::to_string_pretty(&Settings::default()).unwrap();
        let text = format!(
            "// Generated by jafari-storage's `export_settings_defaults_for_the_ui` test. Do not edit.\n\
             import type {{ Settings }} from './generated/Settings';\n\n\
             export const SETTINGS_DEFAULTS: Settings = {json};\n"
        );
        // Beside `generated/`, not in it: that folder holds only types.
        let path = std::path::Path::new(&dir).join("../settingsDefaults.ts");
        if std::fs::read_to_string(&path).ok().as_deref() != Some(text.as_str()) {
            std::fs::write(&path, text).unwrap();
        }
    }

    #[test]
    fn monitoring_thresholds_round_trip_are_bounded_and_salvaged_alone() {
        let s = Storage::open_in_memory().unwrap();
        assert!(s.load_settings().unwrap().monitoring.thresholds.is_empty());
        let mut v = Settings::default();
        v.monitoring.intervals.insert("statusBar".into(), 10);
        v.monitoring
            .thresholds
            .insert("cpu".into(), MetricThreshold { warn: 60, crit: 85 });
        let saved = s.save_settings(&v).unwrap().monitoring;
        assert_eq!(
            saved.thresholds["cpu"],
            MetricThreshold { warn: 60, crit: 85 }
        );
        for (k, warn, crit) in [
            ("cpu", 0, 50),
            ("cpu", 90, 90),
            ("cpu", 50, 101),
            ("a b", 50, 90),
        ] {
            let mut bad = v.clone();
            bad.monitoring
                .thresholds
                .insert(k.into(), MetricThreshold { warn, crit });
            assert!(s.save_settings(&bad).is_err(), "{k:?} = {warn}/{crit}");
        }
        // A damaged threshold costs only the thresholds: the intervals stay.
        s.conn()
            .execute(
                "UPDATE settings SET value = ?1 WHERE key = ?2",
                params![
                    r#"{"monitoring":{"intervals":{"statusBar":10},"thresholds":{"cpu":{"warn":95,"crit":10}}}}"#,
                    KEY
                ],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap().monitoring;
        assert_eq!(loaded.intervals["statusBar"], 10);
        assert!(loaded.thresholds.is_empty());
    }
    // ── end s7d ──

    // ── s7b: smart command visualization ──
    #[test]
    fn smart_viz_defaults_round_trip_and_validation() {
        let s = Storage::open_in_memory().unwrap();
        let d = Settings::default();
        assert!(d.smart_viz.enabled, "on by default");
        assert!(d.smart_viz.muted.is_empty());

        // Settings saved before the group existed: defaults, the rest kept.
        s.conn()
            .execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 0)",
                params![KEY, r#"{"theme":"light"}"#],
            )
            .unwrap();
        let loaded = s.load_settings().unwrap();
        assert_eq!(loaded.theme, Theme::Light);
        assert_eq!(loaded.smart_viz, SmartVizSettings::default());

        let mut ok = Settings::default();
        ok.smart_viz.enabled = false;
        ok.smart_viz.muted = vec!["docker.ps".into(), "files.ls".into()];
        let saved = s.save_settings(&ok).unwrap();
        assert_eq!(saved.smart_viz, ok.smart_viz);
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(
            json["smartViz"]["muted"][1], "files.ls",
            "camelCase on the wire"
        );

        for bad_kind in ["", "docker ps", "a;b", &"x".repeat(41)] {
            let mut bad = Settings::default();
            bad.smart_viz.muted = vec![bad_kind.to_owned()];
            assert!(s.save_settings(&bad).is_err(), "{bad_kind:?} rejected");
        }
        let mut bad = Settings::default();
        bad.smart_viz.muted = (0..=SMART_VIZ_MAX_MUTED).map(|i| format!("k{i}")).collect();
        assert!(s.save_settings(&bad).is_err(), "too many muted kinds");

        // A damaged group does not reset the other settings.
        s.conn()
            .execute(
                "UPDATE settings SET value = ?2 WHERE key = ?1",
                params![
                    KEY,
                    r#"{"theme":"light","smartViz":{"enabled":false,"muted":["a b"]}}"#
                ],
            )
            .unwrap();
        let salvaged = s.load_settings().unwrap();
        assert_eq!(salvaged.theme, Theme::Light);
        assert!(
            !salvaged.smart_viz.enabled,
            "the valid field of the group is kept"
        );
        assert!(salvaged.smart_viz.muted.is_empty());
    }
    // ── end s7b ──
}
