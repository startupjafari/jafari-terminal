//! Phase 3 routes: gateways, per-server gateway settings, session
//! authorisation for gateways, recordings (proto `gateway.rs`).

use axum::Json;
use axum::Router;
use axum::body::{Body as HttpBody, Bytes};
use axum::extract::{FromRequestParts, Path, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use jafari_team_ca::{
    CaSigner, MAX_TTL_SECS, MIN_CLAMPED_TTL_SECS, UserCertRequest, issue_host_certificate,
    issue_user_certificate_with_limits,
};
use jafari_team_proto::gateway::{
    CHAIN_HEADER, Gateway, GatewayConfig, GatewayEndpoint, GatewayEnrollRequest,
    GatewayEnrollResponse, GatewayHeartbeat, GatewayHeartbeatReply, GatewayInput, GatewayRoute,
    GatewaySession, GatewaySessionEnd, GatewaySessionEvent, GatewaySessionGrant,
    GatewaySessionQuery, GatewaySessionRequest, GatewaySessionStatus, GatewaySettings,
    GatewayTarget, GatewayTicket, GatewayTicketRequest, MAX_CHUNK_BYTES, MAX_DENIED_EVENTS,
    RECORDING_CONTENT_TYPE, RecordingChunkAck, ServerAccess, ServerGatewayInfo,
    ServerGatewaySettings, TICKET_PREFIX, TICKET_TTL_SECS, TerminateRequest, routes as g,
};
use jafari_team_proto::phase3_client::{
    GatewayRefusal, MAX_REFUSAL_RECORDS_PER_WINDOW, MAX_REFUSALS_PER_HEARTBEAT, REFUSAL_WINDOW_SECS,
};
use jafari_team_proto::{DeviceStatus, EnrollmentToken, OsUser, Page};
use serde_json::json;

use super::auth::{IP_WINDOW_SECS, throttle_check, window_hit};
use super::{Auth, Body, ClientIp, Qs, bearer};
use crate::audit::{self, AuditDraft};
use crate::domain::{
    self, HANDOFF_CLIENT, HOST_CERT_RENEW_BEFORE_SECS, HOST_CERT_TTL_SECS, WEB_CLIENT, new_id,
};
use crate::error::{ApiErr, ApiResult};
use crate::gateway::{
    self as gw, GATEWAY_ENROLL_PREFIX, GATEWAY_ENROLL_TTL_SECS, GATEWAY_TOKEN_PREFIX, GatewayRow,
    KIND_GATEWAY, KIND_GATEWAY_ENROLL, KIND_GATEWAY_TICKET, KIND_GATEWAY_TOKEN,
    KIND_SERVER_GATEWAY, MIN_SESSION_SECS, SESSION_CERT_TTL_SECS, TicketRefusal, TicketRow,
    TicketUse, TokenRow,
};
use crate::http::admin::clean_text;
use crate::http::member::grant_for;
use crate::model::{CertificateRow, MemberRow, ServerRow};
use crate::policy::{self, Cidr};
use crate::records;
use crate::store::Tx;
use crate::store::gateway::{ChunkRow, GwSessionFilter, GwSessionRow};
use crate::{AppState, ca, crypto};

/// Connection tickets one member may ask for per window
/// (`IP_WINDOW_SECS`, ten minutes): every connection and reconnect through
/// a gateway takes one.
const TICKETS_PER_WINDOW: i64 = 120;
/// Unused tickets one session may hold at once; the oldest go first.
const OPEN_TICKETS_PER_SESSION: usize = 10;
const SESSION_PAGE_DEFAULT: u32 = 50;
const SESSION_PAGE_MAX: u32 = 200;
const MAX_GATEWAYS: usize = 100;
/// Chunks read from the store per step of a download.
const DOWNLOAD_BATCH: i64 = 16;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(g::ADMIN_GATEWAYS, get(gateways).post(gateway_create))
        .route(
            g::ADMIN_GATEWAY,
            get(gateway_get)
                .put(gateway_update)
                .patch(gateway_update)
                .delete(gateway_delete),
        )
        .route(g::ADMIN_GATEWAY_ENROLL, post(gateway_enroll_token))
        .route(
            g::ADMIN_GATEWAY_SETTINGS,
            get(settings_get).put(settings_put),
        )
        .route(
            g::ADMIN_SERVER_GATEWAY,
            get(server_gateway_get).put(server_gateway_put),
        )
        .route(
            g::ADMIN_SERVER_HOST_CERTIFICATE,
            post(server_host_certificate),
        )
        .route(g::ADMIN_GATEWAY_SESSIONS, get(sessions_list))
        .route(g::ADMIN_GATEWAY_SESSION, get(session_get))
        .route(g::ADMIN_GATEWAY_SESSION_TERMINATE, post(session_terminate))
        .route(g::ADMIN_RECORDINGS, get(recordings_list))
        .route(g::ADMIN_RECORDING, get(recording_get))
        .route(g::ADMIN_RECORDING_CAST, get(recording_cast))
        .route(g::GATEWAY_ROUTES, get(member_routes))
        .route(g::MY_GATEWAY_TICKETS, post(ticket_issue))
        .route(g::GATEWAY_ENROLL, post(enroll))
        .route(g::GATEWAY_CONFIG, get(config))
        .route(g::GATEWAY_SESSIONS, post(authorize))
        .route(g::GATEWAY_SESSION_CHUNK, put(chunk))
        .route(g::GATEWAY_SESSION_END, post(end))
        .route(g::GATEWAY_HEARTBEAT, post(heartbeat))
        .route(g::GATEWAY_SESSION_EVENTS, post(session_event))
}

// ───────────────────────── gateway authentication ─────────────────────────

/// A gateway, by its bearer token.
#[derive(Clone, Debug)]
pub struct GatewayAuth {
    pub gateway_id: String,
    pub token_hash: String,
}

impl FromRequestParts<AppState> for GatewayAuth {
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiErr> {
        let token = bearer(&parts.headers)
            .filter(|t| t.starts_with(GATEWAY_TOKEN_PREFIX))
            .ok_or_else(ApiErr::unauthorized)?;
        let token_hash = crypto::token_hash(token);
        let mut tx = state.store.begin().await?;
        let id = records::get::<TokenRow>(tx.as_mut(), KIND_GATEWAY_TOKEN, &token_hash)
            .await?
            .ok_or_else(ApiErr::unauthorized)?
            .gateway_id;
        let row = gateway_row(tx.as_mut(), &id).await?;
        if row.token_hash.as_deref() != Some(token_hash.as_str()) {
            return Err(ApiErr::unauthorized());
        }
        Ok(Self {
            gateway_id: id,
            token_hash,
        })
    }
}

async fn gateway_row(tx: &mut dyn Tx, id: &str) -> ApiResult<GatewayRow> {
    records::get(tx, KIND_GATEWAY, id)
        .await?
        .ok_or_else(|| ApiErr::not_found("gateway"))
}

/// The authenticated gateway's row, under its lock.
async fn this_gateway(tx: &mut dyn Tx, auth: &GatewayAuth) -> ApiResult<GatewayRow> {
    let row = records::get::<GatewayRow>(tx, KIND_GATEWAY, &auth.gateway_id)
        .await?
        .ok_or_else(ApiErr::unauthorized)?;
    if row.token_hash.as_deref() != Some(auth.token_hash.as_str()) {
        return Err(ApiErr::unauthorized());
    }
    Ok(row)
}

async fn put_gateway(tx: &mut dyn Tx, row: &GatewayRow) -> ApiResult<()> {
    Ok(records::put(tx, KIND_GATEWAY, &row.id, row, row.created_at).await?)
}

// ───────────────────────── admin: gateways ─────────────────────────

fn gateway_out(row: &GatewayRow, live: u32) -> Gateway {
    Gateway {
        id: row.id.clone(),
        name: row.name.clone(),
        address: row.address.clone(),
        egress_addresses: row.egress_addresses.clone(),
        enrolled: row.token_hash.is_some(),
        host_certificate: row.host_certificate.is_some(),
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        version: row.version.clone(),
        live_sessions: live,
    }
}

async fn gateway_with_count(tx: &mut dyn Tx, row: &GatewayRow) -> ApiResult<Gateway> {
    let live = gw::live_sessions(tx, &row.id).await?.len();
    Ok(gateway_out(row, u32::try_from(live).unwrap_or(u32::MAX)))
}

struct CheckedGateway {
    name: String,
    address: String,
    egress: Vec<String>,
}

