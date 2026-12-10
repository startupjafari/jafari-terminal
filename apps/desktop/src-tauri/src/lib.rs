//! Jafari Terminal Desktop — Tauri 2 shell around `jafari-core`.

#![forbid(unsafe_code)]

use std::sync::Arc;

use jafari_core::{Core, CoreEvent, Paths, logging};
use tauri::{AppHandle, Emitter, Listener, Manager, Runtime};

pub mod chrome;
mod command_names;
pub mod commands;
// ── st3a: Docker + Log Viewer ──
pub mod commands_docker;
pub mod commands_logs;
// ── end st3a ──
// ── st3b: services, processes, storage, archives ──
pub mod commands_system;
// ── end st3b ──
// ── st4a: net/http ──
pub mod commands_net;
// ── end st4a ──
// ── st4b: certificates, firewall, tunnels ──
pub mod commands_certs;
pub mod commands_firewall;
// ── end st4b ──
// ── st5: sysadmin ──
pub mod commands_sysadmin;
// ── end st5 ──
// ── st6a: kubernetes ──
mod commands_k8s;
// ── end st6a ──
// ── st6b: git/db ──
pub mod commands_db;
pub mod commands_git;
// ── end st6b ──
// ── s7a: links between modules ──
pub mod commands_links;
// ── end s7a ──
// ── s7c: automation (runbooks) ──
pub mod commands_automation;
// ── end s7c ──
pub mod commands_team;
pub mod commands_update;
pub mod main_windows;
pub mod tray;
pub mod window;

pub use command_names::COMMANDS;
use window::CloseGuard;

/// Name of the Tauri event carrying [`jafari_core::CoreEvent`]s to the UI.
pub const CORE_EVENT: &str = "jafari-terminal://core-event";

macro_rules! jafari_terminal_commands {
    ($($name:ident),* $(,)?) => {
        /// Names actually registered, for the contract test.
        #[cfg(test)]
        pub(crate) const REGISTERED: &[&str] = &[$(stringify!($name)),*];

        fn invoke_handler<R: Runtime>()
        -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$(commands::$name),*]
        }
    };
}

