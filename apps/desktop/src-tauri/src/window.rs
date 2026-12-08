//! Window hygiene: where windows open (window-state plugin + an on-screen
//! check), what happens when the user closes the main one with sessions
//! still live, and the auxiliary windows (Settings, Diagnostics).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use jafari_core::{Paths, SessionState};
use serde::Deserialize;
use tauri::plugin::TauriPlugin;
use tauri::webview::Color;
use tauri::{
    AppHandle, CloseRequestApi, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    Runtime, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_window_state::StateFlags;

/// Asks a main window's UI to confirm closing it while sessions are live;
/// payload `{ "sessions": n, "label": window }`. Must match `app/closeGuard.ts`.
pub const CLOSE_REQUESTED_EVENT: &str = "jafari-terminal://close-requested";
/// The UI got [`CLOSE_REQUESTED_EVENT`] and will answer (it is not hung).
pub const CLOSE_ACK_EVENT: &str = "jafari-terminal://close-ack";

/// The window-state plugin's file, kept with our data rather than in the OS
/// config directory: Portable Mode leaves nothing in the OS profile (T23).
pub const WINDOW_STATE_FILE: &str = "window-state.json";

/// What the plugin restores: size, position (and with it the monitor) and
/// maximized. Visibility is ours ([`show_restored`]), decorations follow the
/// config, and the app never starts in fullscreen.
const WINDOW_STATE: StateFlags = StateFlags::SIZE
    .union(StateFlags::POSITION)
    .union(StateFlags::MAXIMIZED);

/// The plugin, saving to `<data_dir>/window-state.json`. It joins the file
/// name onto the OS config directory; an absolute path replaces that
/// directory (`Path::join`). `None` when that is impossible in Portable Mode
/// (a non-UTF-8 path): no saved state beats a file in the OS profile.
///
/// Only `main` is tracked: other main windows open next to the window they
/// came from (`main_windows.rs`), and a saved spot would put a second window
/// on top of the first.
pub fn window_state_plugin<R: Runtime>(paths: &Paths) -> Option<TauriPlugin<R>> {
    let builder = tauri_plugin_window_state::Builder::default()
        .with_state_flags(WINDOW_STATE)
        .with_filter(|label| !crate::main_windows::is_extra_main(label));
    let file = std::path::absolute(paths.data_dir.join(WINDOW_STATE_FILE)).ok();
    match file.as_deref().and_then(Path::to_str) {
        Some(f) => Some(builder.with_filename(f).build()),
        None if paths.portable => None,
        None => Some(builder.build()),
    }
}

/// Shows a window built hidden (the main one, Settings, Diagnostics): the
/// window-state plugin restores it synchronously while it is created (its
/// `on_window_ready` hook runs on the main thread inside `build()`), so it
/// appears in place, without a jump.
pub fn show_restored<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    if let Err(e) = keep_on_screen(window) {
        tracing::warn!(error = %e, "cannot check the window placement");
    }
    window.show()?;
    let _ = window.set_focus();
    Ok(())
}

/// The plugin skips a saved position only when no corner of the window is on
/// a monitor. That still allows a title bar above the screen (a monitor that
/// was above is gone) or a window larger than the monitor it now opens on (a
/// 4K layout on a laptop): fixed here.
fn keep_on_screen<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    // Maximized is placed by the OS on the nearest monitor.
    if window.is_maximized()? || window.is_fullscreen()? {
        return Ok(());
    }
    let rect = |p: PhysicalPosition<i32>, s: PhysicalSize<u32>| Rect {
        x: p.x,
        y: p.y,
        w: s.width,
        h: s.height,
    };
    let screen = |m: &tauri::Monitor| Screen {
        work: rect(m.work_area().position, m.work_area().size),
        full: rect(*m.position(), *m.size()),
    };
    let outer = window.outer_size()?;
    let current = rect(window.outer_position()?, outer);
    let screens: Vec<Screen> = window.available_monitors()?.iter().map(screen).collect();
    let primary = window.primary_monitor()?.as_ref().map(screen);
    let Some(fix) = placement_fix(current, &screens, primary) else {
        return Ok(());
    };
    tracing::info!(?current, ?fix, "window was off screen or too large; moved");
    // `set_size` takes the inner size: keep the frame out of the target.
    let inner = window.inner_size()?;
    let frame_w = outer.width.saturating_sub(inner.width);
    let frame_h = outer.height.saturating_sub(inner.height);
    window.set_size(PhysicalSize::new(
        fix.w.saturating_sub(frame_w),
        fix.h.saturating_sub(frame_h),
    ))?;
    window.set_position(PhysicalPosition::new(fix.x, fix.y))?;
    Ok(())
}