fn check_gateway(input: &GatewayInput) -> ApiResult<CheckedGateway> {
    let name = clean_text(&input.name, 64, "the gateway name")?;
    let address = input.address.trim().to_owned();
    if gw::split_address(&address).is_none() {
        return Err(ApiErr::invalid(
            "the address must be host[:port] (a DNS name or an IP address)",
        ));
    }
    if input.egress_addresses.is_empty() || input.egress_addresses.len() > 32 {
        return Err(ApiErr::invalid(
            "give 1–32 egress addresses: the addresses the gateway connects to servers from",
        ));
    }
    let mut egress = Vec::new();
    for a in &input.egress_addresses {
        let net = Cidr::parse(a)
            .ok_or_else(|| ApiErr::invalid("an egress address is not an IP address or CIDR"))?;
        let text = net.to_string();
        if !egress.contains(&text) {
            egress.push(text);
        }
    }
    Ok(CheckedGateway {
        name,
        address,
        egress,
    })
}

/// `GET /api/v1/admin/gateways[?page=…]`: the whole list, or a page of it
/// (`GatewayListQuery` documents the filter, sort columns and tags).
pub async fn gateways(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::GatewayListQuery>,
    Qs(p): Qs<jafari_team_proto::listing::ListParams>,
) -> ApiResult<super::listing::Listed<Gateway>> {
    use super::listing::{Key, Lister, listed, opt};

    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let rows = records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY).await?;
    let mut out = Vec::new();
    for row in &rows {
        out.push(gateway_with_count(tx.as_mut(), row).await?);
    }
    let live: u64 = out.iter().map(|g| u64::from(g.live_sessions)).sum();
    let lister = Lister::new()
        .filter(move |g: &Gateway| f.id.as_deref().is_none_or(|id| g.id == id))
        .search(|g| {
            let mut texts = vec![g.name.clone(), g.address.clone(), opt(g.version.as_deref())];
            texts.extend(g.egress_addresses.iter().cloned());
            texts
        })
        .sort("name", |g| Key::text(&g.name))
        .sort("state", move |g| Key::num(gateway_health(g, now) as i64))
        .sort("seen", |g| Key::opt_num(g.last_seen_at))
        .sort("live", |g| Key::num(g.live_sessions))
        .tags(move |g, t| {
            t.add_if(g.enrolled, "enrolled");
            t.add(match gateway_health(g, now) {
                GatewayHealth::Online => "online",
                GatewayHealth::Stale => "stale",
                GatewayHealth::NoHostCertificate | GatewayHealth::NotEnrolled => "setup",
            });
        })
        .count("live", live);
    listed(out, &p, lister)
}

/// A gateway polls every 5 s; two minutes of silence is worth a look
/// (`GATEWAY_STALE_SECS` of the admin, apps/team-admin/src/lib/gateway.ts).
const GATEWAY_STALE_SECS: i64 = 120;

/// A gateway's state as the admin shows it (`gatewayHealth` of
/// apps/team-admin/src/lib/gateway.ts); the order is the `state` sort.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GatewayHealth {
    Online = 0,
    NoHostCertificate = 1,
    Stale = 2,
    NotEnrolled = 3,
}

fn gateway_health(g: &Gateway, now: i64) -> GatewayHealth {
    if !g.enrolled {
        GatewayHealth::NotEnrolled
    } else if g
        .last_seen_at
        .is_none_or(|seen| now - seen > GATEWAY_STALE_SECS)
    {
        GatewayHealth::Stale
    } else if !g.host_certificate {
        GatewayHealth::NoHostCertificate
    } else {
        GatewayHealth::Online
    }
}

pub async fn gateway_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Gateway>> {
    auth.audit_reader()?;
    let mut tx = state.store.begin().await?;
    let row = gateway_row(tx.as_mut(), &id).await?;
    Ok(Json(gateway_with_count(tx.as_mut(), &row).await?))
}

pub async fn gateway_create(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<GatewayInput>,
) -> ApiResult<Json<Gateway>> {
    auth.admin()?;
    let checked = check_gateway(&input)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let existing = records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY).await?;
    if existing.iter().any(|r| r.name == checked.name) {
        return Err(ApiErr::conflict("a gateway with this name exists"));
    }
    if existing.len() >= MAX_GATEWAYS {
        return Err(ApiErr::conflict("too many gateways"));
    }
    let row = GatewayRow {
        id: new_id(),
        name: checked.name,
        address: checked.address,
        egress_addresses: checked.egress,
        created_at: now,
        token_hash: None,
        host_public_key: None,
        host_certificate: None,
        host_cert_expires_at: None,
        last_seen_at: None,
        version: None,
        hostname: None,
        refusal_window_start: 0,
        refusal_records: 0,
        refusal_suppressed: 0,
    };
    put_gateway(tx.as_mut(), &row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.create")
            .details(json!({
                "gatewayId": row.id,
                "name": row.name,
                "address": row.address,
                "egressAddresses": row.egress_addresses,
            }))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(gateway_out(&row, 0)))
}

pub async fn gateway_update(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(input): Body<GatewayInput>,
) -> ApiResult<Json<Gateway>> {
    auth.admin()?;
    let checked = check_gateway(&input)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut row = gateway_row(tx.as_mut(), &id).await?;
    if records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY)
        .await?
        .iter()
        .any(|r| r.id != id && r.name == checked.name)
    {
        return Err(ApiErr::conflict("a gateway with this name exists"));
    }
    let renamed_host = gw::split_address(&checked.address).map(|a| a.0) != Some(row.host());
    row.name = checked.name;
    row.address = checked.address;
    row.egress_addresses = checked.egress;
    if renamed_host {
        // The host certificate names the old host: sign one for the new.
        sign_gateway_host_cert(&state, tx.as_mut(), &mut space, &mut row, now).await?;
        tx.space_update(&space).await?;
    }
    put_gateway(tx.as_mut(), &row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.update")
            .details(json!({
                "gatewayId": row.id,
                "name": row.name,
                "address": row.address,
                "egressAddresses": row.egress_addresses,
            }))
            .by(&auth.member),
    )
    .await?;
    let out = gateway_with_count(tx.as_mut(), &row).await?;
    tx.commit().await?;
    Ok(Json(out))
}

