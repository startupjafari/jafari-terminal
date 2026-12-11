//! Phase 3 of the v1 contract: the SSH gateway (`jafari-team-gateway`) and
//! session recording. Everything here is additive: a phase 2 client, admin
//! or agent keeps working against a phase 3 server, and a server entry
//! without gateway settings behaves exactly as before (`access = direct`).
//!
//! # How a gateway session works
//!
//! ```text
//! Terminal / ssh ──(SSH, team user certificate)──▶ jafari-team-gateway
//!     username `<os-user>%<server>` (or `<os-user>@<server>`)
//! gateway ──POST GATEWAY_SESSIONS──▶ Team Server: re-checks member, device,
//!     policy, access-on-request grants, revocation; signs a short session
//!     certificate for a key the gateway generated for this one session
//! gateway ──(SSH, session certificate)──▶ target sshd
//! ```
//!
//! # Connection tickets (TD-042, ADR-0042)
//!
//! The gateway cannot prove to the Team Server that the person holding a
//! certificate is the one connecting right now (russh does not expose the
//! client's signature or the session id). So the person proves it to the
//! Team Server directly: before dialling the gateway, the client asks
//! [`routes::MY_GATEWAY_TICKETS`] (its own device-bound bearer session) for
//! a one-time ticket bound to the member, the device, the server, the OS
//! user and the gateway. The gateway accepts the certificate only as a first
//! factor (SSH "partial success") and asks for the ticket with
//! keyboard-interactive; it hands the answer to the Team Server in
//! [`GatewaySessionRequest::ticket`], which consumes it before deciding.
//! Without a valid ticket there is no session certificate, so a gateway
//! that saw somebody's (public) certificate cannot open sessions for them.
//!
//! The session certificate carries exactly one principal,
//! `gw-<16 hex of SHA-256(server id)>-<os user>`, that only this server and
//! OS user accept, and the critical option `source-address` with the
//! gateway's egress addresses. The direct issuance path never hands out a
//! `gw-` principal, so a server whose `AuthorizedPrincipalsFile` lists only
//! gateway principals (`access = gateway`) cannot be reached around the
//! gateway with a team certificate.
//!
//! # Recording (asciicast v2)
//!
//! The gateway uploads the cast in chunks while the session runs
//! ([`routes::GATEWAY_SESSION_CHUNK`]). Each chunk extends a SHA-256 chain:
//!
//! ```text
//! chain(0) = lowercase_hex(SHA-256("jafari-recording-v1\n" ‖ sessionId))
//! chain(n) = lowercase_hex(SHA-256(chain(n-1) ‖ "\n" ‖ bytes of chunk n))
//! ```
//!
//! where `chain(n-1)` enters as its 64 ASCII hex characters. When the session
//! ends, the last chain value, the SHA-256 of the whole cast, its size and
//! the number of chunks go into the hash-chained audit record
//! `gateway.session.ended` (or `.terminated`): a downloaded cast can be
//! checked with `sha256sum` against the audit log.
//!
//! # Audit kinds
//!
//! `gateway.enroll`, `gateway.enroll.failed`, `gateway.create`,
//! `gateway.update`, `gateway.delete`, `gateway.settings.update`,
//! `server.gateway.update`, `server.host_certificate.sign`,
//! `gateway.session.started`, `gateway.session.refused`,
//! `gateway.session.ended`, `gateway.session.terminated`,
//! `gateway.session.denied_request` (forwarding, X11, agent, a subsystem or
//! an environment variable the gateway refused inside a session),
//! `gateway.session.terminate_requested`, `recording.download`,
//! `recording.purged`, `gateway.ticket.issued`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Environment;

