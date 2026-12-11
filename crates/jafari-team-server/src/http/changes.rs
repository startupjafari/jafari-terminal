//! Four-eyes for production-affecting changes (threat T3).
//!
//! With `SecuritySettings::four_eyes` on, the handlers of such changes do
//! not apply them: they record a *pending change* (the validated request and
//! who made it) and answer `202`. A second administrator or the owner — never
//! the author — approves it, and only then is it applied, by the same code
//! and with the same checks as a direct call, in the author's name. Pending
//! changes can be listed, rejected, cancelled by their author, and they
//! expire. Every step is in the audit log: `change.proposed`,
//! `change.approved`, `change.rejected`, `change.cancelled`,
//! `change.expired`.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jafari_team_proto::phase2::{
    CommentRequest, PendingChange, PendingChangeQuery, PendingChangeStatus, SecuritySettings,
};
use jafari_team_proto::{PolicyInput, Role, TeamServerInput};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Auth, Body, Qs, admin, ops};
use crate::AppState;
use crate::audit::{self, AuditDraft};
use crate::domain::{self, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::{MemberRow, SpaceRow};
use crate::notify::{self, Notice, SEVERITY_INFO};
use crate::records::{self, ChangeRow, KIND_PENDING_CHANGE};
use crate::store::Tx;

/// The proposed call, kept until somebody decides. Never answered by the API
/// (`CredentialsReset` holds a password hash, `SecuritySettings` a sealed
/// token).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    PolicyCreate {
        input: PolicyInput,
    },
    PolicyUpdate {
        id: String,
        input: PolicyInput,
    },
    ServerUpdate {
        id: String,
        input: TeamServerInput,
    },
    MemberRole {
        id: String,
        role: Role,
    },
    CredentialsReset {
        id: String,
        password_hash: Option<String>,
        reset_totp: bool,
    },
    SecuritySettings {
        input: SecuritySettings,
        token_sealed: Option<String>,
    },
    /// D-46: a previous CA retired at once after its key leaked.
    CaEmergencyRetire {
        id: String,
        fingerprint: String,
        reason: String,
    },
}

/// `202 Accepted` with the pending change: the call was valid, and waits.
pub fn accepted(change: PendingChange) -> Response {
    (StatusCode::ACCEPTED, Json(change)).into_response()
}

/// The target as it is now, shaped like the answer of its `GET` (secrets
/// left out): what a second administrator compares the proposal with.
async fn snapshot(
    tx: &mut dyn Tx,
    space: &SpaceRow,
    action: &Action,
    now: i64,
) -> ApiResult<Option<Value>> {
    let value = match action {
        Action::PolicyCreate { .. } => return Ok(None),
        Action::PolicyUpdate { id, .. } => match tx.policy_get(id).await? {
            Some(p) => serde_json::to_value(p).map_err(ApiErr::internal)?,
            None => return Ok(None),
        },
        Action::ServerUpdate { id, .. } => match tx.server_get(id).await? {
            Some(s) => serde_json::to_value(domain::server_out(space, &s, now))
                .map_err(ApiErr::internal)?,
            None => return Ok(None),
        },
        Action::MemberRole { id, .. } => match tx.member_get(id).await? {
            Some(m) => json!({"login": m.login, "role": m.role}),
            None => return Ok(None),
        },
        Action::CredentialsReset { id, .. } => match tx.member_get(id).await? {
            Some(m) => json!({
                "login": m.login,
                "role": m.role,
                "passwordSet": m.password_hash.is_some(),
                "totpEnabled": m.totp_confirmed,
            }),
            None => return Ok(None),
        },
        Action::SecuritySettings { .. } => {
            serde_json::to_value(ops::security_out(space)).map_err(ApiErr::internal)?
        }
        Action::CaEmergencyRetire { id, .. } => {
            match crate::rotation::list(tx, now)
                .await?
                .into_iter()
                .find(|c| &c.id == id)
            {
                Some(c) => serde_json::to_value(c).map_err(ApiErr::internal)?,
                None => return Ok(None),
            }
        }
    };
    Ok(Some(value))
}

