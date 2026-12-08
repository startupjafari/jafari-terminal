//! IPC commands of the links between server sections (ТЗ §32, ADR-0030).

use std::sync::Arc;

use jafari_core::{Core, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

/// Types `cd -- '<dir>'` into the tab's own shell («Терминал здесь»).
#[tauri::command]
pub async fn server_terminal_cd(
    core: CoreState<'_>,
    session_id: String,
    path: String,
) -> CmdResult<()> {
    core.terminal_cd(&session_id, &path)
        .await
        .map_err(|e| e.payload())
}