/// Prefix of every gateway principal. Reserved: no policy grants it, no
/// group may be named with it, no admin can list it in a server's OS users.
pub const GATEWAY_PRINCIPAL_PREFIX: &str = "gw-";
/// Content type of a downloaded recording.
pub const RECORDING_CONTENT_TYPE: &str = "application/x-asciicast";
/// Header of a chunk upload with the gateway's chain value after the chunk
/// (lowercase hex); the server refuses the chunk when its own differs.
pub const CHAIN_HEADER: &str = "x-jafari-recording-chain";
/// First input of the recording chain (module docs).
pub const CHAIN_SEED_PREFIX: &str = "jafari-recording-v1\n";
/// Largest chunk the server accepts.
pub const MAX_CHUNK_BYTES: u32 = 512 * 1024;
/// Separators between the OS user and the server in an SSH username sent to
/// the gateway: `deploy%web-01` or `deploy@web-01`. The first one present
/// splits; OS users never contain either.
pub const TARGET_SEPARATORS: [char; 2] = ['%', '@'];
/// Prefix of a connection ticket (module docs).
pub const TICKET_PREFIX: &str = "jgt_";
/// Lifetime of a connection ticket: long enough to paste it into `ssh`.
pub const TICKET_TTL_SECS: u32 = 60;
/// Longest string accepted as a ticket (anything longer is not one).
pub const MAX_TICKET_LEN: usize = 128;
/// `name` of the gateway's keyboard-interactive request for the ticket:
/// Terminal answers only a request with exactly this name and one prompt.
pub const TICKET_PROMPT_NAME: &str = "jafari-gateway-ticket";

pub mod routes {
    // ── admin (owner/admin; reads also for the auditor where said) ──
    /// `GET` → `[`[`super::Gateway`]`]` (admin, owner, auditor); `POST`
    /// [`super::GatewayInput`] → [`super::Gateway`] (admin, owner).
    pub const ADMIN_GATEWAYS: &str = "/api/v1/admin/gateways";
    /// `GET` → [`super::Gateway`]; `PUT` [`super::GatewayInput`] →
    /// [`super::Gateway`] (also `PATCH`); `DELETE` → 204 (its token stops
    /// working at once; live sessions end at its next heartbeat).
    pub const ADMIN_GATEWAY: &str = "/api/v1/admin/gateways/{id}";
    /// `POST` (no body) → [`crate::EnrollmentToken`]: a one-time token for
    /// `jafari-team-gateway enroll` (valid one hour). Enrolling again
    /// replaces the gateway's token and host key.
    pub const ADMIN_GATEWAY_ENROLL: &str = "/api/v1/admin/gateways/{id}/enroll";
    /// `GET` → [`super::GatewaySettings`] (admin, owner, auditor); `PUT`
    /// [`super::GatewaySettings`] → [`super::GatewaySettings`] (owner only).
    pub const ADMIN_GATEWAY_SETTINGS: &str = "/api/v1/admin/gateway-settings";
    /// `GET` → [`super::ServerGatewayInfo`] (admin, owner, auditor); `PUT`
    /// [`super::ServerGatewaySettings`] → [`super::ServerGatewayInfo`]
    /// (admin, owner). Changing `access` moves the agent's configuration
    /// version: an agent rewrites the principals files.
    pub const ADMIN_SERVER_GATEWAY: &str = "/api/v1/admin/servers/{id}/gateway";
    /// `POST` [`super::HostCertificateRequest`] →
    /// [`super::HostCertificateIssued`] (admin, owner): signs the host key of
    /// a server **without an agent** (30 days, for exactly the catalog's
    /// `host`). `409` when the server has an agent (it does this itself).
    pub const ADMIN_SERVER_HOST_CERTIFICATE: &str = "/api/v1/admin/servers/{id}/host-certificate";
    /// `GET` with [`super::GatewaySessionQuery`] as the query string →
    /// [`crate::Page`]`<`[`super::GatewaySession`]`>`, newest first; `limit`
    /// 50 by default, at most 200. Admin, owner, auditor.
    pub const ADMIN_GATEWAY_SESSIONS: &str = "/api/v1/admin/gateway-sessions";
    /// `GET` → [`super::GatewaySession`]. Admin, owner, auditor.
    pub const ADMIN_GATEWAY_SESSION: &str = "/api/v1/admin/gateway-sessions/{id}";
    /// `POST` [`super::TerminateRequest`] → [`super::GatewaySession`]: the
    /// gateway ends the live session at its next heartbeat. Admin, owner.
    pub const ADMIN_GATEWAY_SESSION_TERMINATE: &str =
        "/api/v1/admin/gateway-sessions/{id}/terminate";
    /// `GET` with [`super::GatewaySessionQuery`] → [`crate::Page`]`<`
    /// [`super::GatewaySession`]`>`: the same list, only sessions with a
    /// recording (`recorded` is forced to `true`). Admin, owner, auditor.
    pub const ADMIN_RECORDINGS: &str = "/api/v1/admin/recordings";
    /// `GET` → [`super::GatewaySession`] of a recorded session. Admin,
    /// owner, auditor.
    pub const ADMIN_RECORDING: &str = "/api/v1/admin/recordings/{id}";
    /// `GET` → the whole cast, streamed (`application/x-asciicast`, asciicast
    /// v2: one JSON header line, then `[time, code, data]` lines). Every
    /// download is an audit record (`recording.download`) written before the
    /// first byte. The server checks the chunk chain while it streams and
    /// cuts the stream off when a stored chunk does not match. `404` after
    /// retention removed it; a live session's cast so far. Admin, owner,
    /// auditor.
    pub const ADMIN_RECORDING_CAST: &str = "/api/v1/admin/recordings/{id}/cast";

