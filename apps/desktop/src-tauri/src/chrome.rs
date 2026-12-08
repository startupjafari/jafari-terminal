//! The main windows' title bar (desktop UX Phase 5, task 23; ADR-0019):
//! integrated — the tab row is the title bar — or the system's, as before.
//! The Settings window follows the same choice (its page draws the row);
//! Diagnostics keep the system title bar either way.
//!
//! What each OS gets in integrated mode ([`frame`]):
//! - macOS: the native traffic lights over a transparent title bar
//!   (`TitleBarStyle::Overlay`, hidden title, decorations on), placed in the
//!   middle of the page's 40 px title row;
//! - Windows: no decorations, the window shadow kept (DWM draws the border,
//!   the rounded corners on Windows 11 and the resize area outside the
//!   window); the page draws minimize / maximize / close;
//! - Linux: no decorations; the page draws the buttons the desktop's
//!   `button-layout` asks for (`jafari_core::platform::window_controls`).
//!
//! Resizing an undecorated window needs nothing of ours: Tauri 2.13 attaches
//! its own resize borders (`tauri-runtime-wry`'s `undecorated_resizing`: a
//! hit-test child window on Windows, a 5 px inset of the WebView on Linux)
//! and keeps them in step with `set_decorations`.
//!
//! The title bar a run uses is decided when the first main window is built
//! ([`ChromeState`], from the settings) and every main window of the run is
//! built with it. Windows and Linux switch live when the setting changes
//! ([`watch_settings`]): `set_decorations` on every main window, then
//! [`WINDOW_CHROME_EVENT`] tells the pages to lay out for it. macOS cannot —
//! Tauri 2.13 has no runtime setter for the hidden title and the traffic
//! lights' position — so there the change waits for the next start and the
//! Settings window says so.

use std::sync::{Arc, Mutex};

use jafari_core::storage::settings::WindowChrome;
use jafari_core::{Core, CoreEvent};
use serde::Serialize;
use tauri::utils::config::{LogicalPosition, WindowConfig};
use tauri::{AppHandle, Emitter, Manager, Runtime, TitleBarStyle};

/// Payload [`ChromeInfo`]: the main windows switched title bars. Global;
/// must match `WINDOW_CHROME_EVENT` in `layouts/windowChrome.ts`.
pub const WINDOW_CHROME_EVENT: &str = "jafari-terminal://window-chrome";

/// Global a main window's page reads before its first frame, so it lays out
/// for its title bar without a jump. Must match `layouts/windowChrome.ts`.
const CHROME_GLOBAL: &str = "__JAFARI_TERMINAL_WINDOW_CHROME__";

/// The page's title row on macOS, logical px: the `--h-header` tab row (one
/// height for both densities, so the traffic lights fixed at build time stay
/// centred on it). Must match `MAC_TITLE_BAR_HEIGHT` in
/// `layouts/windowChrome.ts`.
pub const MAC_TITLE_BAR_HEIGHT: f64 = 44.0;

/// The close light's left edge, logical px. The lights then span about
/// 14–68 px; the page keeps 80 px free for them.
const TRAFFIC_LIGHTS_X: f64 = 14.0;

/// The OS, as far as the title bar goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    MacOs,
    Windows,
    Linux,
}

impl Platform {
    pub const CURRENT: Self = if cfg!(target_os = "macos") {
        Self::MacOs
    } else if cfg!(target_os = "windows") {
        Self::Windows
    } else {
        Self::Linux
    };

    /// Whether open windows can change title bars: decorations switch at
    /// runtime everywhere, but macOS's overlay title bar needs a hidden title
    /// and moved traffic lights, which Tauri 2.13 only sets at build time.
    pub fn live_switch(self) -> bool {
        !matches!(self, Self::MacOs)
    }
}

/// How a main window is built for a title bar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    /// The OS title bar and borders (macOS: also its traffic lights).
    pub decorations: bool,
    /// macOS: a transparent title bar over the page (`Overlay`), no title text.
    pub overlay_title_bar: bool,
    /// macOS: where the close light goes, logical px from the top left.
    pub traffic_lights: Option<(f64, f64)>,
    /// The window shadow (Windows: also the 1 px border, Windows 11's rounded
    /// corners and the resize area outside an undecorated window).
    pub shadow: bool,
}

