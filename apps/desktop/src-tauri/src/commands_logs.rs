//! IPC commands of the Log Viewer (ТЗ §12): source discovery and live
//! streams. Frames go over a Tauri Channel as JSON bytes; the UI
//! acknowledges them with `stream_ack` (credit flow control, ADR-0007).

use std::sync::Arc;

use jafari_core::bench::FrameSink;
use jafari_core::remote::logs::{LogQuery, LogSources};
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::{Core, CoreError, ErrorPayload};
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

/// Frames as raw bytes: they reach JS as an `ArrayBuffer`.
struct StreamChannel(Channel<InvokeResponseBody>);

impl FrameSink for StreamChannel {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn logs_sources(core: CoreState<'_>, session_id: String) -> CmdResult<LogSources> {
    core.log_sources(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn logs_journal_units(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<String>> {
    core.log_journal_units(&session_id, sudo).await.map_err(err)
}

/// Starts a stream; returns its id (for `stream_ack` and `logs_stream_stop`).
#[tauri::command]
pub async fn logs_stream_start(
    core: CoreState<'_>,
    session_id: String,
    query: LogQuery,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<String> {
    let core: Arc<Core> = Arc::clone(&core);
    core.log_stream_start(&session_id, query, Box::new(StreamChannel(on_frame)))
        .await
        .map_err(err)
}

/// Stops a stream; `false` when it had already ended.
#[tauri::command]
pub fn logs_stream_stop(core: CoreState<'_>, stream_id: String) -> bool {
    core.log_stream_stop(&stream_id)
}

/// Saves what the viewer shows to a file the user picked in the save dialog.
#[tauri::command]
pub async fn logs_export(core: CoreState<'_>, path: String, text: String) -> CmdResult<()> {
    core.log_export(std::path::PathBuf::from(path), text)
        .await
        .map_err(err)
}