pub async fn gateway_delete(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = gateway_row(tx.as_mut(), &id).await?;
    if let Some(hash) = &row.token_hash {
        tx.record_delete(KIND_GATEWAY_TOKEN, hash).await?;
    }
    tx.record_delete(KIND_GATEWAY, &id).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.delete")
            .details(json!({"gatewayId": row.id, "name": row.name}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

const INSTALL_COMMAND: &str = "sudo jafari-team-gateway enroll --server {server} --token-file \
/dev/stdin <<'JAFARI_TEAM_GATEWAY_TOKEN' && sudo systemctl enable --now jafari-team-gateway\n\
{token}\nJAFARI_TEAM_GATEWAY_TOKEN";

pub async fn gateway_enroll_token(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<EnrollmentToken>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = gateway_row(tx.as_mut(), &id).await?;
    let token = crypto::random_token(GATEWAY_ENROLL_PREFIX)?;
    let expires_at = now + GATEWAY_ENROLL_TTL_SECS;
    records::put(
        tx.as_mut(),
        KIND_GATEWAY_ENROLL,
        &crypto::token_hash(&token),
        &TokenRow {
            gateway_id: row.id.clone(),
            expires_at: Some(expires_at),
        },
        now,
    )
    .await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.enroll_token.create")
            .details(json!({
                "gatewayId": row.id,
                "name": row.name,
                "expiresAt": expires_at,
                "reEnrolment": row.token_hash.is_some(),
            }))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(EnrollmentToken {
        install_command: INSTALL_COMMAND
            .replace("{server}", &state.config.public_url)
            .replace("{token}", &token),
        token,
        expires_at,
    }))
}

// ───────────────────────── admin: settings ─────────────────────────

pub async fn settings_get(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<GatewaySettings>> {
    auth.audit_reader()?;
    let mut tx = state.store.begin().await?;
    Ok(Json(gw::settings(tx.as_mut()).await?))
}

pub async fn settings_put(
    State(state): State<AppState>,
    auth: Auth,
    Body(s): Body<GatewaySettings>,
) -> ApiResult<Json<GatewaySettings>> {
    auth.owner()?;
    if !(1..=3650).contains(&s.retention_days) {
        return Err(ApiErr::invalid("retentionDays must be 1–3650"));
    }
    if !(1 << 20..=4 << 30).contains(&s.max_recording_bytes) {
        return Err(ApiErr::invalid("maxRecordingBytes must be 1 MiB – 4 GiB"));
    }
    if !(300..=86_400).contains(&s.max_session_secs) {
        return Err(ApiErr::invalid("maxSessionSecs must be 300–86400"));
    }
    if s.idle_timeout_secs != 0 && !(60..=86_400).contains(&s.idle_timeout_secs) {
        return Err(ApiErr::invalid("idleTimeoutSecs must be 0 or 60–86400"));
    }
    if !(10..=600).contains(&s.unreachable_grace_secs) {
        return Err(ApiErr::invalid("unreachableGraceSecs must be 10–600"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let before = gw::settings(tx.as_mut()).await?;
    gw::settings_put(tx.as_mut(), &s).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.settings.update")
            .details(json!({"before": before, "after": s}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(s))
}

async fn server_info(tx: &mut dyn Tx, server: &ServerRow) -> ApiResult<ServerGatewayInfo> {
    let settings = gw::server_settings(tx, &server.id).await?;
    Ok(ServerGatewayInfo {
        server_id: server.id.clone(),
        principals: server
            .os_users
            .iter()
            .map(|u| OsUser {
                user: u.user.clone(),
                principals: vec![gw::principal(&server.id, &u.user)],
            })
            .collect(),
        usernames: server
            .os_users
            .iter()
            .map(|u| gw::username(&u.user, server))
            .collect(),
        agent: server.agent_token_hash.is_some(),
        settings,
    })
}

pub async fn server_gateway_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<ServerGatewayInfo>> {
    auth.audit_reader()?;
    let mut tx = state.store.begin().await?;
    let server = tx
        .servers()
        .await?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| ApiErr::not_found("server"))?;
    Ok(Json(server_info(tx.as_mut(), &server).await?))
}

pub async fn server_gateway_put(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(input): Body<ServerGatewaySettings>,
) -> ApiResult<Json<ServerGatewayInfo>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut server = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    let before = gw::server_settings(tx.as_mut(), &id).await?;
    records::put(tx.as_mut(), KIND_SERVER_GATEWAY, &id, &input, now).await?;
    if before.access != input.access {
        // The agent rewrites the principals files for the new mode.
        server.config_version = domain::next_config_version(&mut space);
        tx.server_update(&server).await?;
        tx.space_update(&space).await?;
    }
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("server.gateway.update")
            .target_server(&server)
            .details(json!({"before": before, "after": input}))
            .by(&auth.member),
    )
    .await?;
    let info = server_info(tx.as_mut(), &server).await?;
    tx.commit().await?;
    Ok(Json(info))
}

pub async fn server_host_certificate(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<jafari_team_proto::gateway::HostCertificateRequest>,
) -> ApiResult<Json<jafari_team_proto::gateway::HostCertificateIssued>> {
    auth.admin()?;
    let (_, host_key, fingerprint) = ca::parse_ed25519(&req.host_public_key)
        .map_err(|e| ApiErr::invalid(format!("host key: {e}")))?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut server = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    if server.agent_token_hash.is_some() {
        return Err(ApiErr::conflict(
            "this server has an agent: it registers its host key and renews its certificate itself",
        ));
    }
    let serial = space.next_serial;
    server.host_public_key = Some(host_key);
    domain::issue_host_cert(&state, tx.as_mut(), &mut space, &mut server, now).await?;
    tx.server_update(&server).await?;
    tx.space_update(&space).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("server.host_certificate.sign")
            .target_server(&server)
            .details(json!({"hostKey": fingerprint, "serial": serial, "agentless": true}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(jafari_team_proto::gateway::HostCertificateIssued {
        certificate: server.host_certificate.unwrap_or_default(),
        serial: serial as u64,
        valid_before: now + HOST_CERT_TTL_SECS,
    }))
}

// ───────────────────────── admin: sessions and recordings ─────────────────────────

fn session_out(r: &GwSessionRow, gateway_name: &str) -> GatewaySession {
    GatewaySession {
        id: r.id.clone(),
        gateway_id: r.gateway_id.clone(),
        gateway_name: gateway_name.to_owned(),
        member_id: r.member_id.clone(),
        member_login: r.member_login.clone(),
        device_id: r.device_id.clone(),
        device_name: r.device_name.clone(),
        server_id: r.server_id.clone(),
        server_name: r.server_name.clone(),
        environment: r.environment,
        os_user: r.os_user.clone(),
        client_address: r.client_address.clone(),
        user_cert_serial: r.user_cert_serial as u64,
        session_cert_serial: r.session_cert_serial as u64,
        started_at: r.started_at,
        deadline: r.deadline,
        ended_at: r.ended_at,
        status: r.status,
        end_reason: r.end_reason.clone(),
        recorded: r.recorded,
        record_input: r.record_input,
        recording_bytes: r.bytes as u64,
        recording_chunks: r.chunks as u64,
        recording_sha256: r.sha256.clone(),
        recording_purged: r.purged_at.is_some(),
        terminate_requested: r.terminate_requested.is_some(),
    }
}

async fn gateway_name(tx: &mut dyn Tx, id: &str) -> ApiResult<String> {
    Ok(records::get::<GatewayRow>(tx, KIND_GATEWAY, id)
        .await?
        .map_or_else(String::new, |g| g.name))
}

/// The sessions list, also the recordings list (`recorded_only`). Newest
/// first by cursor (`next`), or with `?page=` a numbered
/// `Paged<GatewaySession>` cut by the store (`LIMIT`/`OFFSET` and a count over
/// the same filters): the list grows without bound and is never loaded whole.
/// Sort: `started` (newest first by default, `dir=asc` for oldest first). No
/// free-text search (`q` is ignored). Counts: `live` (live sessions of the
/// whole list); `unfiltered` is the whole list (recorded ones for recordings).
async fn list(
    state: &AppState,
    q: GatewaySessionQuery,
    p: jafari_team_proto::listing::ListParams,
    recorded_only: bool,
) -> ApiResult<Response> {
    use super::listing::Window;
    use jafari_team_proto::listing::SortDir;

    let before = match q.cursor.as_deref().filter(|c| !c.is_empty()) {
        Some(c) => {
            let (at, id) = c
                .split_once('_')
                .and_then(|(at, id)| Some((at.parse::<i64>().ok()?, id.to_owned())))
                .ok_or_else(|| ApiErr::invalid("the cursor is not one this server issued"))?;
            Some((at, id))
        }
        None => None,
    };
    // What every row of this list is, whatever the caller filters.
    let base = GwSessionFilter {
        recorded: recorded_only.then_some(true),
        ..GwSessionFilter::default()
    };
    let mut filter = GwSessionFilter {
        member_id: q.member_id.filter(|s| !s.is_empty()),
        server_id: q.server_id.filter(|s| !s.is_empty()),
        gateway_id: q.gateway_id.filter(|s| !s.is_empty()),
        status: q.status,
        recorded: if recorded_only {
            Some(true)
        } else {
            q.recorded
        },
        from: q.from,
        to: q.to,
        before,
        ..GwSessionFilter::default()
    };
    let mut tx = state.store.begin().await?;
    let gateways = records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY).await?;
    let name_of = |id: &str| {
        gateways
            .iter()
            .find(|g| g.id == id)
            .map_or_else(String::new, |g| g.name.clone())
    };
    let out = |rows: &[GwSessionRow]| -> Vec<GatewaySession> {
        rows.iter()
            .map(|r| session_out(r, &name_of(&r.gateway_id)))
            .collect()
    };

    if p.page.is_some() {
        let sort = p.sort.as_deref().filter(|s| !s.is_empty());
        if let Some(column) = sort.filter(|c| *c != "started") {
            return Err(ApiErr::invalid(format!(
                "this list cannot be sorted by {column}"
            )));
        }
        let total = tx.gw_sessions_count(&filter).await?;
        let unfiltered = if filter == base {
            total
        } else {
            tx.gw_sessions_count(&base).await?
        };
        let live = tx
            .gw_sessions_count(&GwSessionFilter {
                status: Some(GatewaySessionStatus::Live),
                ..base.clone()
            })
            .await?;
        let window = Window::new(&p, total);
        (filter.limit, filter.offset) = window.sql();
        // `dir` alone works too; a sort column without it is ascending, as everywhere.
        filter.ascending = p.dir.map_or(sort.is_some(), |d| d == SortDir::Asc);
        let rows = tx.gw_sessions(&filter).await?;
        let counts = [("live".to_owned(), live)].into_iter().collect();
        let page = window.paged(out(&rows), total, unfiltered, counts);
        return Ok(Json(page).into_response());
    }

    let limit = i64::from(
        q.limit
            .unwrap_or(SESSION_PAGE_DEFAULT)
            .clamp(1, SESSION_PAGE_MAX),
    );
    // One more than asked tells whether another page exists.
    filter.limit = limit + 1;
    let mut rows = tx.gw_sessions(&filter).await?;
    let next = if rows.len() as i64 > limit {
        rows.truncate(limit as usize);
        rows.last().map(|r| format!("{}_{}", r.started_at, r.id))
    } else {
        None
    };
    Ok(Json(Page {
        items: out(&rows),
        next,
    })
    .into_response())
}

pub async fn sessions_list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<GatewaySessionQuery>,
    Qs(p): Qs<jafari_team_proto::listing::ListParams>,
) -> ApiResult<Response> {
    auth.audit_reader()?;
    list(&state, q, p, false).await
}

pub async fn recordings_list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<GatewaySessionQuery>,
    Qs(p): Qs<jafari_team_proto::listing::ListParams>,
) -> ApiResult<Response> {
    auth.audit_reader()?;
    list(&state, q, p, true).await
}

async fn one_session(state: &AppState, id: &str, recorded_only: bool) -> ApiResult<GatewaySession> {
    let mut tx = state.store.begin().await?;
    let row = tx
        .gw_session_get(id)
        .await?
        .filter(|r| r.recorded || !recorded_only)
        .ok_or_else(|| {
            ApiErr::not_found(if recorded_only {
                "recording"
            } else {
                "session"
            })
        })?;
    let name = gateway_name(tx.as_mut(), &row.gateway_id).await?;
    Ok(session_out(&row, &name))
}

pub async fn session_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<GatewaySession>> {
    auth.audit_reader()?;
    Ok(Json(one_session(&state, &id, false).await?))
}

pub async fn recording_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<GatewaySession>> {
    auth.audit_reader()?;
    Ok(Json(one_session(&state, &id, true).await?))
}

pub async fn session_terminate(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<TerminateRequest>,
) -> ApiResult<Json<GatewaySession>> {
    auth.admin()?;
    let reason = req
        .reason
        .chars()
        .filter(|c| !c.is_control())
        .take(500)
        .collect::<String>();
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut row = tx
        .gw_session_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("session"))?;
    if row.status != GatewaySessionStatus::Live {
        return Err(ApiErr::conflict("the session has ended already"));
    }
    row.terminate_requested = Some(reason.clone());
    tx.gw_session_put(&row).await?;
    let mut draft = AuditDraft::server("gateway.session.terminate_requested")
        .device(&row.device_id)
        .details(json!({"sessionId": row.id, "reason": reason}))
        .by(&auth.member);
    draft.member_id = Some(row.member_id.clone());
    draft.member_login = Some(row.member_login.clone());
    draft.server_id = Some(row.server_id.clone());
    draft.server_name = Some(row.server_name.clone());
    draft.environment = Some(row.environment);
    audit::append(tx.as_mut(), now, draft).await?;
    let name = gateway_name(tx.as_mut(), &row.gateway_id).await?;
    tx.commit().await?;
    Ok(Json(session_out(&row, &name)))
}

/// `GET …/recordings/{id}/cast`: the whole asciicast, streamed in batches of
/// chunks, each checked against the stored chain before it is sent.
pub async fn recording_cast(
    State(state): State<AppState>,
    auth: Auth,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = tx
        .gw_session_get(&id)
        .await?
        .filter(|r| r.recorded && r.purged_at.is_none())
        .ok_or_else(|| ApiErr::not_found("recording"))?;
    // The download is on record before the first byte leaves.
    let mut draft = AuditDraft::server("recording.download")
        .device(&row.device_id)
        .details(json!({
            "sessionId": row.id,
            "ip": ip,
            "live": row.status == GatewaySessionStatus::Live,
            "recordingBytes": row.bytes,
            "recordingSha256": row.sha256,
        }))
        .by(&auth.member);
    draft.member_id = Some(row.member_id.clone());
    draft.member_login = Some(row.member_login.clone());
    draft.server_id = Some(row.server_id.clone());
    draft.server_name = Some(row.server_name.clone());
    draft.environment = Some(row.environment);
    audit::append(tx.as_mut(), now, draft).await?;
    tx.commit().await?;

    struct Cursor {
        state: AppState,
        id: String,
        after: i64,
        chain: String,
    }
    let start = Cursor {
        state: state.clone(),
        chain: gw::chain_seed(&row.id),
        id: row.id.clone(),
        after: 0,
    };
    let stream = futures_util::stream::unfold(Some(start), |cursor| async move {
        let mut c = cursor?;
        let batch: Result<Vec<ChunkRow>, String> = async {
            let mut tx = c.state.store.begin().await.map_err(|e| e.to_string())?;
            tx.gw_chunks(&c.id, c.after, DOWNLOAD_BATCH)
                .await
                .map_err(|e| e.to_string())
        }
        .await;
        let batch = match batch {
            Ok(b) => b,
            Err(e) => return Some((Err(std::io::Error::other(e)), None)),
        };
        if batch.is_empty() {
            return None;
        }
        let mut out = Vec::new();
        for chunk in batch {
            c.chain = gw::chain_next(&c.chain, &chunk.data);
            if chunk.seq != c.after + 1 || chunk.chain != c.chain {
                tracing::error!(session = %c.id, seq = chunk.seq, "stored recording does not match its chain");
                return Some((Err(std::io::Error::other("recording chain broken")), None));
            }
            c.after = chunk.seq;
            out.extend_from_slice(&chunk.data);
        }
        Some((Ok::<Bytes, std::io::Error>(Bytes::from(out)), Some(c)))
    });
    let mut response = HttpBody::from_stream(stream).into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(RECORDING_CONTENT_TYPE),
    );
    if let Ok(v) =
        HeaderValue::from_str(&format!("attachment; filename=\"session-{}.cast\"", row.id))
    {
        h.insert(header::CONTENT_DISPOSITION, v);
    }
    Ok(response)
}