    // ── member ──
    /// `GET` → `[`[`super::GatewayRoute`]`]`: the caller's servers reachable
    /// through a gateway, with the usernames to dial.
    pub const GATEWAY_ROUTES: &str = "/api/v1/gateway/routes";
    /// `POST` [`super::GatewayTicketRequest`] → [`super::GatewayTicket`]: a
    /// one-time connection ticket for one connection through a gateway
    /// (module docs). Only a bearer session bound to a device (Terminal,
    /// CLI, an API client that registered its device); the server and OS
    /// user must be among the caller's routes right now. `403` for a
    /// browser session or one without a device, `404` for a server or OS
    /// user outside the caller's routes, `400` when the gateway is unknown
    /// or must be named, `429` over the rate limit. Audit
    /// `gateway.ticket.issued` (never the ticket).
    pub const MY_GATEWAY_TICKETS: &str = "/api/v1/me/gateway-tickets";

    // ── gateway (`Authorization: Bearer <gateway token>`) ──
    /// `POST` [`super::GatewayEnrollRequest`] →
    /// [`super::GatewayEnrollResponse`]. Authenticated by the one-time token.
    pub const GATEWAY_ENROLL: &str = "/api/v1/gateway/enroll";
    /// `GET` → [`super::GatewayConfig`]. Renews the host certificate when
    /// less than 10 days are left of it.
    pub const GATEWAY_CONFIG: &str = "/api/v1/gateway/config";
    /// `POST` [`super::GatewaySessionRequest`] → [`super::GatewaySessionGrant`]
    /// or `403 no_access` / `403 device_disabled` / … (the refusal is an
    /// audit record `gateway.session.refused`).
    pub const GATEWAY_SESSIONS: &str = "/api/v1/gateway/sessions";
    /// `PUT` raw bytes (`application/octet-stream`, at most
    /// [`super::MAX_CHUNK_BYTES`]) with the [`super::CHAIN_HEADER`] header →
    /// [`super::RecordingChunkAck`]. `{seq}` starts at 1 and has no gaps;
    /// sending a stored chunk again with the same bytes is answered as
    /// before (retries are safe); other bytes are `409`. `413` when the
    /// recording would exceed `maxRecordingBytes`.
    pub const GATEWAY_SESSION_CHUNK: &str = "/api/v1/gateway/sessions/{id}/chunks/{seq}";
    /// `POST` [`super::GatewaySessionEnd`] → [`super::GatewaySession`]. Ends
    /// a live session (once; later calls answer the stored session).
    pub const GATEWAY_SESSION_END: &str = "/api/v1/gateway/sessions/{id}/end";
    /// `POST` [`super::GatewayHeartbeat`] → [`super::GatewayHeartbeatReply`].
    /// The gateway sends it every `pollIntervalSecs`; the answer lists the
    /// live sessions it must end (revocation, deactivation, access removed,
    /// an admin's request).
    pub const GATEWAY_HEARTBEAT: &str = "/api/v1/gateway/heartbeat";
    /// `POST`: something the gateway refused inside a live session
    /// ([`super::GatewaySessionEvent`]); written to the audit log as
    /// `gateway.session.denied_request`, at most
    /// [`super::MAX_DENIED_EVENTS`] times per session.
    pub const GATEWAY_SESSION_EVENTS: &str = "/api/v1/gateway/sessions/{id}/events";
}