/// What `chrome` means on `platform`. `Native` is the window as it always
/// was (the `tauri.conf.json` defaults).
pub fn frame(platform: Platform, chrome: WindowChrome) -> Frame {
    const NATIVE: Frame = Frame {
        decorations: true,
        overlay_title_bar: false,
        traffic_lights: None,
        shadow: true,
    };
    match (chrome, platform) {
        (WindowChrome::Native, _) => NATIVE,
        (WindowChrome::Integrated, Platform::MacOs) => Frame {
            overlay_title_bar: true,
            traffic_lights: Some(traffic_lights()),
            ..NATIVE
        },
        (WindowChrome::Integrated, Platform::Windows | Platform::Linux) => Frame {
            decorations: false,
            ..NATIVE
        },
    }
}

/// The close light's top-left corner: vertically centred on the title row.
/// The lights' frames are 16 px tall and AppKit keeps them 6 px above the
/// bottom of their container (tao makes that container `16 + y` tall), so
/// their middle is at `y + 2`.
fn traffic_lights() -> (f64, f64) {
    (TRAFFIC_LIGHTS_X, MAC_TITLE_BAR_HEIGHT / 2.0 - 2.0)
}

/// Puts `frame` into a main window's config before it is built.
pub fn configure(config: &mut WindowConfig, frame: Frame) {
    config.decorations = frame.decorations;
    config.shadow = frame.shadow;
    if frame.overlay_title_bar {
        config.title_bar_style = TitleBarStyle::Overlay;
        config.hidden_title = true;
    }
    config.traffic_light_position = frame.traffic_lights.map(|(x, y)| LogicalPosition { x, y });
}

/// What a page needs to know about the title bar: what the main windows
/// have now, and whether a change of the setting applies at once.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeInfo {
    pub chrome: WindowChrome,
    pub live: bool,
}

/// The title bar of this run's main windows.
#[derive(Debug, Default)]
pub struct ChromeState(Mutex<WindowChrome>);

impl ChromeState {
    pub fn get(&self) -> WindowChrome {
        *self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn set(&self, chrome: WindowChrome) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = chrome;
    }

    pub fn info(&self) -> ChromeInfo {
        ChromeInfo {
            chrome: self.get(),
            live: Platform::CURRENT.live_switch(),
        }
    }

    /// Takes `wanted` when open windows should switch to it ([`switch_to`]),
    /// in one step: of two callers at once, one switches.
    fn take_switch(&self, platform: Platform, wanted: WindowChrome) -> Option<WindowChrome> {
        let mut applied = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let next = switch_to(platform, *applied, wanted)?;
        *applied = next;
        Some(next)
    }
}

/// The script that hands a new main window's page its title bar.
pub fn init_script(info: ChromeInfo) -> String {
    let json = serde_json::to_string(&info).unwrap_or_else(|_| "null".into());
    format!("window.{CHROME_GLOBAL} = {json};")
}

/// The title bar open windows should switch to after the setting became
/// `wanted`, if they should switch at all.
pub(crate) fn switch_to(
    platform: Platform,
    applied: WindowChrome,
    wanted: WindowChrome,
) -> Option<WindowChrome> {
    (platform.live_switch() && applied != wanted).then_some(wanted)
}

/// Follows the setting: when it changes and the OS allows, every main window
/// switches title bars now (the next ones are built that way too) and the
/// pages hear [`WINDOW_CHROME_EVENT`].
pub fn watch_settings<R: Runtime>(app: AppHandle<R>) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let mut rx = core.events().subscribe();
    tauri::async_runtime::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            match rx.recv().await {
                Ok(CoreEvent::SettingsChanged) | Err(RecvError::Lagged(_)) => {
                    sync(&app, &core).await;
                }
                Ok(_) => {}
                Err(RecvError::Closed) => break,
            }
        }
    });
}