/// A rectangle in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// A monitor: its work area (without task bar, dock, menu bar) and its full
/// rectangle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Screen {
    pub work: Rect,
    pub full: Rect,
}

/// The strip at the top of the window that must lie on a work area for the
/// window to be draggable: this much height (half of it is enough)…
const GRIP_HEIGHT: i64 = 32;
/// …and this much width.
const GRIP_WIDTH: i64 = 100;
/// A window "fits" a monitor up to this much larger: Windows counts its
/// invisible resize borders in the outer size.
const FIT_SLACK: i64 = 64;

/// Where to put a restored window so it can be used, or `None` to leave it.
/// Title bar off every work area → centered on the primary monitor; larger
/// than the monitor holding its title bar → shrunk to that work area and
/// centered there. Without monitor information the OS is trusted.
pub(crate) fn placement_fix(
    win: Rect,
    screens: &[Screen],
    primary: Option<Screen>,
) -> Option<Rect> {
    let home = match screens.iter().find(|s| grips(win, s.work)) {
        Some(s) if fits(win, s.full) => return None,
        Some(s) => *s,
        None => primary.or_else(|| screens.first().copied())?,
    };
    let area = home.work;
    let (w, h) = (win.w.min(area.w), win.h.min(area.h));
    let center = |start: i32, room: u32, size: u32| {
        i32::try_from(i64::from(start) + i64::from((room - size) / 2)).unwrap_or(start)
    };
    Some(Rect {
        x: center(area.x, area.w, w),
        y: center(area.y, area.h, h),
        w,
        h,
    })
}

/// Where to put a window so all of it lies on `area` (a work area), or
/// `None` when it already fits: larger than the area → shrunk to it, then
/// moved in so no edge sticks out. Unlike [`placement_fix`] there is no
/// slack: an auxiliary window under the task bar has its buttons out of reach.
pub(crate) fn fit_into(win: Rect, area: Rect) -> Option<Rect> {
    if win.w <= area.w && win.h <= area.h {
        return None;
    }
    let (w, h) = (win.w.min(area.w), win.h.min(area.h));
    let clamp = |pos: i32, start: i32, room: u32, size: u32| {
        let last = i64::from(start) + i64::from(room - size);
        i32::try_from(i64::from(pos).clamp(i64::from(start), last)).unwrap_or(start)
    };
    Some(Rect {
        x: clamp(win.x, area.x, area.w, w),
        y: clamp(win.y, area.y, area.h, h),
        w,
        h,
    })
}

/// An auxiliary window on a screen smaller than its default or minimum size
/// (1024×768 at 125 %, a small laptop at 150 %): its minimum becomes the
/// monitor's work area where that is smaller, and the window itself is
/// shrunk into the work area — its title row and edges stay reachable.
fn fit_to_work_area<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    (min_w, min_h): (f64, f64),
) -> tauri::Result<()> {
    if window.is_maximized()? || window.is_fullscreen()? {
        return Ok(());
    }
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let work = monitor.work_area();
    let area = Rect {
        x: work.position.x,
        y: work.position.y,
        w: work.size.width,
        h: work.size.height,
    };
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let frame_w = outer.width.saturating_sub(inner.width);
    let frame_h = outer.height.saturating_sub(inner.height);
    let scale = monitor.scale_factor().max(1.0);
    let room_w = f64::from(area.w.saturating_sub(frame_w)) / scale;
    let room_h = f64::from(area.h.saturating_sub(frame_h)) / scale;
    if room_w < min_w || room_h < min_h {
        window.set_min_size(Some(LogicalSize::new(min_w.min(room_w), min_h.min(room_h))))?;
    }
    let pos = window.outer_position()?;
    let current = Rect {
        x: pos.x,
        y: pos.y,
        w: outer.width,
        h: outer.height,
    };
    if let Some(fix) = fit_into(current, area) {
        tracing::info!(
            ?current,
            ?fix,
            "auxiliary window larger than the work area; shrunk"
        );
        window.set_size(PhysicalSize::new(
            fix.w.saturating_sub(frame_w),
            fix.h.saturating_sub(frame_h),
        ))?;
        window.set_position(PhysicalPosition::new(fix.x, fix.y))?;
    }
    Ok(())
}