// ───────────────────────── server settings ─────────────────────────

/// How a server of the catalog is reached.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum ServerAccess {
    /// Team certificates straight to the server (phases 1–2). No gateway.
    #[default]
    Direct,
    /// Only through a gateway: the server's principals files list only
    /// gateway principals.
    Gateway,
    /// Either way.
    Both,
}

/// Gateway settings of one server of the catalog (kept apart from
/// [`crate::TeamServerInput`] so an older admin that saves a server whole
/// cannot reset them).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerGatewaySettings {
    #[serde(default)]
    pub access: ServerAccess,
    /// Record sessions through the gateway. A recorded session ends when the
    /// recording cannot be stored (Team Server unreachable longer than the
    /// grace period, size limit).
    #[serde(default)]
    pub record_sessions: bool,
    /// Relay the `sftp` subsystem through the gateway (only its start and
    /// end are recorded, not the files). Off: refused.
    #[serde(default)]
    pub allow_sftp: bool,
}

/// What an admin needs to prepare a server for the gateway.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerGatewayInfo {
    pub server_id: String,
    pub settings: ServerGatewaySettings,
    /// Per OS user of the catalog: the one gateway principal to add to
    /// `AuthorizedPrincipalsFile` (`principals` has one element).
    pub principals: Vec<crate::OsUser>,
    /// Usernames to dial on a gateway: `<os user>%<server name>`.
    pub usernames: Vec<String>,
    /// The server has an agent: it writes the principals itself.
    pub agent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct HostCertificateRequest {
    /// OpenSSH line of the server's ed25519 host key
    /// (`/etc/ssh/ssh_host_ed25519_key.pub`).
    pub host_public_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct HostCertificateIssued {
    /// For `/etc/ssh/ssh_host_ed25519_key-cert.pub`.
    pub certificate: String,
    #[ts(type = "number")]
    pub serial: u64,
    #[ts(type = "number")]
    pub valid_before: i64,
}

// ───────────────────────── space settings ─────────────────────────

/// Recording and session limits of the space.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySettings {
    /// Record what people type, too (asciicast `i` events). Off by default:
    /// a password typed at a prompt that does not echo would be stored in
    /// clear text.
    #[serde(default)]
    pub record_input: bool,
    /// Recordings older than this are deleted (1–3650 days, default 90).
    #[serde(default = "d_retention")]
    pub retention_days: u32,
    /// Largest recording of one session (1 MiB – 4 GiB, default 256 MiB).
    /// A recorded session that reaches it is ended.
    #[serde(default = "d_max_bytes")]
    #[ts(type = "number")]
    pub max_recording_bytes: u64,
    /// Longest gateway session (5 min – 24 h, default 12 h). A session never
    /// outlives the user certificate it was opened with either.
    #[serde(default = "d_max_session")]
    pub max_session_secs: u32,
    /// A session with no data either way for this long ends (0 = never;
    /// default 1 h).
    #[serde(default = "d_idle")]
    pub idle_timeout_secs: u32,
    /// A recorded session ends when the gateway cannot store its recording
    /// for this long (10–600 s, default 60).
    #[serde(default = "d_grace")]
    pub unreachable_grace_secs: u32,
}

