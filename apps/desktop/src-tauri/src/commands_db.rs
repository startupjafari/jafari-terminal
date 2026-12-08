//! IPC commands of the Database Manager (ТЗ §21): typed parameters in,
//! typed results out; scripts, checks and the safety rules live in
//! `jafari_core::remote::db`.

use jafari_core::remote::db::{
    DbConnection, DbConnectionInput, DbConnections, DbDiagnostics, DbHistoryEntry, DbPing,
    DbQueryResult, DbRedisKey, DbRedisKeys, DbSchema, DbTableInfo, parse::DbResultSet,
};

use crate::commands::{CmdResult, CoreState, err};

#[tauri::command]
pub async fn db_connections(core: CoreState<'_>, session_id: String) -> CmdResult<DbConnections> {
    core.db_connections(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn db_connection_save(
    core: CoreState<'_>,
    session_id: String,
    id: Option<String>,
    input: DbConnectionInput,
) -> CmdResult<DbConnection> {
    core.db_connection_save(&session_id, id, input)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn db_connection_delete(
    core: CoreState<'_>,
    session_id: String,
    id: String,
) -> CmdResult<()> {
    core.db_connection_delete(&session_id, id)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn db_ping(core: CoreState<'_>, session_id: String, id: String) -> CmdResult<DbPing> {
    core.db_ping(&session_id, &id).await.map_err(err)
}

#[tauri::command]
pub async fn db_schema(core: CoreState<'_>, session_id: String, id: String) -> CmdResult<DbSchema> {
    core.db_schema(&session_id, &id).await.map_err(err)
}

#[tauri::command]
pub async fn db_table(
    core: CoreState<'_>,
    session_id: String,
    id: String,
    schema: String,
    table: String,
) -> CmdResult<DbTableInfo> {
    core.db_table(&session_id, &id, &schema, &table)
        .await
        .map_err(err)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn db_browse(
    core: CoreState<'_>,
    session_id: String,
    id: String,
    schema: String,
    table: String,
    filter: String,
    offset: u32,
    limit: u32,
) -> CmdResult<DbResultSet> {
    core.db_browse(&session_id, &id, &schema, &table, &filter, offset, limit)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn db_query(
    core: CoreState<'_>,
    session_id: String,
    id: String,
    text: String,
    max_rows: u32,
    confirmed: bool,
) -> CmdResult<DbQueryResult> {
    core.db_query(&session_id, &id, &text, max_rows, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn db_activity(
    core: CoreState<'_>,
    session_id: String,
    id: String,
) -> CmdResult<DbResultSet> {
    core.db_activity(&session_id, &id).await.map_err(err)
}

#[tauri::command]
pub async fn db_diagnostics(
    core: CoreState<'_>,
    session_id: String,
    id: String,
) -> CmdResult<DbDiagnostics> {
    core.db_diagnostics(&session_id, &id).await.map_err(err)
}

#[tauri::command]
pub async fn db_redis_keys(
    core: CoreState<'_>,
    session_id: String,
    id: String,
    pattern: String,
    limit: u32,
) -> CmdResult<DbRedisKeys> {
    core.db_redis_keys(&session_id, &id, &pattern, limit)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn db_redis_key(
    core: CoreState<'_>,
    session_id: String,
    id: String,
    key: String,
) -> CmdResult<DbRedisKey> {
    core.db_redis_key(&session_id, &id, &key).await.map_err(err)
}

#[tauri::command]
pub async fn db_history(
    core: CoreState<'_>,
    session_id: String,
    id: String,
) -> CmdResult<Vec<DbHistoryEntry>> {
    core.db_history(&session_id, &id).await.map_err(err)
}

#[tauri::command]
pub async fn db_history_clear(
    core: CoreState<'_>,
    session_id: String,
    id: String,
) -> CmdResult<()> {
    core.db_history_clear(&session_id, &id).await.map_err(err)
}