fn grips(win: Rect, area: Rect) -> bool {
    let (x, y, w) = (i64::from(win.x), i64::from(win.y), i64::from(win.w));
    let (ax, ay) = (i64::from(area.x), i64::from(area.y));
    let wide = (x + w).min(ax + i64::from(area.w)) - x.max(ax);
    let tall = (y + GRIP_HEIGHT).min(ay + i64::from(area.h)) - y.max(ay);
    wide >= GRIP_WIDTH.min(w) && tall >= GRIP_HEIGHT / 2
}

fn fits(win: Rect, full: Rect) -> bool {
    i64::from(win.w) <= i64::from(full.w) + FIT_SLACK
        && i64::from(win.h) <= i64::from(full.h) + FIT_SLACK
}

// ---- auxiliary windows --------------------------------------------------

/// Where WebViews keep their storage: the OS profile (`None`), or next to the
/// data in Portable Mode (T23). Every window uses the same directory, so they
/// share one WebView context — and its localStorage (theme cache, last pane).
#[derive(Debug, Default)]
pub struct WebviewDataDir(pub Option<PathBuf>);

/// Asks an open auxiliary window to show a pane; payload: the pane id.
/// Must match `AUX_PANE_EVENT` in `app/auxWindows.ts`.
pub const AUX_PANE_EVENT: &str = "jafari-terminal://aux-pane";

/// Global the page reads on start for the pane asked when the window was
/// created. Must match `app/auxWindows.ts`.
const AUX_PANE_GLOBAL: &str = "__JAFARI_TERMINAL_AUX_PANE__";

/// Light and dark `--background` (styles/index.css): painted before the page.
const BACKGROUND_DARK: Color = Color(0x0f, 0x11, 0x17, 0xff);
const BACKGROUND_LIGHT: Color = Color(0xff, 0xff, 0xff, 0xff);

/// The background a new window paints before its page has the theme.
pub(crate) fn background(dark: bool) -> Color {
    if dark {
        BACKGROUND_DARK
    } else {
        BACKGROUND_LIGHT
    }
}

/// Windows besides the main one; the label is the window's own name. Each
/// has its own capability (`capabilities/<label>.json`) with only the
/// commands its screens call (ADR-0001).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuxWindow {
    Settings,
    Diagnostics,
}

impl AuxWindow {
    pub const ALL: [AuxWindow; 2] = [AuxWindow::Settings, AuxWindow::Diagnostics];

    pub fn label(self) -> &'static str {
        match self {
            Self::Settings => "settings",
            Self::Diagnostics => "diagnostics",
        }
    }

    /// The title until the page sets its own (Settings: the pane on macOS).
    fn title(self) -> &'static str {
        match self {
            Self::Settings => "Настройки",
            Self::Diagnostics => "Диагностика",
        }
    }

    /// Default and minimum inner size, logical pixels (Settings: ТЗ §33). A
    /// screen smaller than either gets both shrunk to its work area
    /// ([`fit_to_work_area`]).
    fn size(self) -> ((f64, f64), (f64, f64)) {
        match self {
            Self::Settings => ((1100.0, 740.0), (800.0, 560.0)),
            Self::Diagnostics => ((720.0, 560.0), (560.0, 420.0)),
        }
    }
}