fn d_retention() -> u32 {
    90
}
fn d_max_bytes() -> u64 {
    256 * 1024 * 1024
}
fn d_max_session() -> u32 {
    12 * 3600
}
fn d_idle() -> u32 {
    3600
}
fn d_grace() -> u32 {
    60
}

impl Default for GatewaySettings {
    fn default() -> Self {
        Self {
            record_input: false,
            retention_days: d_retention(),
            max_recording_bytes: d_max_bytes(),
            max_session_secs: d_max_session(),
            idle_timeout_secs: d_idle(),
            unreachable_grace_secs: d_grace(),
        }
    }
}

// ───────────────────────── gateways ─────────────────────────

/// A registered gateway.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Gateway {
    pub id: String,
    pub name: String,
    /// `host[:port]` people dial; the host is the principal of its host
    /// certificate. Port 22 when absent.
    pub address: String,
    /// Addresses or CIDRs the gateway's connections to targets come from:
    /// the `source-address` of every session certificate.
    pub egress_addresses: Vec<String>,
    pub enrolled: bool,
    pub host_certificate: bool,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub last_seen_at: Option<i64>,
    pub version: Option<String>,
    /// Sessions the Team Server counts as live on it.
    pub live_sessions: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayInput {
    pub name: String,
    pub address: String,
    /// At least one: without it a session certificate would work from
    /// anywhere.
    pub egress_addresses: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayEnrollRequest {
    pub token: String,
    pub hostname: String,
    /// OpenSSH line of the gateway's own ed25519 host key.
    pub host_public_key: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayEnrollResponse {
    pub gateway_id: String,
    /// Bearer token of this gateway.
    pub gateway_token: String,
}

/// What a gateway needs to run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayConfig {
    pub gateway_id: String,
    pub name: String,
    pub address: String,
    /// Its host certificate (OpenSSH line).
    pub host_certificate: Option<String>,
    /// Team user CAs: client certificates must be signed by one.
    pub user_cas: Vec<String>,
    /// Team host CAs: targets must present a host certificate of one.
    pub host_cas: Vec<String>,
    pub settings: GatewaySettings,
    pub poll_interval_secs: u32,
    pub max_chunk_bytes: u32,
}

/// Asks for one session to one target.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySessionRequest {
    /// The user certificate the person authenticated with (OpenSSH line).
    /// The gateway has checked its signature, CA, validity and the
    /// person's possession of its key; the server checks it again.
    pub certificate: String,
    pub os_user: String,
    /// Server id or name, as typed after the separator.
    pub target: String,
    /// The person's address as the gateway sees it.
    pub client_address: String,
    /// OpenSSH line of the ed25519 key the gateway generated for this
    /// session only.
    pub session_public_key: String,
    /// The connection ticket the person answered at the gateway's
    /// keyboard-interactive prompt ([`TICKET_PROMPT_NAME`]). Required: a
    /// request without a valid one is refused (`ticket_missing`,
    /// `ticket_unknown`, `ticket_expired`, `ticket_mismatch`). Used up by
    /// the request whatever its outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ticket: Option<String>,
}

/// Asks for a connection ticket ([`routes::MY_GATEWAY_TICKETS`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayTicketRequest {
    /// Server id (or name) from the caller's routes.
    pub server_id: String,
    pub os_user: String,
    /// The gateway the connection goes through ([`GatewayEndpoint::id`]);
    /// may be left out when the space has exactly one connected gateway.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gateway_id: Option<String>,
}

/// A one-time connection ticket. A secret until used or expired: never
/// log it, never show it except to the person who pastes it into `ssh`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayTicket {
    /// The answer to the gateway's prompt ([`TICKET_PREFIX`]…).
    pub ticket: String,
    /// Not secret: names the ticket in the audit log
    /// (`gateway.ticket.issued`, `gateway.session.started`).
    pub ticket_id: String,
    pub gateway_id: String,
    pub gateway_name: String,
    /// `host[:port]` of the gateway.
    pub gateway_address: String,
    /// What to type as the SSH username, e.g. `deploy%web-01`.
    pub username: String,
    /// Unix seconds; the ticket is refused from then on.
    #[ts(type = "number")]
    pub expires_at: i64,
    pub expires_in_secs: u32,
}