// ───────────────────────── member ─────────────────────────

pub async fn member_routes(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<Vec<GatewayRoute>>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let Ok(grant) = grant_for(tx.as_mut(), &auth.member, now).await? else {
        return Ok(Json(Vec::new()));
    };
    let gateways: Vec<GatewayEndpoint> = records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY)
        .await?
        .into_iter()
        .filter(|g| g.token_hash.is_some())
        .map(|g| GatewayEndpoint {
            id: g.id,
            name: g.name,
            address: g.address,
        })
        .collect();
    let mut out = Vec::new();
    for server in tx.servers().await? {
        let settings = gw::server_settings(tx.as_mut(), &server.id).await?;
        if settings.access == ServerAccess::Direct {
            continue;
        }
        let os_users = policy::reachable_os_users(&server.os_users, &grant.principals);
        if os_users.is_empty() {
            continue;
        }
        out.push(GatewayRoute {
            usernames: os_users.iter().map(|u| gw::username(u, &server)).collect(),
            server_id: server.id,
            server_name: server.name,
            environment: server.environment,
            access: settings.access,
            recorded: settings.record_sessions,
            os_users,
            gateways: gateways.clone(),
            allow_sftp: settings.allow_sftp,
        });
    }
    Ok(Json(out))
}

/// Drops expired tickets, and this session's oldest beyond the limit.
async fn prune_tickets(tx: &mut dyn Tx, session_id: &str, now: i64) -> ApiResult<()> {
    let mut rows: Vec<TicketRow> = records::list(tx, KIND_GATEWAY_TICKET).await?;
    rows.sort_by_key(|r| std::cmp::Reverse(r.created_at));
    let mut kept = 0usize;
    for r in rows {
        let mine = r.session_id == session_id;
        if mine && r.expires_at > now {
            kept += 1;
        }
        if r.expires_at <= now || (mine && kept >= OPEN_TICKETS_PER_SESSION) {
            tx.record_delete(KIND_GATEWAY_TICKET, &r.id).await?;
        }
    }
    Ok(())
}