jafari_terminal_commands![
    app_info,
    settings_get,
    settings_save,
    groups_list,
    group_create,
    group_update,
    group_delete,
    groups_reorder,
    ipc_ping,
    ipc_benchmark,
    stream_ack,
    shells_list,
    sessions_list,
    session_open_local,
    session_attach,
    session_write,
    session_resize,
    session_close,
    ui_log,
    profiles_list,
    profile_create,
    profile_update,
    profile_delete,
    profile_forget_password,
    known_hosts_list,
    known_host_delete,
    known_host_trust,
    known_hosts_import,
    secrets_status,
    vault_create,
    vault_unlock,
    vault_lock,
    session_open_ssh,
    session_reconnect,
    workspaces_list,
    workspace_save,
    workspace_open,
    workspace_delete,
    workspace_autosave_put,
    workspace_autosave_get,
    profile_set_favorite,
    sftp_open,
    sftp_reopen,
    sftp_close,
    sftp_list,
    sftp_mkdir,
    sftp_rename,
    sftp_remove,
    sftp_chmod,
    local_home,
    local_list,
    local_mkdir,
    local_rename,
    local_remove,
    local_chmod,
    transfer_upload,
    transfer_download,
    transfers_list,
    transfer_cancel,
    transfer_retry,
    transfer_resolve,
    transfers_clear,
    files_search,
    files_cancel,
    files_compare,
    files_sync,
    files_chmod_recursive,
    files_read_text,
    files_write_text,
    files_create_file,
    files_copy,
    files_move,
    tunnels_list,
    tunnel_statuses,
    tunnel_create,
    tunnel_update,
    tunnel_delete,
    tunnel_start,
    tunnel_stop,
    tunnel_check_port,
    snippets_list,
    snippet_create,
    snippet_update,
    snippet_delete,
    snippets_export,
    snippets_import,
    command_assess,
    session_broadcast,
    session_set_logging,
    session_logs,
    session_log_export,
    session_log_delete,
    history_list,
    history_clear,
    app_take_startup_workspace,
    profile_probe,
    diagnostic_report,
    diagnostic_report_export,
    app_open_window,
    app_new_window,
    app_take_window_payload,
    app_window_sessions,
    app_tab_detach,
    app_session_adopt,
    app_send_tab,
    app_main_windows,
    app_quit,
    system_accent,
    app_window_chrome,
    window_controls,
    session_host_probe,
    profiles_import_ssh_config,
    server_capabilities,
    server_metrics,
    server_inventory,
    operations_list,
    operation_cancel,
    audit_list,
    // ── st3a: Docker + Log Viewer ──
    docker_info,
    docker_containers,
    docker_stats,
    docker_images,
    docker_volumes,
    docker_networks,
    docker_disk_usage,
    docker_inspect,
    docker_container_env,
    docker_container_ls,
    docker_container_cat,
    docker_volume_ls,
    docker_container_action,
    docker_image_action,
    docker_volume_action,
    docker_network_action,
    docker_compose_projects,
    docker_compose_services,
    docker_compose_config,
    docker_compose_action,
    docker_cleanup_plan,
    docker_prune,
    docker_open_terminal,
    logs_sources,
    logs_journal_units,
    logs_stream_start,
    logs_stream_stop,
    logs_export,
    // ── end st3a ──
    // ── st3b: services, processes, storage, archives ──
    services_list,
    service_detail,
    service_action,
    services_daemon_reload,
    processes_list,
    process_detail,
    process_signal,
    process_renice,
    storage_overview,
    storage_usage,
    storage_scan,
    storage_docker,
    storage_remove_files,
    archive_list,
    archive_create,
    archive_extract,
    // ── end st3b ──
    // ── st4a: net/http ──
    net_overview,
    net_traffic,
    net_ports,
    net_diagnose,
    net_diag_history,
    net_diag_history_clear,
    http_send,
    http_history,
    http_history_delete,
    http_saved,
    http_save,
    http_saved_delete,
    http_import_curl,
    http_export_curl,
    // ── end st4a ──
    // ── st4b: certificates, firewall ──
    cert_scan,
    cert_inspect,
    cert_keystore,
    cert_verify,
    cert_tls,
    cert_key_match,
    cert_env,
    cert_convert,
    cert_keystore_import,
    cert_keystore_delete,
    cert_check_hostname,
    cert_export_local,
    firewall_overview,
    firewall_rules,
    firewall_review,
    firewall_apply,
    firewall_confirm,
    firewall_rollback,
    firewall_probe_ssh,
    firewall_export_local,
    // ── end st4b ──
    // ── st5: sysadmin (users/permissions, scheduler, packages) ──
    users_overview,
    users_action,
    users_keys,
    users_keys_change,
    users_perms,
    users_perms_change,
    sched_overview,
    sched_cron_check,
    sched_cron_edit,
    sched_cron_run,
    sched_timer_action,
    sched_calendar,
    pkg_overview,
    pkg_search,
    pkg_details,
    pkg_repos,
    pkg_history,
    pkg_plan,
    pkg_change,
    pkg_refresh,
    // ── end st5 ──
    // ── st6a: kubernetes ──
    k8s_overview,
    k8s_list,
    k8s_top,
    k8s_describe,
    k8s_manifest,
    k8s_logs,
    k8s_rollout_history,
    k8s_scale,
    k8s_rollout_restart,
    k8s_rollout_undo,
    k8s_delete,
    k8s_secret_reveal,
    k8s_exec,
    k8s_port_forward,
    k8s_diff,
    k8s_replace,
    // ── end st6a ──
    // ── st6b: git/db ──
    git_discover,
    git_repo_add,
    git_repo_remove,
    git_overview,
    git_log,
    git_diff,
    git_files,
    git_commit,
    git_sync,
    git_checkout,
    git_branch_create,
    git_branch_delete,
    git_stash_push,
    git_stash,
    ci_settings,
    ci_config_save,
    ci_config_delete,
    ci_pipelines,
    ci_jobs,
    ci_log,
    db_connections,
    db_connection_save,
    db_connection_delete,
    db_ping,
    db_schema,
    db_table,
    db_browse,
    db_query,
    db_activity,
    db_diagnostics,
    db_redis_keys,
    db_redis_key,
    db_history,
    db_history_clear,
    // ── end st6b ──
    // ── s7a: links between modules ──
    server_terminal_cd,
    // ── end s7a ──
    // ── s7c: automation (runbooks) ──
    automation_catalog,
    automation_runbooks,
    automation_runbook_save,
    automation_runbook_delete,
    automation_plan,
    automation_plan_discard,
    automation_start,
    automation_cancel,
    automation_runs,
    automation_runs_clear,
    // ── end s7c ──
    update_check,
    update_install,
    update_open_releases,
    // ── teams ──
    team_status,
    team_login_start,
    team_login_open_browser,
    team_login_wait,
    team_login_cancel,
    team_logout,
    team_servers,
    team_refresh,
    team_renew_certificate,
    team_connect,
    team_access_requestable,
    team_access_requests,
    team_access_request,
    team_access_cancel,
    team_access_inbox,
    team_access_decide,
    team_access_granted,
    team_access_end_grant,
    team_prepare_plan,
    team_prepare_apply,
    team_open_admin,
    // ── end teams ──
];

