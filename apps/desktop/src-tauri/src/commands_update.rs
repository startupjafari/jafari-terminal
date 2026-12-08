//! Application updates (ADR-0036) over the Tauri updater: the feed and the
//! public key are in `tauri.conf.json` (`plugins.updater`). The UI asks;
//! nothing downloads or installs without the user saying so.

use std::sync::Mutex;

use jafari_core::CoreError;
use jafari_core::update::{
    AvailableUpdate, InstallKind, RELEASES_PAGE, UpdateCheck, UpdateInstall, UpdateProgress,
    install_mode,
};
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::commands::{CmdResult, CoreState, err};

/// Event carrying [`UpdateProgress`] while an update downloads.
pub const UPDATE_PROGRESS_EVENT: &str = "jafari-terminal://update-progress";

/// Present once `run` has added the updater and opener plugins (the IPC
/// tests build the app without them).
#[derive(Debug)]
pub struct UpdaterReady;

fn ready<R: Runtime>(app: &AppHandle<R>) -> CmdResult<()> {
    app.try_state::<UpdaterReady>().map(|_| ()).ok_or_else(|| {
        err(CoreError::domain(
            "update.unavailable",
            "updates are not available in this build",
        ))
    })
}

/// The update the last check found, kept for `update_install`.
#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Update>>);

impl std::fmt::Debug for PendingUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let version = self
            .0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|u| u.version.clone());
        f.debug_tuple("PendingUpdate").field(&version).finish()
    }
}

fn update_error(e: tauri_plugin_updater::Error) -> CoreError {
    use tauri_plugin_updater::Error as E;
    let code = match &e {
        E::Reqwest(_) | E::Network(_) => "update.network",
        E::ReleaseNotFound | E::TargetNotFound(_) | E::TargetsNotFound(_) => "update.not_published",
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) => "update.bad_signature",
        _ => "update.failed",
    };
    tracing::warn!(error = %e, code, "update failed");
    CoreError::domain(code, e.to_string())
}

fn install_kind() -> InstallKind {
    match bundle_type() {
        Some(BundleType::AppImage) => InstallKind::Package { appimage: true },
        Some(_) if cfg!(debug_assertions) => InstallKind::Unpackaged,
        Some(_) => InstallKind::Package { appimage: false },
        None => InstallKind::Unpackaged,
    }
}

/// Asks the release feed whether a newer version exists.
#[tauri::command]
pub async fn update_check<R: Runtime>(
    app: AppHandle<R>,
    core: CoreState<'_>,
    pending: State<'_, PendingUpdate>,
) -> CmdResult<UpdateCheck> {
    ready(&app)?;
    let portable = core.app_info().await.map_err(err)?.portable;
    let found = app
        .updater()
        .map_err(|e| err(update_error(e)))?
        .check()
        .await
        .map_err(|e| err(update_error(e)))?;
    let current_version = app.package_info().version.to_string();
    let available = found.as_ref().map(|u| AvailableUpdate {
        version: u.version.clone(),
        notes: u.body.clone().filter(|b| !b.trim().is_empty()),
        date: u.date.and_then(|d| {
            d.format(&time::format_description::well_known::Rfc3339)
                .ok()
        }),
        install: install_mode(install_kind(), portable),
    });
    *pending.0.lock().unwrap_or_else(|p| p.into_inner()) = found;
    Ok(UpdateCheck {
        current_version,
        available,
    })
}

/// Downloads the update the last check found, verifies its signature,
/// closes every session properly (ADR-0004) and installs it, then restarts.
/// Windows: the installer takes over and the app exits on its own.
#[tauri::command]
pub async fn update_install<R: Runtime>(
    app: AppHandle<R>,
    core: CoreState<'_>,
    pending: State<'_, PendingUpdate>,
) -> CmdResult<()> {
    ready(&app)?;
    let portable = core.app_info().await.map_err(err)?.portable;
    if install_mode(install_kind(), portable) != UpdateInstall::Automatic {
        return Err(err(CoreError::domain(
            "update.manual",
            "this copy is updated by hand",
        )));
    }
    let update = pending
        .0
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
        .ok_or_else(|| err(CoreError::domain("update.none", "check for updates first")))?;
    let mut downloaded: u64 = 0;
    let progress = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress.emit(UPDATE_PROGRESS_EVENT, UpdateProgress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| err(update_error(e)))?;
    tracing::info!(version = %update.version, "update downloaded and verified; installing");
    crate::shutdown_core(&core).await;
    update.install(bytes).map_err(|e| err(update_error(e)))?;
    app.request_restart();
    Ok(())
}

/// Opens the releases page in the browser, for a copy that is updated by hand.
#[tauri::command]
pub fn update_open_releases<R: Runtime>(app: AppHandle<R>) -> CmdResult<()> {
    ready(&app)?;
    app.opener()
        .open_url(RELEASES_PAGE, None::<&str>)
        .map_err(|e| err(CoreError::domain("update.open_failed", e.to_string())))
}
