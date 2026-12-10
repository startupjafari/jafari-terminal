//! Phase 3, client side: the admin badge counters and the material an
//! administrator's Terminal needs to prepare a server without the agent
//! (`jafari_team_proto::phase3_client`).

use axum::Json;
use axum::extract::{Path, State};
use jafari_team_proto::phase2::{AccessRequestStatus, PendingChangeStatus};
use jafari_team_proto::phase3_client::{AdminCounts, ServerPreparation};

use super::{Auth, access, admin};
use crate::AppState;
use crate::ca;
use crate::domain;
use crate::error::{ApiErr, ApiResult};
use crate::records::{
    self, AccessRequestRow, ChangeRow, KIND_ACCESS_REQUEST, KIND_NOTIFICATION, KIND_PENDING_CHANGE,
    NotificationRow,
};

fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// `GET /api/v1/admin/counts`: the numbers behind the admin badges in one
/// read-only call.
pub async fn counts(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<AdminCounts>> {
    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let changes: Vec<ChangeRow> = records::list(tx.as_mut(), KIND_PENDING_CHANGE).await?;
    let open: Vec<&ChangeRow> = changes
        .iter()
        .filter(|c| c.public.status == PendingChangeStatus::Pending && c.public.expires_at > now)
        .collect();
    let deciding = admin::privileged(auth.member.role);
    let changes_awaiting_me = if deciding {
        open.iter()
            .filter(|c| c.public.author_member_id != auth.member.id)
            .count()
    } else {
        0
    };
    let notifications: Vec<NotificationRow> = records::list(tx.as_mut(), KIND_NOTIFICATION).await?;
    let unread = notifications.iter().filter(|n| !n.public.read).count();
    let requests: Vec<AccessRequestRow> = records::list(tx.as_mut(), KIND_ACCESS_REQUEST).await?;
    let policies = tx.policies().await?;
    let inbox = requests
        .iter()
        .filter(|r| {
            r.status == AccessRequestStatus::Pending
                && r.expires_at > now
                && r.member_id != auth.member.id
                && access::is_approver(&auth.member, policies.iter().find(|p| p.id == r.policy_id))
        })
        .count();
    Ok(Json(AdminCounts {
        pending_changes: count(open.len()),
        changes_awaiting_me: count(changes_awaiting_me),
        unread_notifications: count(unread),
        approval_inbox: count(inbox),
    }))
}

/// `GET /api/v1/admin/servers/{id}/prepare`: what a server without the agent
/// needs — the same principals files and KRL the agent would write. Public
/// material only; refused for a server with an agent (the agent owns those
/// files there and would overwrite them).
pub async fn server_prepare(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<ServerPreparation>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let server = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    if server.agent_token_hash.is_some() {
        return Err(ApiErr::conflict(
            "this server has an agent: the agent writes the team settings itself",
        ));
    }
    let cas = tx.cas().await?;
    let krl = ca::build_krl(tx.as_mut(), &space, &cas, now).await?;
    let principals = crate::gateway::bundle_os_users(tx.as_mut(), &server).await?;
    let access = crate::gateway::server_settings(tx.as_mut(), &server.id)
        .await?
        .access;
    Ok(Json(ServerPreparation {
        server_id: server.id,
        server_name: server.name,
        host: server.host,
        port: server.port,
        access,
        user_cas: ca::public_keys(&cas, ca::KIND_USER),
        principals,
        krl: ca::krl_base64(&krl),
        krl_version: space.krl_version as u64,
    }))
}
