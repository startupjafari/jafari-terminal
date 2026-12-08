//! Certificate Manager IPC (ТЗ §14, ADR-0026). Typed parameters only: the
//! core builds every command from the registry; passwords arrive here,
//! become `SecretString`s in the core and go to the server on stdin.

use std::sync::Arc;

use jafari_core::remote::certs::{
    self, CertFile, ConvertRequest, CryptoEnvironment, KeyMatch, Keystore, KeystoreType, TlsReport,
    VerifyReport,
};
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::{Core, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: jafari_core::CoreError) -> ErrorPayload {
    e.payload()
}

#[tauri::command]
pub async fn cert_scan(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<certs::parse::CertScan> {
    core.cert_scan(&session_id, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cert_inspect(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<CertFile> {
    core.cert_inspect(&session_id, &path, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cert_keystore(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    kind: KeystoreType,
    password: Option<String>,
    sudo: Option<SudoChoice>,
) -> CmdResult<Keystore> {
    core.cert_keystore(&session_id, &path, kind, password, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cert_verify(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    ca_file: Option<String>,
    sudo: Option<SudoChoice>,
) -> CmdResult<VerifyReport> {
    core.cert_verify(&session_id, &path, ca_file, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cert_tls(
    core: CoreState<'_>,
    session_id: String,
    host: String,
    port: u16,
    server_name: Option<String>,
) -> CmdResult<TlsReport> {
    core.cert_tls(&session_id, &host, port, server_name)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cert_key_match(
    core: CoreState<'_>,
    session_id: String,
    cert_path: String,
    key_path: String,
    password: Option<String>,
    sudo: Option<SudoChoice>,
) -> CmdResult<KeyMatch> {
    core.cert_key_match(
        &session_id,
        &cert_path,
        &key_path,
        password,
        sudo.unwrap_or_default(),
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn cert_env(core: CoreState<'_>, session_id: String) -> CmdResult<CryptoEnvironment> {
    core.cert_env(&session_id).await.map_err(err)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cert_convert(
    core: CoreState<'_>,
    session_id: String,
    request: ConvertRequest,
    password: Option<String>,
    key_password: Option<String>,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.cert_convert(
        &session_id,
        request,
        password,
        key_password,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cert_keystore_import(
    core: CoreState<'_>,
    session_id: String,
    keystore: String,
    alias: String,
    cert_path: String,
    password: Option<String>,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.cert_keystore_import(
        &session_id,
        &keystore,
        &alias,
        &cert_path,
        password,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn cert_keystore_delete(
    core: CoreState<'_>,
    session_id: String,
    keystore: String,
    alias: String,
    password: Option<String>,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.cert_keystore_delete(
        &session_id,
        &keystore,
        &alias,
        password,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub fn cert_check_hostname(
    core: CoreState<'_>,
    pem: String,
    host: String,
) -> CmdResult<certs::x509::HostnameCheck> {
    core.cert_check_hostname(&pem, &host).map_err(err)
}

/// Certificates (never keys) to a file the user picked in a save dialog.
#[tauri::command]
pub async fn cert_export_local(
    core: CoreState<'_>,
    pem: String,
    der: bool,
    path: String,
) -> CmdResult<()> {
    core.cert_export_local(pem, der, path.into())
        .await
        .map_err(err)
}