/// `POST /api/v1/me/gateway-tickets`: a one-time connection ticket for one
/// connection through a gateway (TD-042, ADR-0042).
pub async fn ticket_issue(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<GatewayTicketRequest>,
) -> ApiResult<Json<GatewayTicket>> {
    // The ticket stands for "this device connects now": only the device's
    // own bearer session asks for it, never a browser.
    if auth.via_cookie || auth.session.client == WEB_CLIENT || auth.session.client == HANDOFF_CLIENT
    {
        return Err(ApiErr::forbidden(
            "a connection ticket is issued to the app's own session only",
        ));
    }
    let Some(device_id) = auth.session.device_id.clone() else {
        return Err(ApiErr::forbidden(
            "a connection ticket is issued to a session bound to a device; register the device first",
        ));
    };
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let rate_key = format!("gateway-ticket:member:{}", auth.member.id);
    throttle_check(tx.as_mut(), &rate_key, now).await?;
    window_hit(
        tx.as_mut(),
        &rate_key,
        now,
        TICKETS_PER_WINDOW - 1,
        IP_WINDOW_SECS,
    )
    .await?;
    let device = tx
        .device_get(&device_id)
        .await?
        .filter(|d| d.member_id == auth.member.id);
    let Some(device) = device.filter(|d| d.status == DeviceStatus::Active) else {
        return Err(ApiErr::device_disabled());
    };
    // The server and the OS user must be among the caller's routes now
    // (GET /api/v1/gateway/routes); the gateway's request is checked in
    // full again when the ticket comes back.
    let not_found = || ApiErr::not_found("route");
    let grant = grant_for(tx.as_mut(), &auth.member, now)
        .await?
        .map_err(|_| not_found())?;
    let wanted = req.server_id.trim();
    let servers = tx.servers().await?;
    let server = servers
        .iter()
        .find(|s| s.id == wanted)
        .or_else(|| servers.iter().find(|s| s.name == wanted))
        .cloned()
        .ok_or_else(not_found)?;
    if gw::server_settings(tx.as_mut(), &server.id).await?.access == ServerAccess::Direct {
        return Err(not_found());
    }
    let os_user = req.os_user.trim();
    if !policy::reachable_os_users(&server.os_users, &grant.principals)
        .iter()
        .any(|u| u == os_user)
    {
        return Err(not_found());
    }
    let gateways: Vec<GatewayRow> = records::list::<GatewayRow>(tx.as_mut(), KIND_GATEWAY)
        .await?
        .into_iter()
        .filter(|g| g.token_hash.is_some())
        .collect();
    let gateway = match req.gateway_id.as_deref().map(str::trim) {
        Some(want) => gateways
            .iter()
            .find(|g| g.id == want)
            .or_else(|| gateways.iter().find(|g| g.name == want))
            .ok_or_else(|| ApiErr::invalid("no connected gateway with this id"))?,
        None => match gateways.as_slice() {
            [only] => only,
            [] => return Err(ApiErr::invalid("the space has no connected gateway")),
            _ => {
                return Err(ApiErr::invalid(
                    "the space has several gateways: name the one you connect through (gatewayId)",
                ));
            }
        },
    }
    .clone();
    prune_tickets(tx.as_mut(), &auth.session.id, now).await?;

    let ticket = crypto::random_token(TICKET_PREFIX)?;
    let expires_at = now + i64::from(TICKET_TTL_SECS);
    let row = TicketRow {
        id: crypto::token_hash(&ticket),
        ticket_id: new_id(),
        member_id: auth.member.id.clone(),
        device_id: device.id.clone(),
        session_id: auth.session.id.clone(),
        server_id: server.id.clone(),
        os_user: os_user.to_owned(),
        gateway_id: gateway.id.clone(),
        created_at: now,
        expires_at,
    };
    records::put(tx.as_mut(), KIND_GATEWAY_TICKET, &row.id, &row, now).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.ticket.issued")
            .member(&auth.member)
            .device(&device.id)
            .target_server(&server)
            .details(json!({
                "ticketId": row.ticket_id,
                "gatewayId": gateway.id,
                "gateway": gateway.name,
                "osUser": os_user,
                "sessionId": auth.session.id,
                "expiresAt": expires_at,
            })),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(GatewayTicket {
        ticket,
        ticket_id: row.ticket_id,
        gateway_id: gateway.id,
        gateway_name: gateway.name,
        gateway_address: gateway.address,
        username: gw::username(os_user, &server),
        expires_at,
        expires_in_secs: TICKET_TTL_SECS,
    }))
}

// ───────────────────────── gateway: enrolment and configuration ─────────────────────────

async fn sign_gateway_host_cert(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut crate::model::SpaceRow,
    row: &mut GatewayRow,
    now: i64,
) -> ApiResult<()> {
    let Some(line) = row.host_public_key.as_deref() else {
        return Ok(());
    };
    let (key, _, _) = ca::parse_ed25519(line).map_err(ApiErr::internal)?;
    let cas = tx.cas().await?;
    let (signer, _) = state
        .signers
        .for_kind(&state.secrets, &cas, ca::KIND_HOST)?;
    let serial = space.next_serial;
    space.next_serial += 1;
    let host = row.host().to_owned();
    let cert = issue_host_certificate(
        signer.as_ref() as &dyn CaSigner,
        &key,
        serial as u64,
        std::slice::from_ref(&host),
        now as u64,
        HOST_CERT_TTL_SECS as u64,
    )?;
    row.host_certificate = Some(cert.to_openssh().map_err(ApiErr::internal)?);
    row.host_cert_expires_at = Some(now + HOST_CERT_TTL_SECS);
    audit::append(
        tx,
        now,
        AuditDraft::server("gateway.host_certificate.issue").details(json!({
            "gatewayId": row.id,
            "serial": serial,
            "host": host,
            "validBefore": now + HOST_CERT_TTL_SECS,
        })),
    )
    .await?;
    Ok(())
}

pub async fn enroll(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<GatewayEnrollRequest>,
) -> ApiResult<Json<GatewayEnrollResponse>> {
    if !req.token.starts_with(GATEWAY_ENROLL_PREFIX) {
        return Err(ApiErr::unauthorized());
    }
    let (_, host_key, fingerprint) = ca::parse_ed25519(&req.host_public_key)
        .map_err(|e| ApiErr::invalid(format!("host key: {e}")))?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let hash = crypto::token_hash(&req.token);
    let token = records::get::<TokenRow>(tx.as_mut(), KIND_GATEWAY_ENROLL, &hash).await?;
    let hostname: String = req
        .hostname
        .chars()
        .filter(|c| !c.is_control())
        .take(253)
        .collect();
    let usable = token
        .as_ref()
        .is_some_and(|t| t.expires_at.is_some_and(|e| e > now));
    let row = match (usable, token) {
        (true, Some(t)) => {
            records::get::<GatewayRow>(tx.as_mut(), KIND_GATEWAY, &t.gateway_id).await?
        }
        _ => None,
    };
    // One use, whatever the outcome.
    tx.record_delete(KIND_GATEWAY_ENROLL, &hash).await?;
    let Some(mut row) = row else {
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("gateway.enroll.failed")
                .details(json!({"ip": ip, "hostname": hostname})),
        )
        .await?;
        tx.commit().await?;
        return Err(ApiErr::unauthorized());
    };
    let gateway_token = crypto::random_token(GATEWAY_TOKEN_PREFIX)?;
    let token_hash = crypto::token_hash(&gateway_token);
    let re_enrolment = row.token_hash.is_some();
    if let Some(old) = &row.token_hash {
        tx.record_delete(KIND_GATEWAY_TOKEN, old).await?;
    }
    records::put(
        tx.as_mut(),
        KIND_GATEWAY_TOKEN,
        &token_hash,
        &TokenRow {
            gateway_id: row.id.clone(),
            expires_at: None,
        },
        now,
    )
    .await?;
    row.token_hash = Some(token_hash);
    row.host_public_key = Some(host_key);
    row.hostname = Some(hostname.clone());
    row.version = Some(
        req.version
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect(),
    );
    row.last_seen_at = Some(now);
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.enroll").details(json!({
            "gatewayId": row.id,
            "name": row.name,
            "ip": ip,
            "hostname": hostname,
            "hostKey": fingerprint,
            "version": row.version,
            "reEnrolment": re_enrolment,
        })),
    )
    .await?;
    sign_gateway_host_cert(&state, tx.as_mut(), &mut space, &mut row, now).await?;
    put_gateway(tx.as_mut(), &row).await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(GatewayEnrollResponse {
        gateway_id: row.id,
        gateway_token,
    }))
}