/// Records a pending change in the caller's transaction.
#[allow(clippy::too_many_arguments)]
pub async fn propose(
    tx: &mut dyn Tx,
    space: &SpaceRow,
    author: &MemberRow,
    kind: &str,
    summary: String,
    target_id: Option<String>,
    action: Action,
    shown: Value,
    now: i64,
) -> ApiResult<PendingChange> {
    let before = snapshot(tx, space, &action, now).await?;
    let row = ChangeRow {
        public: PendingChange {
            id: new_id(),
            kind: kind.to_owned(),
            summary,
            target_id,
            author_member_id: author.id.clone(),
            author_login: author.login.clone(),
            created_at: now,
            expires_at: now + space.ext.pending_change_ttl_secs,
            status: PendingChangeStatus::Pending,
            decided_by_member_id: None,
            decided_by_login: None,
            decided_at: None,
            comment: String::new(),
            change: shown,
            before,
        },
        action: serde_json::to_value(&action).map_err(ApiErr::internal)?,
    };
    records::put(tx, KIND_PENDING_CHANGE, &row.public.id, &row, now).await?;
    let record = audit::append(
        tx,
        now,
        AuditDraft::server("change.proposed")
            .details(json!({
                "changeId": row.public.id,
                "kind": row.public.kind,
                "summary": row.public.summary,
                "targetId": row.public.target_id,
                "change": row.public.change,
                "expiresAt": row.public.expires_at,
            }))
            .by(author),
    )
    .await?;
    notify::raise(
        tx,
        now,
        Notice::new(
            "approval.pending",
            SEVERITY_INFO,
            format!(
                "A change by {} waits for a second approval: {}",
                author.login, row.public.summary
            ),
        )
        .member(&author.id)
        .details(json!({"changeId": row.public.id, "kind": row.public.kind, "what": "change"}))
        .audit(&record),
    )
    .await?;
    Ok(row.public)
}

pub async fn list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<PendingChangeQuery>,
) -> ApiResult<Json<Vec<PendingChange>>> {
    auth.audit_reader()?;
    let mut tx = state.store.begin().await?;
    let rows: Vec<ChangeRow> = records::list(tx.as_mut(), KIND_PENDING_CHANGE).await?;
    Ok(Json(
        rows.into_iter()
            .map(|r| r.public)
            .filter(|c| q.status.is_none_or(|s| c.status == s))
            .collect(),
    ))
}

/// A change that can still be decided, under its row lock.
async fn open_change(tx: &mut dyn Tx, id: &str, now: i64) -> ApiResult<ChangeRow> {
    let row: ChangeRow = records::get(tx, KIND_PENDING_CHANGE, id)
        .await?
        .ok_or_else(|| ApiErr::not_found("pending change"))?;
    if row.public.status != PendingChangeStatus::Pending {
        return Err(ApiErr::conflict("this change was already decided"));
    }
    if row.public.expires_at <= now {
        return Err(ApiErr::conflict("this change has expired"));
    }
    Ok(row)
}

fn clean_comment(comment: &str) -> ApiResult<String> {
    let comment = comment.trim();
    if comment.chars().count() > 500 || comment.chars().any(char::is_control) {
        return Err(ApiErr::invalid(
            "the comment must be at most 500 characters without control characters",
        ));
    }
    Ok(comment.to_owned())
}

async fn close(
    tx: &mut dyn Tx,
    mut row: ChangeRow,
    status: PendingChangeStatus,
    by: &MemberRow,
    comment: String,
    audit_kind: &str,
    now: i64,
) -> ApiResult<PendingChange> {
    row.public.status = status;
    row.public.decided_by_member_id = Some(by.id.clone());
    row.public.decided_by_login = Some(by.login.clone());
    row.public.decided_at = Some(now);
    row.public.comment = comment;
    // Nothing of a decided proposal needs to stay runnable.
    row.action = Value::Null;
    records::put(
        tx,
        KIND_PENDING_CHANGE,
        &row.public.id,
        &row,
        row.public.created_at,
    )
    .await?;
    audit::append(
        tx,
        now,
        AuditDraft::server(audit_kind)
            .details(json!({
                "changeId": row.public.id,
                "kind": row.public.kind,
                "summary": row.public.summary,
                "author": row.public.author_login,
                "authorMemberId": row.public.author_member_id,
                "comment": row.public.comment,
            }))
            .by(by),
    )
    .await?;
    Ok(row.public)
}