/// A pane id: lowercase ASCII letters and dashes, as the Settings page names
/// its panes. Anything else is refused before it reaches a script.
pub(crate) fn valid_pane(pane: &str) -> bool {
    (1..=32).contains(&pane.len()) && pane.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

/// Brings an auxiliary window forward, creating it if it is not open; `pane`
/// is shown in Settings (a running window hears [`AUX_PANE_EVENT`], a new one
/// finds it in [`AUX_PANE_GLOBAL`]). `dark` picks the background painted
/// before the page, so the window does not flash the other theme.
///
/// One bundle, one WebView context: the page picks its root by the window
/// label (`main.tsx`), and the window uses the main window's data directory
/// ([`WebviewDataDir`]) — in Portable Mode nothing lands in the OS profile.
/// Closing it is not guarded (only the main window ends sessions).
pub fn open_aux<R: Runtime>(
    app: &AppHandle<R>,
    kind: AuxWindow,
    pane: Option<&str>,
    dark: bool,
) -> tauri::Result<()> {
    let label = kind.label();
    if let Some(w) = app.get_webview_window(label) {
        if let Some(pane) = pane {
            w.emit_to(label, AUX_PANE_EVENT, pane)?;
        }
        let _ = w.unminimize();
        w.show()?;
        let _ = w.set_focus();
        return Ok(());
    }
    let ((width, height), (min_width, min_height)) = kind.size();
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(kind.title())
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .center()
        .background_color(if dark {
            BACKGROUND_DARK
        } else {
            BACKGROUND_LIGHT
        })
        .visible(false);
    // Apple HIG: a settings window has its minimize and zoom buttons dimmed.
    if cfg!(target_os = "macos") && kind == AuxWindow::Settings {
        builder = builder.minimizable(false).maximizable(false);
    }
    // Settings take the main windows' title bar (ADR-0019): integrated by
    // default — the page draws the row and, on Windows and Linux, the window
    // buttons —, the system one when the user chose it.
    if kind == AuxWindow::Settings {
        let info = app
            .try_state::<crate::chrome::ChromeState>()
            .map(|s| s.info())
            .unwrap_or(crate::chrome::ChromeInfo {
                chrome: jafari_core::storage::settings::WindowChrome::Native,
                live: crate::chrome::Platform::CURRENT.live_switch(),
            });
        let frame = crate::chrome::frame(crate::chrome::Platform::CURRENT, info.chrome);
        builder = builder
            .decorations(frame.decorations)
            .shadow(frame.shadow)
            .initialization_script(crate::chrome::init_script(info));
        #[cfg(target_os = "macos")]
        if frame.overlay_title_bar {
            builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            if let Some((x, y)) = frame.traffic_lights {
                builder = builder.traffic_light_position(tauri::LogicalPosition::new(x, y));
            }
        }
    }
    // Windows: owned by the main window (stays above it, goes with it);
    // Linux: transient for it, as GNOME's preferences windows are. macOS
    // would make it a child window that moves with the main one — not there.
    // The mock runtime of the tests has no native window to attach to.
    // With several main windows: the primary one (`main` while it is open).
    #[cfg(not(any(target_os = "macos", test)))]
    if let Some(main) = crate::main_windows::primary_window(app) {
        builder = builder.parent(&main)?;
    }
    if let Some(dir) = app.try_state::<WebviewDataDir>().and_then(|d| d.0.clone()) {
        builder = builder.data_directory(dir);
    }
    if let Some(pane) = pane {
        let literal = serde_json::to_string(pane).map_err(tauri::Error::Json)?;
        builder = builder.initialization_script(format!("window.{AUX_PANE_GLOBAL} = {literal};"));
    }
    let window = builder.build()?;
    if let Err(e) = fit_to_work_area(&window, (min_width, min_height)) {
        tracing::warn!(error = %e, "cannot fit the window to the screen");
    }
    show_restored(&window)
}

/// The last main window is gone: the app is quitting (or going to the
/// background), so the auxiliary windows go too — otherwise a lone Settings
/// window would keep the process alive.
pub fn close_aux_windows<R: Runtime>(app: &AppHandle<R>) {
    for kind in AuxWindow::ALL {
        if let Some(w) = app.get_webview_window(kind.label()) {
            let _ = w.destroy();
        }
    }
}

// ---- close confirmation -------------------------------------------------

/// Closing a main window while sessions are live goes through the UI's
/// confirmation (`app/closeGuard.ts`). Decided here rather than in the
/// WebView so a hung UI never traps the user: a request it does not
/// acknowledge within [`CloseGuard::ACK_TIMEOUT`] lets the next close through.
/// One pending question per window (label).
#[derive(Debug, Default)]
pub struct CloseGuard(Mutex<HashMap<String, Instant>>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CloseDecision {
    /// Nothing to lose, or the UI does not answer: close.
    Close,
    /// Keep the window and ask the UI.
    Ask,
    /// Keep the window: the UI was just asked and has not answered yet.
    Wait,
}

impl CloseGuard {
    pub const ACK_TIMEOUT: Duration = Duration::from_secs(2);

    pub(crate) fn decide(&self, label: &str, live_sessions: usize, now: Instant) -> CloseDecision {
        if live_sessions == 0 {
            return CloseDecision::Close;
        }
        let mut pending = self.0.lock().unwrap_or_else(|p| p.into_inner());
        match pending.get(label).copied() {
            Some(asked) if now.saturating_duration_since(asked) >= Self::ACK_TIMEOUT => {
                tracing::warn!(window = %label, "the UI did not answer the close request; closing");
                pending.remove(label);
                CloseDecision::Close
            }
            Some(_) => CloseDecision::Wait,
            None => {
                pending.insert(label.to_owned(), now);
                CloseDecision::Ask
            }
        }
    }

    /// The window's UI received the request (from [`CLOSE_ACK_EVENT`],
    /// payload `{ "label": … }`); without a label, every window's.
    pub fn ack(&self, label: Option<&str>) {
        let mut pending = self.0.lock().unwrap_or_else(|p| p.into_inner());
        match label {
            Some(label) => {
                pending.remove(label);
            }
            None => pending.clear(),
        }
    }

    /// The label an acknowledgement names (`{ "label": "main-2" }`).
    pub fn ack_label(payload: &str) -> Option<String> {
        let value: serde_json::Value = serde_json::from_str(payload).ok()?;
        value.get("label")?.as_str().map(str::to_owned)
    }
}

/// A session the user would lose by closing: anything not already over.
pub(crate) fn is_live(state: SessionState) -> bool {
    !matches!(
        state,
        SessionState::Disconnected | SessionState::Error | SessionState::Closing
    )
}

/// `CloseRequested` on a main window. Confirmed closes come back as
/// `destroy()`, which does not pass through here. The question counts what
/// this close ends: the window's own sessions, or every live one when it is
/// the last main window (`main_windows::sessions_lost_on_close`).
pub fn guard_close<R: Runtime>(window: &tauri::Window<R>, api: &CloseRequestApi) {
    let live = crate::main_windows::sessions_lost_on_close(window);
    // Background mode (tray.rs): the last main window hides while tunnels
    // run and no session is live; otherwise the usual path below.
    if crate::tray::hide_on_close(window, live) {
        api.prevent_close();
        return;
    }
    let guard = window.state::<CloseGuard>();
    let label = window.label();
    match guard.decide(label, live, Instant::now()) {
        CloseDecision::Close => {}
        CloseDecision::Wait => api.prevent_close(),
        CloseDecision::Ask => {
            let payload = serde_json::json!({ "sessions": live, "label": label });
            match window.emit_to(label, CLOSE_REQUESTED_EVENT, payload) {
                Ok(()) => api.prevent_close(),
                Err(e) => {
                    // Nobody to ask: closing beats a window that cannot close.
                    tracing::warn!(error = %e, "cannot ask the UI before closing");
                    guard.ack(Some(label));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn r(x: i32, y: i32, w: u32, h: u32) -> Rect {
        Rect { x, y, w, h }
    }

    /// 1920×1080 with a 40 px task bar at the bottom, at `x`.
    const fn hd(x: i32) -> Screen {
        Screen {
            work: r(x, 0, 1920, 1040),
            full: r(x, 0, 1920, 1080),
        }
    }

    #[test]
    fn a_visible_window_is_left_alone() {
        let screens = [hd(0)];
        assert_eq!(placement_fix(r(100, 100, 1280, 800), &screens, None), None);
        // Maximized-looking frame (Windows' invisible borders stick out).
        assert_eq!(placement_fix(r(-8, -8, 1936, 1056), &screens, None), None);
        // Mostly off the left edge, but 100 px of title bar are still there.
        assert_eq!(placement_fix(r(-700, 100, 800, 600), &screens, None), None);
        // On a second monitor to the left (negative coordinates).
        let two = [hd(0), hd(-1920)];
        assert_eq!(placement_fix(r(-1500, 100, 800, 600), &two, None), None);
    }

    #[test]
    fn a_lost_window_is_centered_on_the_primary_monitor() {
        // Its monitor is gone: nothing of it is on screen.
        let screens = [hd(0)];
        assert_eq!(
            placement_fix(r(2500, 100, 800, 600), &screens, Some(hd(0))),
            Some(r(560, 220, 800, 600))
        );
        // Bottom corners on screen, title bar above it (a monitor that was
        // above is gone): the plugin restores that, we do not keep it.
        assert_eq!(
            placement_fix(r(100, -500, 800, 600), &screens, None),
            Some(r(560, 220, 800, 600))
        );
        // Only a sliver of the title bar: not enough to grab.
        assert!(placement_fix(r(1880, 100, 800, 600), &screens, None).is_some());
    }

    #[test]
    fn a_window_larger_than_its_monitor_is_shrunk_to_the_work_area() {
        let screens = [hd(0)];
        assert_eq!(
            placement_fix(r(0, 0, 3840, 2100), &screens, None),
            Some(r(0, 0, 1920, 1040))
        );
        // On the second monitor: stays there.
        let two = [hd(0), hd(1920)];
        assert_eq!(
            placement_fix(r(2000, 10, 1900, 1400), &two, None),
            Some(r(1930, 0, 1900, 1040))
        );
    }

    #[test]
    fn an_aux_window_is_fitted_into_the_work_area() {
        let work = r(0, 0, 1366, 728);
        // Fits: left alone (keep_on_screen handles a lost one).
        assert_eq!(fit_into(r(100, 0, 1100, 728), work), None);
        // Taller than the work area (1100×740 over a task bar): shrunk, kept in.
        assert_eq!(
            fit_into(r(133, 14, 1100, 740), work),
            Some(r(133, 0, 1100, 728))
        );
        // Wider and off the right edge: shrunk and moved in.
        assert_eq!(
            fit_into(r(900, 10, 1400, 700), work),
            Some(r(0, 10, 1366, 700))
        );
        // A work area that does not start at 0 (task bar on top, second monitor).
        let top = r(1920, 40, 1024, 728);
        assert_eq!(
            fit_into(r(1900, 0, 1100, 760), top),
            Some(r(1920, 40, 1024, 728))
        );
    }

    #[test]
    fn no_monitor_information_trusts_the_os() {
        assert_eq!(placement_fix(r(-5000, -5000, 800, 600), &[], None), None);
    }

    #[test]
    fn close_asks_once_and_waits_for_the_ui() {
        let g = CloseGuard::default();
        let t0 = Instant::now();
        assert_eq!(
            g.decide("main", 0, t0),
            CloseDecision::Close,
            "nothing to lose"
        );
        assert_eq!(g.decide("main", 2, t0), CloseDecision::Ask);
        // A second click before the UI answered: keep waiting, do not re-ask.
        assert_eq!(
            g.decide("main", 2, t0 + Duration::from_millis(300)),
            CloseDecision::Wait
        );
        // The UI is alive: every close request asks again (dialog stays up).
        g.ack(Some("main"));
        assert_eq!(
            g.decide("main", 2, t0 + Duration::from_secs(5)),
            CloseDecision::Ask
        );
    }

    #[test]
    fn a_hung_ui_cannot_keep_the_window_open() {
        let g = CloseGuard::default();
        let t0 = Instant::now();
        assert_eq!(g.decide("main", 1, t0), CloseDecision::Ask);
        assert_eq!(
            g.decide("main", 1, t0 + CloseGuard::ACK_TIMEOUT),
            CloseDecision::Close
        );
    }

    #[test]
    fn each_window_has_its_own_question() {
        let g = CloseGuard::default();
        let t0 = Instant::now();
        assert_eq!(g.decide("main", 1, t0), CloseDecision::Ask);
        // Another window asked while the first one's question is up.
        assert_eq!(g.decide("main-2", 3, t0), CloseDecision::Ask);
        assert_eq!(g.decide("main-2", 3, t0), CloseDecision::Wait);
        // main-2 answered; main still waits for its UI.
        g.ack(Some("main-2"));
        assert_eq!(g.decide("main-2", 3, t0), CloseDecision::Ask);
        assert_eq!(g.decide("main", 1, t0), CloseDecision::Wait);
        // An acknowledgement without a label clears every window.
        g.ack(None);
        assert_eq!(g.decide("main", 1, t0), CloseDecision::Ask);
        assert_eq!(
            CloseGuard::ack_label(r#"{"label":"main-2"}"#).as_deref(),
            Some("main-2")
        );
        assert_eq!(CloseGuard::ack_label("null"), None);
        assert_eq!(CloseGuard::ack_label(""), None);
    }

    #[test]
    fn finished_sessions_are_not_live() {
        assert!(is_live(SessionState::Connected));
        assert!(is_live(SessionState::Connecting));
        assert!(is_live(SessionState::Reconnecting));
        assert!(!is_live(SessionState::Disconnected));
        assert!(!is_live(SessionState::Error));
        assert!(!is_live(SessionState::Closing));
    }
}