pub async fn config(
    State(state): State<AppState>,
    auth: GatewayAuth,
) -> ApiResult<Json<GatewayConfig>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut row = this_gateway(tx.as_mut(), &auth).await?;
    if row.host_public_key.is_some()
        && row
            .host_cert_expires_at
            .is_none_or(|t| t - now < HOST_CERT_RENEW_BEFORE_SECS)
    {
        sign_gateway_host_cert(&state, tx.as_mut(), &mut space, &mut row, now).await?;
        tx.space_update(&space).await?;
    }
    row.last_seen_at = Some(now);
    put_gateway(tx.as_mut(), &row).await?;
    let cas = tx.cas().await?;
    let settings = gw::settings(tx.as_mut()).await?;
    tx.commit().await?;
    Ok(Json(GatewayConfig {
        gateway_id: row.id,
        name: row.name,
        address: row.address,
        host_certificate: row.host_certificate,
        user_cas: ca::public_keys(&cas, ca::KIND_USER),
        host_cas: ca::public_keys(&cas, ca::KIND_HOST),
        settings,
        poll_interval_secs: gw::POLL_INTERVAL_SECS,
        max_chunk_bytes: MAX_CHUNK_BYTES,
    }))
}

// ───────────────────────── gateway: sessions ─────────────────────────

/// Writes `gateway.session.refused` and commits; returns the error to answer.
#[allow(clippy::too_many_arguments)]
async fn refuse(
    tx: Box<dyn Tx>,
    now: i64,
    gateway: &GatewayRow,
    req: &GatewaySessionRequest,
    member: Option<&MemberRow>,
    device_id: Option<&str>,
    server: Option<&ServerRow>,
    reason: &str,
    error: ApiErr,
) -> ApiErr {
    refuse_with(
        tx,
        now,
        gateway,
        req,
        member,
        device_id,
        server,
        reason,
        serde_json::Value::Null,
        error,
    )
    .await
}

/// [`refuse`] with more details (merged into the record's `details`).
#[allow(clippy::too_many_arguments)]
async fn refuse_with(
    mut tx: Box<dyn Tx>,
    now: i64,
    gateway: &GatewayRow,
    req: &GatewaySessionRequest,
    member: Option<&MemberRow>,
    device_id: Option<&str>,
    server: Option<&ServerRow>,
    reason: &str,
    extra: serde_json::Value,
    error: ApiErr,
) -> ApiErr {
    let mut details = json!({
        "gatewayId": gateway.id,
        "gateway": gateway.name,
        "reason": reason,
        "osUser": req.os_user.chars().filter(|c| !c.is_control()).take(64).collect::<String>(),
        "target": req.target.chars().filter(|c| !c.is_control()).take(128).collect::<String>(),
        "clientAddress": req.client_address.chars().filter(|c| !c.is_control()).take(64).collect::<String>(),
    });
    if let (Some(all), serde_json::Value::Object(more)) = (details.as_object_mut(), extra) {
        all.extend(more);
    }
    let mut draft = AuditDraft::server("gateway.session.refused").details(details);
    if let Some(m) = member {
        draft = draft.member(m);
    }
    if let Some(d) = device_id {
        draft = draft.device(d);
    }
    if let Some(s) = server {
        draft = draft.target_server(s);
    }
    let written: ApiResult<()> = async {
        audit::append(tx.as_mut(), now, draft).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    written.err().unwrap_or(error)
}

/// `POST /api/v1/gateway/sessions`: the per-connection decision.
pub async fn authorize(
    State(state): State<AppState>,
    auth: GatewayAuth,
    Body(req): Body<GatewaySessionRequest>,
) -> ApiResult<Json<GatewaySessionGrant>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    // Lock order: space (serials) first.
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut gateway = this_gateway(tx.as_mut(), &auth).await?;
    gateway.last_seen_at = Some(now);
    put_gateway(tx.as_mut(), &gateway).await?;
    let no = |m: &str| ApiErr::no_access(m.to_owned());
    // The connection ticket (TD-042) is used up first, whatever comes next.
    let brought = req.ticket.as_deref().is_some_and(|t| !t.trim().is_empty());
    let ticket = gw::take_ticket(tx.as_mut(), req.ticket.as_deref()).await?;

    let cas = tx.cas().await?;
    let cert = match gw::check_user_certificate(&req.certificate, &cas, now) {
        Ok(c) => c,
        Err(why) => {
            let e = no("the certificate is not a valid user certificate of this space");
            return Err(refuse(tx, now, &gateway, &req, None, None, None, why, e).await);
        }
    };
    let serial = i64::try_from(cert.serial()).unwrap_or(-1);
    let issued = tx.certificate_get(serial).await?;
    let Some(issued) = issued.filter(|c| c.key_id == cert.key_id()) else {
        let e = no("this server did not issue the certificate");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            None,
            None,
            None,
            "unknown_certificate",
            e,
        )
        .await);
    };
    // Nothing else is decided for a connection the member did not ask for:
    // the ticket must come from this member's device, for this server, OS
    // user and gateway (the person proved it to the Team Server directly).
    let servers = tx.servers().await?;
    let target = req.target.trim();
    let named = servers
        .iter()
        .find(|s| s.id == target)
        .or_else(|| servers.iter().find(|s| s.name == target))
        .cloned();
    let used = TicketUse {
        member_id: &issued.member_id,
        device_id: &issued.device_id,
        server_id: named.as_ref().map(|s| s.id.as_str()),
        os_user: req.os_user.trim(),
        gateway_id: &gateway.id,
    };
    if let Err(refusal) = gw::check_ticket(brought, ticket.as_ref(), &used, now) {
        let member = tx.member_get(&issued.member_id).await?;
        let mut extra = json!({});
        if let Some(t) = &ticket {
            extra["ticketId"] = json!(t.ticket_id);
        }
        if let TicketRefusal::Mismatch(field) = refusal {
            extra["ticketMismatch"] = json!(field);
        }
        let e = no(match refusal {
            TicketRefusal::Missing => {
                "a connection ticket is required: connect with Jafari Terminal, or ask the Team Server for one"
            }
            TicketRefusal::Expired => "the connection ticket has expired; ask for a new one",
            _ => "the connection ticket is not valid for this connection",
        });
        return Err(refuse_with(
            tx,
            now,
            &gateway,
            &req,
            member.as_ref(),
            Some(&issued.device_id),
            named.as_ref(),
            refusal.reason(),
            extra,
            e,
        )
        .await);
    }
    let ticket_id = ticket.map(|t| t.ticket_id).unwrap_or_default();

    let member = tx.member_get(&issued.member_id).await?;
    let Some(member) = member.filter(|m| m.active) else {
        let e = no("the member is not active");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            None,
            Some(&issued.device_id),
            None,
            "member_disabled",
            e,
        )
        .await);
    };
    let device = tx
        .device_get(&issued.device_id)
        .await?
        .filter(|d| d.member_id == member.id);
    let Some(device) = device else {
        let e = no("unknown device");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            None,
            None,
            "unknown_device",
            e,
        )
        .await);
    };
    let key_matches = ca::parse_ed25519(&device.public_key)
        .is_ok_and(|(k, _, _)| k.key_data() == cert.public_key());
    if !key_matches {
        let e = no("the certificate is not for this device's key");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            None,
            "key_mismatch",
            e,
        )
        .await);
    }
    if device.status != DeviceStatus::Active {
        let e = ApiErr::device_disabled();
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            None,
            "device_disabled",
            e,
        )
        .await);
    }
    let krl = tx.krl_entries_active(now).await?;
    if gw::revoked(&krl, &[serial], &device.public_key) {
        let e = no("the certificate or the device is revoked");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            None,
            "revoked",
            e,
        )
        .await);
    }
    if !gw::source_allows(&cert, &req.client_address) {
        let e = no("the certificate does not allow this source address");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            None,
            "source_address",
            e,
        )
        .await);
    }

    let Some(server) = named else {
        let e = no("no such server");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            None,
            "unknown_server",
            e,
        )
        .await);
    };
    let settings = gw::server_settings(tx.as_mut(), &server.id).await?;
    if settings.access == ServerAccess::Direct {
        let e = no("this server is not reached through a gateway");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            Some(&server),
            "direct_only",
            e,
        )
        .await);
    }
    let os_user = req.os_user.trim();
    // The certificate as issued must reach the OS user (what sshd would
    // check), and so must the member's access right now (what the Team
    // Server would sign today): the stricter of the two.
    let by_cert = policy::reachable_os_users(&server.os_users, cert.valid_principals());
    let grant = match grant_for(tx.as_mut(), &member, now).await? {
        Ok(g) => g,
        Err(_) => {
            let e = no("no access policy gives you any server");
            return Err(refuse(
                tx,
                now,
                &gateway,
                &req,
                Some(&member),
                Some(&device.id),
                Some(&server),
                "no_policy",
                e,
            )
            .await);
        }
    };
    let by_grant = policy::reachable_os_users(&server.os_users, &grant.principals);
    if !(by_cert.iter().any(|u| u == os_user) && by_grant.iter().any(|u| u == os_user)) {
        let e = no("you may not log in to this server as this user");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            Some(&server),
            "no_access",
            e,
        )
        .await);
    }
    if !grant.source_addresses.is_empty() {
        let inside = Cidr::parse(&req.client_address).is_some_and(|ip| {
            grant
                .source_addresses
                .iter()
                .filter_map(|n| Cidr::parse(n))
                .any(|n| n.contains(&ip))
        });
        if !inside {
            let e = no("your access policies do not allow this source address");
            return Err(refuse(
                tx,
                now,
                &gateway,
                &req,
                Some(&member),
                Some(&device.id),
                Some(&server),
                "source_address",
                e,
            )
            .await);
        }
    }
    let space_settings = gw::settings(tx.as_mut()).await?;
    let cert_end = i64::try_from(cert.valid_before()).unwrap_or(i64::MAX);
    let deadline = cert_end
        .min(grant.deadline.unwrap_or(i64::MAX))
        .min(now + i64::from(space_settings.max_session_secs.clamp(300, 86_400)));
    if deadline - now < MIN_SESSION_SECS {
        let e = no("your access ends in less than a minute; renew the certificate");
        return Err(refuse(
            tx,
            now,
            &gateway,
            &req,
            Some(&member),
            Some(&device.id),
            Some(&server),
            "expiring",
            e,
        )
        .await);
    }
    let Ok((session_key, _, _)) = ca::parse_ed25519(&req.session_public_key) else {
        return Err(ApiErr::invalid(
            "the session key must be an ed25519 public key",
        ));
    };

    let session_id = new_id();
    let principal = gw::principal(&server.id, os_user);
    let session_serial = space.next_serial;
    space.next_serial += 1;
    let ttl = SESSION_CERT_TTL_SECS
        .min(deadline - now)
        .max(MIN_CLAMPED_TTL_SECS as i64);
    let key_id = format!("gw:{session_id}:{}:{}", member.login, device.name);
    let permit_pty = cert.extensions().contains_key("permit-pty");
    let request = UserCertRequest {
        serial: session_serial as u64,
        key_id: key_id.clone(),
        principals: vec![principal.clone()],
        now: now as u64,
        ttl_secs: ttl as u64,
        permit_pty,
        permit_port_forwarding: false,
        permit_agent_forwarding: false,
        source_addresses: gateway.egress_addresses.clone(),
    };
    let (signer, ca_id) = state
        .signers
        .for_kind(&state.secrets, &cas, ca::KIND_USER)?;
    let certificate = issue_user_certificate_with_limits(
        signer.as_ref() as &dyn CaSigner,
        &session_key,
        &request,
        MIN_CLAMPED_TTL_SECS,
        MAX_TTL_SECS,
    )?;
    tx.certificate_insert(&CertificateRow {
        serial: session_serial,
        member_id: member.id.clone(),
        device_id: device.id.clone(),
        key_id: key_id.clone(),
        principals: vec![principal.clone()],
        valid_after: now - jafari_team_ca::BACKDATE_SECS as i64,
        valid_before: now + ttl,
        issued_at: now,
        ca_id: Some(ca_id),
    })
    .await?;
    tx.space_update(&space).await?;
    let record = settings.record_sessions;
    let row = GwSessionRow {
        id: session_id.clone(),
        gateway_id: gateway.id.clone(),
        member_id: member.id.clone(),
        member_login: member.login.clone(),
        device_id: device.id.clone(),
        device_name: device.name.clone(),
        server_id: server.id.clone(),
        server_name: server.name.clone(),
        environment: server.environment,
        os_user: os_user.to_owned(),
        client_address: req.client_address.chars().take(64).collect(),
        user_cert_serial: serial,
        user_key_id: issued.key_id.clone(),
        session_cert_serial: session_serial,
        started_at: now,
        deadline,
        ended_at: None,
        status: GatewaySessionStatus::Live,
        end_reason: String::new(),
        recorded: record,
        record_input: record && space_settings.record_input,
        chunks: 0,
        bytes: 0,
        chain: if record {
            gw::chain_seed(&session_id)
        } else {
            String::new()
        },
        sha256: String::new(),
        purged_at: None,
        terminate_requested: None,
        denied: 0,
    };
    tx.gw_session_put(&row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("gateway.session.started")
            .member(&member)
            .device(&device.id)
            .target_server(&server)
            .details(json!({
                "sessionId": session_id,
                "gatewayId": gateway.id,
                "gateway": gateway.name,
                "osUser": os_user,
                "clientAddress": row.client_address,
                "userCertSerial": serial,
                "userKeyId": issued.key_id,
                "sessionCertSerial": session_serial,
                "sessionKeyId": key_id,
                "principal": principal,
                "sourceAddresses": gateway.egress_addresses,
                "deadline": deadline,
                "recorded": row.recorded,
                "recordInput": row.record_input,
                "accessRequests": grant.access_requests,
                "ticketId": ticket_id,
            })),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(GatewaySessionGrant {
        session_id,
        certificate: certificate.to_openssh().map_err(ApiErr::internal)?,
        serial: session_serial as u64,
        principal,
        target: GatewayTarget {
            server_id: server.id,
            name: server.name,
            host: server.host,
            port: server.port,
            environment: server.environment,
        },
        deadline,
        record: row.recorded,
        record_input: row.record_input,
        allow_sftp: settings.allow_sftp,
        permit_pty,
        idle_timeout_secs: space_settings.idle_timeout_secs,
        member_login: member.login,
        device_name: device.name,
    }))
}