/// A workspace for the UI to open as soon as it listens: `--workspace <id>`
/// at launch (`jafari workspace open` when the Desktop was not running), or
/// an open request (CLI, second launch) that came before the UI was up.
#[derive(Debug, Default)]
pub struct StartupWorkspace(std::sync::Mutex<StartupSlot>);

#[derive(Debug, Default)]
struct StartupSlot {
    id: Option<String>,
    /// The UI took the slot: it hears core events from then on.
    taken: bool,
}

impl StartupWorkspace {
    /// Keeps `id` for the UI if it has not taken the slot yet; `false` means
    /// it is listening already — deliver the request as an event.
    pub fn hold(&self, id: &str) -> bool {
        let mut slot = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if slot.taken {
            return false;
        }
        slot.id = Some(id.to_owned());
        true
    }

    /// What the UI should open now, once; later requests arrive as events.
    pub fn take(&self) -> Option<String> {
        let mut slot = self.0.lock().unwrap_or_else(|p| p.into_inner());
        slot.taken = true;
        slot.id.take()
    }

    /// A new main window is being built (background mode, `tray.rs`): hold
    /// requests again until its page takes the slot.
    pub(crate) fn rearm(&self) {
        let mut slot = self.0.lock().unwrap_or_else(|p| p.into_inner());
        slot.taken = false;
    }
}

/// The CLI control channel (ADR-0010); dropped (socket and token removed)
/// when the app exits.
#[derive(Debug, Default)]
struct Control(std::sync::Mutex<Option<jafari_core::control::ControlServer>>);

/// `--workspace <id>` from the command line, if any.
pub fn startup_workspace_arg(args: impl IntoIterator<Item = String>) -> Option<String> {
    let mut it = args.into_iter();
    while let Some(a) = it.next() {
        if a == "--workspace" {
            return it.next().filter(|id| !id.is_empty() && id.len() <= 64);
        }
        if let Some(id) = a.strip_prefix("--workspace=") {
            return Some(id.to_owned()).filter(|id| !id.is_empty() && id.len() <= 64);
        }
    }
    None
}

/// Another launch of the app (single-instance plugin; `args[0]` is the
/// program): focus this window, and for `--workspace <id>` open it here,
/// exactly as `jafari workspace open` asks over the control channel.
pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, args: Vec<String>) {
    bring_to_front(app);
    if let Some(id) = startup_workspace_arg(args.into_iter().skip(1)) {
        tracing::info!(%id, "second launch asked for a workspace");
        app.state::<Arc<Core>>()
            .events()
            .publish(CoreEvent::WorkspaceOpenRequested { id });
    }
}