/// Brings the main windows in line with the saved setting (see
/// [`watch_settings`]).
pub async fn sync<R: Runtime>(app: &AppHandle<R>, core: &Core) {
    let wanted = match core.settings().await {
        Ok(s) => s.window_chrome,
        Err(e) => {
            tracing::warn!(error = %e, "cannot read the title bar setting");
            return;
        }
    };
    let state = app.state::<ChromeState>();
    let Some(chrome) = state.take_switch(Platform::CURRENT, wanted) else {
        return;
    };
    let frame = frame(Platform::CURRENT, chrome);
    for (label, window) in app.webview_windows() {
        // Settings follow the main windows' title bar.
        if !crate::main_windows::is_main_label(&label) && label != "settings" {
            continue;
        }
        if let Err(e) = window.set_decorations(frame.decorations) {
            tracing::warn!(window = %label, error = %e, "cannot switch the title bar");
        }
        let _ = window.set_shadow(frame.shadow);
    }
    tracing::info!(?chrome, "main windows switched title bars");
    if let Err(e) = app.emit(WINDOW_CHROME_EVENT, state.info()) {
        tracing::warn!(error = %e, "cannot announce the title bar");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use WindowChrome::{Integrated, Native};

    #[test]
    fn native_is_the_window_as_it_always_was() {
        for p in [Platform::MacOs, Platform::Windows, Platform::Linux] {
            assert_eq!(
                frame(p, Native),
                Frame {
                    decorations: true,
                    overlay_title_bar: false,
                    traffic_lights: None,
                    shadow: true,
                },
                "{p:?}"
            );
        }
        // …and leaves the config as tauri.conf.json has it.
        let mut config = WindowConfig::default();
        let before = format!("{config:?}");
        configure(&mut config, frame(Platform::MacOs, Native));
        assert_eq!(format!("{config:?}"), before);
    }

    #[test]
    fn integrated_per_os() {
        // macOS: native lights over a transparent title bar, centred on 44 px.
        let mac = frame(Platform::MacOs, Integrated);
        assert!(mac.decorations && mac.overlay_title_bar && mac.shadow);
        assert_eq!(mac.traffic_lights, Some((14.0, 20.0)));
        // Windows: our own buttons, the shadow (and its resize area) kept.
        let win = frame(Platform::Windows, Integrated);
        assert!(!win.decorations && !win.overlay_title_bar && win.shadow);
        assert_eq!(win.traffic_lights, None);
        // Linux: our own buttons.
        let linux = frame(Platform::Linux, Integrated);
        assert!(!linux.decorations && !linux.overlay_title_bar);
        assert_eq!(linux.traffic_lights, None);
    }

    #[test]
    fn the_config_gets_the_frame() {
        let mut config = WindowConfig::default();
        configure(&mut config, frame(Platform::MacOs, Integrated));
        assert!(config.decorations);
        assert_eq!(config.title_bar_style, TitleBarStyle::Overlay);
        assert!(config.hidden_title);
        let lights = config.traffic_light_position.as_ref().unwrap();
        assert_eq!((lights.x, lights.y), (14.0, 20.0));

        let mut config = WindowConfig::default();
        configure(&mut config, frame(Platform::Windows, Integrated));
        assert!(!config.decorations);
        assert!(config.shadow);
        assert_eq!(config.title_bar_style, TitleBarStyle::Visible);
        assert!(!config.hidden_title);
        assert!(config.traffic_light_position.is_none());
    }

    #[test]
    fn only_windows_and_linux_switch_live() {
        assert!(!Platform::MacOs.live_switch());
        assert!(Platform::Windows.live_switch());
        assert!(Platform::Linux.live_switch());
        assert_eq!(
            switch_to(Platform::Windows, Integrated, Native),
            Some(Native)
        );
        assert_eq!(
            switch_to(Platform::Linux, Native, Integrated),
            Some(Integrated)
        );
        assert_eq!(
            switch_to(Platform::Linux, Native, Native),
            None,
            "nothing to do"
        );
        // macOS: the run keeps its title bar; the next start has the new one.
        assert_eq!(switch_to(Platform::MacOs, Integrated, Native), None);
        // The state switches once per change.
        let state = ChromeState::default();
        assert_eq!(state.take_switch(Platform::Linux, Native), Some(Native));
        assert_eq!(state.take_switch(Platform::Linux, Native), None);
        assert_eq!(state.take_switch(Platform::MacOs, Integrated), None);
        assert_eq!(state.get(), Native);
    }

    #[test]
    fn the_page_gets_its_title_bar_before_its_first_frame() {
        let script = init_script(ChromeInfo {
            chrome: Integrated,
            live: true,
        });
        assert_eq!(
            script,
            r#"window.__JAFARI_TERMINAL_WINDOW_CHROME__ = {"chrome":"integrated","live":true};"#
        );
        let state = ChromeState::default();
        assert_eq!(state.get(), Integrated, "the owner's default");
        state.set(Native);
        assert_eq!(
            state.info(),
            ChromeInfo {
                chrome: Native,
                live: Platform::CURRENT.live_switch(),
            }
        );
    }
}