async fn own_session(tx: &mut dyn Tx, auth: &GatewayAuth, id: &str) -> ApiResult<GwSessionRow> {
    tx.gw_session_get(id)
        .await?
        .filter(|r| r.gateway_id == auth.gateway_id)
        .ok_or_else(|| ApiErr::not_found("session"))
}

/// `PUT …/sessions/{id}/chunks/{seq}`: one piece of the cast.
pub async fn chunk(
    State(state): State<AppState>,
    auth: GatewayAuth,
    Path((id, seq)): Path<(String, i64)>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<RecordingChunkAck>> {
    if body.is_empty() || body.len() > MAX_CHUNK_BYTES as usize {
        let mut e = ApiErr::invalid("a chunk must hold 1 byte to 512 KiB");
        if !body.is_empty() {
            e.status = StatusCode::PAYLOAD_TOO_LARGE;
        }
        return Err(e);
    }
    let claimed = headers
        .get(CHAIN_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let now = state.now();
    let mut tx = state.store.begin().await?;
    this_gateway(tx.as_mut(), &auth).await?;
    let mut row = own_session(tx.as_mut(), &auth, &id).await?;
    if !row.recorded {
        return Err(ApiErr::conflict("this session is not recorded"));
    }
    if seq >= 1 && seq <= row.chunks {
        // A retry of a chunk already stored: the same bytes are fine.
        let stored = tx.gw_chunk_get(&id, seq).await?;
        return match stored {
            Some(c) if c.data == body.as_ref() => Ok(Json(RecordingChunkAck {
                seq: seq as u64,
                chain: c.chain,
                bytes: row.bytes as u64,
            })),
            _ => Err(ApiErr::conflict(
                "a different chunk with this number is stored",
            )),
        };
    }
    if row.status != GatewaySessionStatus::Live {
        return Err(ApiErr::conflict("the session has ended"));
    }
    if seq != row.chunks + 1 {
        return Err(ApiErr::conflict(format!(
            "expected chunk {}, got {seq}",
            row.chunks + 1
        )));
    }
    let limit = gw::settings(tx.as_mut()).await?.max_recording_bytes;
    let total = row.bytes as u64 + body.len() as u64;
    if total > limit {
        let mut e = ApiErr::invalid("the recording reached maxRecordingBytes");
        e.status = StatusCode::PAYLOAD_TOO_LARGE;
        return Err(e);
    }
    let chain = gw::chain_next(&row.chain, &body);
    if !crypto::ct_eq(claimed.as_bytes(), chain.as_bytes()) {
        return Err(ApiErr::conflict(
            "the chain value does not match the stored recording",
        ));
    }
    tx.gw_chunk_insert(
        &id,
        &ChunkRow {
            seq,
            data: body.to_vec(),
            chain: chain.clone(),
        },
        now,
    )
    .await?;
    row.chunks = seq;
    row.bytes = total as i64;
    row.chain = chain.clone();
    tx.gw_session_put(&row).await?;
    tx.commit().await?;
    Ok(Json(RecordingChunkAck {
        seq: seq as u64,
        chain,
        bytes: total,
    }))
}

/// `POST …/sessions/{id}/end`.
pub async fn end(
    State(state): State<AppState>,
    auth: GatewayAuth,
    Path(id): Path<String>,
    Body(req): Body<GatewaySessionEnd>,
) -> ApiResult<Json<GatewaySession>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let gateway = this_gateway(tx.as_mut(), &auth).await?;
    let mut row = own_session(tx.as_mut(), &auth, &id).await?;
    if row.status != GatewaySessionStatus::Live {
        return Ok(Json(session_out(&row, &gateway.name)));
    }
    let reason: String = req
        .reason
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect();
    let mut extra = json!({});
    if row.recorded {
        // What the server holds is what counts; the gateway's own account is
        // compared and any difference is on record.
        match gw::digest_recording(tx.as_mut(), &row.id).await? {
            Ok((sha256, chain, chunks, bytes)) => {
                let agrees = sha256 == req.sha256.to_ascii_lowercase()
                    && chain == req.chain.to_ascii_lowercase()
                    && chunks as u64 == req.chunks
                    && bytes as u64 == req.bytes;
                row.sha256 = sha256;
                extra = json!({
                    "gatewayAgrees": agrees,
                    "gatewayChunks": req.chunks,
                    "gatewayBytes": req.bytes,
                });
            }
            Err(seq) => {
                extra = json!({"recordingBroken": seq});
            }
        }
    }
    let reason = if reason.is_empty() {
        "closed".to_owned()
    } else {
        reason
    };
    gw::end_session(tx.as_mut(), &mut row, req.terminated, &reason, extra, now).await?;
    tx.commit().await?;
    Ok(Json(session_out(&row, &gateway.name)))
}

/// `POST …/sessions/{id}/events`: a request the gateway refused inside a
/// live session. The first [`MAX_DENIED_EVENTS`] of a session are audited;
/// the rest are only counted.
pub async fn session_event(
    State(state): State<AppState>,
    auth: GatewayAuth,
    Path(id): Path<String>,
    Body(req): Body<GatewaySessionEvent>,
) -> ApiResult<StatusCode> {
    let kind: String = req
        .kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(32)
        .collect();
    if kind.is_empty() {
        return Err(ApiErr::invalid("kind is required"));
    }
    let detail: String = req
        .detail
        .chars()
        .map(|c| if c.is_control() { '?' } else { c })
        .take(200)
        .collect();
    let now = state.now();
    let mut tx = state.store.begin().await?;
    this_gateway(tx.as_mut(), &auth).await?;
    let mut row = own_session(tx.as_mut(), &auth, &id).await?;
    row.denied += 1;
    tx.gw_session_put(&row).await?;
    if row.denied <= i64::from(MAX_DENIED_EVENTS) {
        let mut draft = AuditDraft::server("gateway.session.denied_request")
            .device(&row.device_id)
            .details(json!({
                "sessionId": row.id,
                "gatewayId": row.gateway_id,
                "osUser": row.os_user,
                "request": kind,
                "detail": detail,
                "count": row.denied,
            }));
        draft.member_id = Some(row.member_id.clone());
        draft.member_login = Some(row.member_login.clone());
        draft.server_id = Some(row.server_id.clone());
        draft.server_name = Some(row.server_name.clone());
        draft.environment = Some(row.environment);
        audit::append(tx.as_mut(), now, draft).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

fn clip_text(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

/// Logins the gateway refused before asking (phase 3): one audit record per
/// reported entry, at most `MAX_REFUSAL_RECORDS_PER_WINDOW` per gateway and
/// window; what is over is counted and written as one
/// `gateway.login.refused.suppressed` record when the window closes. A
/// hostile client hammering the gateway cannot flood the audit log, and a
/// gateway cannot either.
async fn record_refusals(
    tx: &mut dyn Tx,
    gateway: &mut GatewayRow,
    refusals: &[GatewayRefusal],
    now: i64,
) -> ApiResult<()> {
    if now - gateway.refusal_window_start >= REFUSAL_WINDOW_SECS {
        if gateway.refusal_suppressed > 0 {
            audit::append(
                tx,
                now,
                AuditDraft::server("gateway.login.refused.suppressed").details(json!({
                    "gatewayId": gateway.id,
                    "gateway": gateway.name,
                    "suppressed": gateway.refusal_suppressed,
                    "windowStart": gateway.refusal_window_start,
                    "windowSecs": REFUSAL_WINDOW_SECS,
                })),
            )
            .await?;
        }
        gateway.refusal_window_start = now;
        gateway.refusal_records = 0;
        gateway.refusal_suppressed = 0;
    }
    for (i, r) in refusals.iter().enumerate() {
        let count = u64::from(r.count.max(1));
        if i >= MAX_REFUSALS_PER_HEARTBEAT
            || gateway.refusal_records >= MAX_REFUSAL_RECORDS_PER_WINDOW
        {
            gateway.refusal_suppressed = gateway.refusal_suppressed.saturating_add(count);
            continue;
        }
        gateway.refusal_records += 1;
        audit::append(
            tx,
            now,
            AuditDraft::server("gateway.login.refused").details(json!({
                "gatewayId": gateway.id,
                "gateway": gateway.name,
                "clientAddress": clip_text(&r.client_address, 64),
                "username": clip_text(&r.username, 200),
                "reason": clip_text(&r.reason, 120),
                "fingerprint": clip_text(&r.fingerprint, 100),
                "keyId": clip_text(&r.key_id, 200),
                "count": count,
                // The gateway's clock, kept apart from the record's own time.
                "firstAt": r.at,
            })),
        )
        .await?;
    }
    Ok(())
}

/// `POST /api/v1/gateway/heartbeat`.
pub async fn heartbeat(
    State(state): State<AppState>,
    auth: GatewayAuth,
    Body(req): Body<GatewayHeartbeat>,
) -> ApiResult<Json<GatewayHeartbeatReply>> {
    if req.sessions.len() > gw::MAX_LIVE_PER_HEARTBEAT {
        return Err(ApiErr::invalid("too many sessions in one heartbeat"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut gateway = this_gateway(tx.as_mut(), &auth).await?;
    gateway.last_seen_at = Some(now);
    gateway.version = Some(
        req.version
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect(),
    );
    record_refusals(tx.as_mut(), &mut gateway, &req.refusals, now).await?;
    put_gateway(tx.as_mut(), &gateway).await?;

    let krl = tx.krl_entries_active(now).await?;
    let servers = tx.servers().await?;
    let mut terminate = Vec::new();
    for id in &req.sessions {
        let row = tx.gw_session_get(id).await?;
        match row {
            Some(row)
                if row.gateway_id == gateway.id && row.status == GatewaySessionStatus::Live =>
            {
                if let Some(reason) =
                    gw::termination_reason(tx.as_mut(), &row, &servers, &krl, now).await?
                {
                    terminate.push(gw::termination(id, reason));
                }
            }
            _ => terminate.push(gw::termination(id, "unknown_session")),
        }
    }
    // Sessions the server holds as live that the gateway no longer has (it
    // restarted, or lost them): ended, as far as anyone can tell.
    for mut row in gw::live_sessions(tx.as_mut(), &gateway.id).await? {
        if !req.sessions.contains(&row.id) && now - row.started_at > gw::LOST_AFTER_SECS {
            gw::end_session(tx.as_mut(), &mut row, false, "lost", json!({}), now).await?;
        }
    }
    tx.commit().await?;
    Ok(Json(GatewayHeartbeatReply {
        terminate,
        poll_interval_secs: gw::POLL_INTERVAL_SECS,
    }))
}