/// Adds the core, the IPC handler and the event bridge to a builder.
pub fn build<R: Runtime>(builder: tauri::Builder<R>, core: Arc<Core>) -> tauri::Builder<R> {
    builder
        .manage(core)
        .manage(StartupWorkspace::default())
        .manage(Control::default())
        .manage(CloseGuard::default())
        .manage(tray::Background::default())
        .manage(main_windows::MainWindows::default())
        // The title bar of this run's main windows (ADR-0019); `run()` reads
        // the setting before the first one is built.
        .manage(chrome::ChromeState::default())
        .manage(commands_update::PendingUpdate::default())
        // Closing a main window (`main`, `main-2`…) with live sessions asks
        // first; a window that is not the last one ends its own sessions.
        // Settings and Diagnostics close without asking and go with the last
        // main window (main_windows.rs).
        .on_window_event(|w, event| {
            if !main_windows::is_main_label(w.label()) {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => window::guard_close(w, api),
                tauri::WindowEvent::Destroyed => main_windows::on_destroyed(w),
                tauri::WindowEvent::Focused(true) => main_windows::on_focused(w),
                _ => {}
            }
        })
        .setup(|app| {
            forward_core_events(app.handle().clone());
            chrome::watch_settings(app.handle().clone());
            tray::setup(app.handle());
            let handle = app.handle().clone();
            app.listen(window::CLOSE_ACK_EVENT, move |event| {
                let label = CloseGuard::ack_label(event.payload());
                handle.state::<CloseGuard>().ack(label.as_deref());
            });
            let core = app.state::<Arc<Core>>().inner().clone();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match jafari_core::control::ControlServer::start(core).await {
                    Ok(server) => {
                        *handle
                            .state::<Control>()
                            .0
                            .lock()
                            .unwrap_or_else(|p| p.into_inner()) = Some(server);
                    }
                    Err(e) => tracing::warn!(error = %e, "CLI control channel unavailable"),
                }
            });
            // Tunnels the user marked "start with the app".
            let core = app.state::<Arc<Core>>().inner().clone();
            tauri::async_runtime::spawn(async move { core.tunnels().autostart().await });
            // ── s7d: engine housekeeping (closed sessions, reconnects) ──
            let core = app.state::<Arc<Core>>().inner().clone();
            tauri::async_runtime::spawn(core.housekeeping());
            // ── end s7d ──
            // Team mode: certificate renewal, catalog sync, event delivery.
            // Idle (and silent on the network) in personal mode.
            let core = app.state::<Arc<Core>>().inner().clone();
            tauri::async_runtime::spawn(async move { core.team().start_background() });
            Ok(())
        })
        .invoke_handler(invoke_handler())
}

/// Relays core events to the WebView as Tauri events.
fn forward_core_events<R: Runtime>(app: AppHandle<R>) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let mut rx = core.events().subscribe();
    tauri::async_runtime::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            match rx.recv().await {
                Ok(event) => {
                    if let CoreEvent::WorkspaceOpenRequested { id } = &event {
                        bring_to_front(&app);
                        // Too early for the UI: it takes the request on start.
                        if app.state::<StartupWorkspace>().hold(id) {
                            continue;
                        }
                    }
                    if let Err(e) = app.emit(CORE_EVENT, &event) {
                        tracing::warn!(error = %e, "cannot emit core event");
                    }
                }
                Err(RecvError::Lagged(n)) => tracing::warn!(missed = n, "UI event relay lagged"),
                Err(RecvError::Closed) => break,
            }
        }
    });
}

/// The main window from `tauri.conf.json` (`create: false` there). In
/// Portable Mode its WebView storage lives next to the data, not in the OS
/// profile (threat model T23; [`window::WebviewDataDir`] is managed before).
/// Built hidden, so the window-state plugin can put it back where it was
/// before it is shown ([`window::show_restored`]). «Новое окно» builds the
/// others through the same function (`main_windows::build_main_window`).
fn main_window<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    main_windows::build_main_window(
        app.handle(),
        main_windows::MAIN_LABEL,
        None,
        main_windows::Placement::Restored,
        None,
    )
    .map(drop)
}