pub async fn approve(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CommentRequest>,
) -> ApiResult<Json<PendingChange>> {
    auth.admin()?;
    let comment = clean_comment(&req.comment)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let row = open_change(tx.as_mut(), &id, now).await?;
    // The whole point: two different people.
    if row.public.author_member_id == auth.member.id {
        return Err(ApiErr::forbidden(
            "a change is approved by somebody other than its author",
        ));
    }
    // It is applied in the author's name, with the rights the author has
    // now: a demoted or deactivated author's proposal dies with them.
    let author = tx
        .member_get(&row.public.author_member_id)
        .await?
        .filter(|m| m.active && admin::privileged(m.role))
        .ok_or_else(|| {
            ApiErr::conflict("the author of this change is no longer an administrator")
        })?;
    let action: Action = serde_json::from_value(row.action.clone()).map_err(ApiErr::internal)?;
    match action {
        Action::PolicyCreate { input } => {
            admin::apply_policy_create(tx.as_mut(), &author, input, now).await?;
        }
        Action::PolicyUpdate { id, input } => {
            admin::apply_policy_update(tx.as_mut(), &author, &id, input, now).await?;
        }
        Action::ServerUpdate { id, input } => {
            admin::apply_server_update(&state, tx.as_mut(), &mut space, &author, &id, input, now)
                .await?;
        }
        Action::MemberRole { id, role } => {
            admin::apply_member_role(tx.as_mut(), &author, &id, role, now).await?;
        }
        Action::CredentialsReset {
            id,
            password_hash,
            reset_totp,
        } => {
            admin::apply_credentials_reset(
                tx.as_mut(),
                &author,
                &id,
                password_hash,
                reset_totp,
                now,
            )
            .await?;
        }
        Action::SecuritySettings {
            input,
            token_sealed,
        } => {
            ops::apply_security_settings(
                tx.as_mut(),
                &mut space,
                &author,
                input,
                token_sealed,
                now,
            )
            .await?;
        }
        Action::CaEmergencyRetire {
            id,
            fingerprint,
            reason,
        } => {
            crate::rotation::retire_emergency(
                &state,
                tx.as_mut(),
                &mut space,
                &id,
                &fingerprint,
                &reason,
                &author,
                now,
            )
            .await?;
        }
    }
    let change = close(
        tx.as_mut(),
        row,
        PendingChangeStatus::Approved,
        &auth.member,
        comment,
        "change.approved",
        now,
    )
    .await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(change))
}

pub async fn reject(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CommentRequest>,
) -> ApiResult<Json<PendingChange>> {
    auth.admin()?;
    let comment = clean_comment(&req.comment)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = open_change(tx.as_mut(), &id, now).await?;
    if row.public.author_member_id == auth.member.id {
        return Err(ApiErr::forbidden(
            "the author withdraws a change with cancel; rejecting is for the second person",
        ));
    }
    let change = close(
        tx.as_mut(),
        row,
        PendingChangeStatus::Rejected,
        &auth.member,
        comment,
        "change.rejected",
        now,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(change))
}

pub async fn cancel(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<PendingChange>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = open_change(tx.as_mut(), &id, now).await?;
    if row.public.author_member_id != auth.member.id {
        return Err(ApiErr::forbidden("only the author cancels a change"));
    }
    let change = close(
        tx.as_mut(),
        row,
        PendingChangeStatus::Cancelled,
        &auth.member,
        String::new(),
        "change.cancelled",
        now,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(change))
}