/// Where the gateway connects.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayTarget {
    pub server_id: String,
    pub name: String,
    /// Dialled, and the name its host certificate must carry.
    pub host: String,
    pub port: u16,
    pub environment: Environment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySessionGrant {
    pub session_id: String,
    /// Session certificate for `sessionPublicKey`: one principal, valid a
    /// few minutes (only the login needs it), `source-address` = egress.
    pub certificate: String,
    #[ts(type = "number")]
    pub serial: u64,
    pub principal: String,
    pub target: GatewayTarget,
    /// Unix seconds when the gateway must end the session: the earliest of
    /// the user certificate's end, an access request's end and
    /// `maxSessionSecs`.
    #[ts(type = "number")]
    pub deadline: i64,
    pub record: bool,
    pub record_input: bool,
    pub allow_sftp: bool,
    pub permit_pty: bool,
    pub idle_timeout_secs: u32,
    pub member_login: String,
    pub device_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct RecordingChunkAck {
    #[ts(type = "number")]
    pub seq: u64,
    pub chain: String,
    /// Bytes stored for the session so far.
    #[ts(type = "number")]
    pub bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySessionEnd {
    /// `closed` (by either side), `target_failed`, `deadline`, `idle`,
    /// `revoked`, `access_removed`, `admin`, `recording_unavailable`,
    /// `recording_limit`, `gateway_shutdown`, …
    pub reason: String,
    /// The gateway ended it on its own decision or on the server's
    /// (`gateway.session.terminated` rather than `.ended`).
    pub terminated: bool,
    /// Recording: chunks uploaded, their total size, the last chain value
    /// and the SHA-256 of the whole cast; zero and empty when not recorded.
    #[ts(type = "number")]
    pub chunks: u64,
    #[ts(type = "number")]
    pub bytes: u64,
    pub chain: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayHeartbeat {
    /// Ids of the sessions live on the gateway right now.
    pub sessions: Vec<String>,
    pub version: String,
    /// Logins refused before the Team Server was asked, since the last
    /// accepted heartbeat (at most
    /// [`crate::phase3_client::MAX_REFUSALS_PER_HEARTBEAT`]).
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<crate::phase3_client::GatewayRefusal>>")]
    pub refusals: Vec<crate::phase3_client::GatewayRefusal>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayTermination {
    pub session_id: String,
    /// `revoked`, `member_disabled`, `device_disabled`, `access_removed`,
    /// `admin`, `deadline`, `unknown_session`.
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayHeartbeatReply {
    pub terminate: Vec<GatewayTermination>,
    pub poll_interval_secs: u32,
}

/// How many refused requests of one session reach the audit log; later
/// ones are only counted (a hostile client must not flood the log).
pub const MAX_DENIED_EVENTS: u32 = 50;

/// Body of [`routes::GATEWAY_SESSION_EVENTS`]: a request the gateway refused
/// inside a session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySessionEvent {
    /// `direct-tcpip`, `direct-streamlocal`, `tcpip-forward`,
    /// `streamlocal-forward`, `x11`, `agent`, `subsystem`, `env`, `pty`,
    /// `channel-limit`.
    pub kind: String,
    /// What was asked for (a host:port, a subsystem or a variable name);
    /// at most 200 characters are kept.
    pub detail: String,
}

// ───────────────────────── sessions and recordings ─────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum GatewaySessionStatus {
    Live,
    /// Ended by either side, or by the gateway's limits.
    Ended,
    /// Ended by the gateway on the Team Server's or its own security
    /// decision (revocation, admin, recording failure).
    Terminated,
}

/// One session through a gateway, with its recording.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySession {
    pub id: String,
    pub gateway_id: String,
    pub gateway_name: String,
    pub member_id: String,
    pub member_login: String,
    pub device_id: String,
    pub device_name: String,
    pub server_id: String,
    pub server_name: String,
    pub environment: Environment,
    pub os_user: String,
    pub client_address: String,
    /// Serial of the person's user certificate and of the session
    /// certificate the server signed.
    #[ts(type = "number")]
    pub user_cert_serial: u64,
    #[ts(type = "number")]
    pub session_cert_serial: u64,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number")]
    pub deadline: i64,
    #[ts(type = "number | null")]
    pub ended_at: Option<i64>,
    pub status: GatewaySessionStatus,
    /// Empty while live.
    pub end_reason: String,
    pub recorded: bool,
    pub record_input: bool,
    #[ts(type = "number")]
    pub recording_bytes: u64,
    #[ts(type = "number")]
    pub recording_chunks: u64,
    /// SHA-256 of the whole cast; set when the session ended.
    pub recording_sha256: String,
    /// Retention removed the recording (the session record stays).
    pub recording_purged: bool,
    /// An admin asked for it to end; the gateway has not confirmed yet.
    pub terminate_requested: bool,
}

/// Filters of the session and recording lists (query string).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewaySessionQuery {
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    pub gateway_id: Option<String>,
    pub status: Option<GatewaySessionStatus>,
    pub recorded: Option<bool>,
    /// `startedAt >= from`.
    #[ts(type = "number | null")]
    pub from: Option<i64>,
    /// `startedAt < to`.
    #[ts(type = "number | null")]
    pub to: Option<i64>,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct TerminateRequest {
    #[serde(default)]
    pub reason: String,
}

/// A server the caller may reach through a gateway.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayRoute {
    pub server_id: String,
    pub server_name: String,
    pub environment: Environment,
    pub access: ServerAccess,
    pub recorded: bool,
    /// OS users the caller may log in as there.
    pub os_users: Vec<String>,
    /// Usernames to dial on a gateway, one per OS user:
    /// `<os user>%<server name>` (the server id when the name is not a
    /// plain label).
    pub usernames: Vec<String>,
    pub gateways: Vec<GatewayEndpoint>,
    /// SFTP through the gateway is allowed on this server.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub allow_sftp: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayEndpoint {
    /// Names the gateway in [`GatewayTicketRequest::gateway_id`] (empty from
    /// a Team Server older than tickets).
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub address: String,
}

/// `<os user>` and `<server>` of a gateway username, if it has both.
pub fn split_target(username: &str) -> Option<(&str, &str)> {
    let at = username.find(TARGET_SEPARATORS)?;
    let (user, rest) = username.split_at(at);
    let target = &rest[1..];
    (!user.is_empty() && !target.is_empty()).then_some((user, target))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames_split_at_the_first_separator() {
        assert_eq!(split_target("deploy%web-01"), Some(("deploy", "web-01")));
        assert_eq!(split_target("deploy@web-01"), Some(("deploy", "web-01")));
        // A server name may contain the other separator; an OS user never.
        assert_eq!(split_target("deploy%a@b"), Some(("deploy", "a@b")));
        assert_eq!(split_target("deploy@a%b"), Some(("deploy", "a%b")));
        for bad in ["deploy", "%web", "deploy%", "@", ""] {
            assert_eq!(split_target(bad), None, "{bad}");
        }
    }

    #[test]
    fn settings_default_when_absent() {
        let s: GatewaySettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s, GatewaySettings::default());
        assert!(!s.record_input);
        let g: ServerGatewaySettings = serde_json::from_str("{}").unwrap();
        assert_eq!(g.access, ServerAccess::Direct);
        let j = serde_json::to_value(ServerGatewaySettings {
            access: ServerAccess::Both,
            record_sessions: true,
            allow_sftp: false,
        })
        .unwrap();
        assert_eq!(j["access"], "both");
        assert_eq!(j["recordSessions"], true);
    }
}