/// The primary main window (`main_windows.rs`) comes forward: a second
/// launch, `jafari workspace open`.
fn bring_to_front<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = main_windows::primary_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        // Background mode closed the last window: open one again.
        tray::show_main(app);
    }
}

pub fn run() {
    let paths = match Paths::detect() {
        Ok(p) => p,
        Err(e) => fatal(&format!("cannot determine data directories: {e}")),
    };
    if let Err(e) = paths.ensure() {
        fatal(&e.to_string());
    }
    let _log = match logging::init(&paths.log_dir) {
        Ok(g) => Some(g),
        Err(e) => {
            eprintln!("logging disabled: {e}");
            None
        }
    };
    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        "Jafari Terminal starting"
    );
    let webview_dir = paths.webview_dir();
    let portable = paths.portable;
    let window_state = window::window_state_plugin(&paths);
    let core = match Core::open(paths) {
        Ok(c) => c,
        Err(e) => fatal(&format!("cannot open the database: {e}")),
    };
    // single-instance goes first: a second launch only focuses this window
    // (and passes on `--workspace`).
    let mut shell =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            on_second_instance(app, args)
        }));
    if let Some(plugin) = window_state {
        shell = shell.plugin(plugin);
    }
    let shell = shell
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init());
    let app = match build(shell, core.clone()).build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(e) => fatal(&format!("cannot start the window: {e}")),
    };
    // The window-state plugin creates the OS config directory whenever it
    // saves, even with its file elsewhere: in Portable Mode a directory this
    // run made is removed again on exit (T23).
    let stray_config_dir = app
        .path()
        .app_config_dir()
        .ok()
        .filter(|dir| portable && !dir.exists());
    // Settings and Diagnostics open later with the same WebView storage.
    app.manage(window::WebviewDataDir(webview_dir));
    app.manage(commands_update::UpdaterReady);
    // Every main window of this run gets the title bar the settings ask for
    // now (Windows and Linux follow later changes live, chrome.rs).
    match tauri::async_runtime::block_on(core.settings()) {
        Ok(s) => app.state::<chrome::ChromeState>().set(s.window_chrome),
        Err(e) => tracing::warn!(error = %e, "cannot read the title bar setting"),
    }
    if let Err(e) = main_window(&app) {
        fatal(&format!("cannot open the window: {e}"));
    }
    if let Some(id) = startup_workspace_arg(std::env::args().skip(1)) {
        app.state::<StartupWorkspace>().hold(&id);
    }
    app.run(move |_app, event| {
        // Background mode: the last window gone, the Dock icon clicked.
        tray::on_run_event(_app, &event);
        if let tauri::RunEvent::Exit = event {
            drop(
                _app.state::<Control>()
                    .0
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .take(),
            );
            // Close every terminal properly (ADR-0004) before the process ends.
            tauri::async_runtime::block_on(shutdown_core(&core));
            tracing::info!("Jafari Terminal stopped");
            // Plugins handle `Exit` before this callback: the state is saved.
            if let Some(dir) = &stray_config_dir {
                // Only an empty directory is removed; anything else stays.
                let _ = std::fs::remove_dir(dir);
            }
        }
    });
}

/// Stops transfers and tunnels and closes every session properly
/// (ADR-0004): on exit, and before an update installs (ADR-0036). A second
/// call finds nothing left to close.
pub(crate) async fn shutdown_core(core: &Core) {
    core.files().shutdown();
    core.tunnels().stop_all().await;
    let reports = core.sessions().shutdown().await;
    let unconfirmed = reports.iter().filter(|r| !r.confirmed).count();
    tracing::info!(sessions = reports.len(), unconfirmed, "sessions closed");
}

fn fatal(msg: &str) -> ! {
    tracing::error!("{msg}");
    eprintln!("Jafari Terminal: {msg}");
    std::process::exit(1);
}

#[cfg(test)]
mod tests;
