//! Access on request (just-in-time access).
//!
//! A policy with `requiresApproval` gives its subjects nothing by itself. A
//! subject asks for one of its environments or server groups for a stated
//! time with a reason; an approver — an administrator, the owner, or a member
//! the policy names, and never the requester — approves or denies with a
//! comment. An approved request adds its principal to the member's
//! certificates until the grant ends, and no certificate outlives it
//! (`member::issue_certificate` clamps the lifetime). Undecided requests
//! expire (`notify::monitor_tick`); the requester can cancel; an
//! administrator — or, phase 3, an approver of the policy — can end a running
//! grant early (`ACCESS_REQUEST_END`, the same people who may decide; never
//! the requester).
//!
//! Audit kinds: `access.request.create`, `.approved`, `.denied`,
//! `.cancelled`, `.expired`, `.revoked`.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, State};
use jafari_team_proto::listing::ListParams;
use jafari_team_proto::phase2::{
    AccessDecision, AccessRequest, AccessRequestInput, AccessRequestQuery, AccessRequestStatus,
    CommentRequest, RequestableAccess,
};
use jafari_team_proto::phase3_client::AccessCapabilities;
use jafari_team_proto::{Environment, Policy};
use serde_json::json;

use super::listing::{Key, Listed, Lister, listed, opt};
use super::{Auth, Body, Qs, admin};
use crate::AppState;
use crate::audit::{self, AuditDraft};
use crate::domain::{self, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::MemberRow;
use crate::notify::{self, Notice, SEVERITY_INFO, SEVERITY_WARNING};
use crate::policy;
use crate::records::{self, AccessRequestRow, KIND_ACCESS_REQUEST};
use crate::store::Tx;

pub const MIN_REQUEST_SECS: i64 = 5 * 60;
pub const MAX_REQUEST_SECS: i64 = 7 * 86_400;
/// Longest request of a policy that does not set `maxRequestSecs`.
pub const DEFAULT_MAX_REQUEST_SECS: i64 = 8 * 3600;
/// Undecided requests one member may have at a time.
const MAX_PENDING_PER_MEMBER: usize = 10;

fn max_duration(p: &Policy) -> i64 {
    if p.max_request_secs == 0 {
        DEFAULT_MAX_REQUEST_SECS
    } else {
        i64::from(p.max_request_secs)
    }
}

/// Just-in-time policies whose subject the member is.
async fn requestable_policies(tx: &mut dyn Tx, member: &MemberRow) -> ApiResult<Vec<Policy>> {
    Ok(tx
        .policies()
        .await?
        .into_iter()
        .filter(|p| {
            p.enabled
                && p.requires_approval
                && policy::subject_matches(p, &member.id, member.role, &member.idp_groups)
        })
        .collect())
}

pub async fn requestable(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<Vec<RequestableAccess>>> {
    let mut tx = state.store.begin().await?;
    let groups = tx.groups().await?;
    let out = requestable_policies(tx.as_mut(), &auth.member)
        .await?
        .into_iter()
        .map(|p| RequestableAccess {
            max_duration_secs: max_duration(&p) as u32,
            groups: p
                .group_ids
                .iter()
                .filter_map(|id| groups.iter().find(|g| &g.id == id).cloned())
                .collect(),
            policy_id: p.id,
            policy_name: p.name,
            environments: p.environments,
        })
        .collect();
    Ok(Json(out))
}

fn clean_reason(text: &str, what: &str, required: bool) -> ApiResult<String> {
    let text = text.trim();
    if (required && text.is_empty())
        || text.chars().count() > 500
        || text.chars().any(|c| c.is_control() && c != '\n')
    {
        return Err(ApiErr::invalid(format!(
            "{what} must be {}at most 500 characters without control characters",
            if required { "given and " } else { "" }
        )));
    }
    Ok(text.to_owned())
}

pub async fn create(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<AccessRequestInput>,
) -> ApiResult<Json<AccessRequest>> {
    let reason = clean_reason(&input.reason, "the reason", true)?;
    let group_id = input.group_id.filter(|g| !g.is_empty());
    if input.environment.is_some() == group_id.is_some() {
        return Err(ApiErr::invalid(
            "ask for exactly one thing: an environment or a server group",
        ));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    // Serialises the member's own requests (the limit below).
    let member = tx
        .member_lock(&auth.member.id)
        .await?
        .filter(|m| m.active)
        .ok_or_else(ApiErr::unauthorized)?;
    let (principal, group_name) = match (&input.environment, &group_id) {
        (Some(env), _) => (env.principal().to_owned(), None),
        (None, Some(id)) => {
            let group = tx
                .group_get(id)
                .await?
                .ok_or_else(|| ApiErr::invalid("the group does not exist"))?;
            (group.principal, Some(group.name))
        }
        (None, None) => return Err(ApiErr::invalid("nothing was asked for")),
    };
    let duration = i64::from(input.duration_secs);
    // The policy that offers it and allows the longest stay.
    let policy = requestable_policies(tx.as_mut(), &member)
        .await?
        .into_iter()
        .filter(|p| match (&input.environment, &group_id) {
            (Some(env), _) => p.environments.contains(env),
            (None, Some(id)) => p.group_ids.contains(id),
            (None, None) => false,
        })
        .max_by_key(max_duration)
        .ok_or_else(|| ApiErr::no_access("no policy lets you request this access"))?;
    if duration < MIN_REQUEST_SECS || duration > max_duration(&policy) {
        return Err(ApiErr::invalid(format!(
            "the duration must be between {MIN_REQUEST_SECS} and {} seconds",
            max_duration(&policy)
        )));
    }
    let mine: Vec<AccessRequestRow> =
        records::list::<AccessRequestRow>(tx.as_mut(), KIND_ACCESS_REQUEST)
            .await?
            .into_iter()
            .filter(|r| {
                r.member_id == member.id
                    && r.status == AccessRequestStatus::Pending
                    && r.expires_at > now
            })
            .collect();
    if mine.iter().any(|r| r.principal == principal) {
        return Err(ApiErr::conflict(
            "you already have a pending request for this access",
        ));
    }
    if mine.len() >= MAX_PENDING_PER_MEMBER {
        return Err(ApiErr::conflict(
            "you have too many pending requests: cancel one first",
        ));
    }
    let row = AccessRequest {
        id: new_id(),
        member_id: member.id.clone(),
        member_login: member.login.clone(),
        policy_id: policy.id.clone(),
        policy_name: policy.name.clone(),
        environment: input.environment,
        group_id,
        principal,
        duration_secs: input.duration_secs,
        reason,
        status: AccessRequestStatus::Pending,
        created_at: now,
        expires_at: now + space.ext.access_request_ttl_secs,
        decided_by_member_id: None,
        decided_by_login: None,
        decided_at: None,
        comment: String::new(),
        grant_expires_at: None,
        group_name,
    };
    records::put(tx.as_mut(), KIND_ACCESS_REQUEST, &row.id, &row, now).await?;
    let record = audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("access.request.create")
            .member(&member)
            .details(details(&row)),
    )
    .await?;
    notify::raise(
        tx.as_mut(),
        now,
        Notice::new(
            "approval.pending",
            SEVERITY_INFO,
            format!(
                "{} asks for access `{}` for {} min",
                member.login,
                row.principal,
                row.duration_secs / 60
            ),
        )
        .member(&member.id)
        .details(
            json!({"requestId": row.id, "what": "access", "principal": row.principal,
                        "reason": row.reason, "policy": row.policy_name}),
        )
        .audit(&record),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(row))
}

fn details(r: &AccessRequest) -> serde_json::Value {
    json!({
        "requestId": r.id,
        "policyId": r.policy_id,
        "policy": r.policy_name,
        "principal": r.principal,
        "environment": r.environment,
        "groupId": r.group_id,
        "durationSecs": r.duration_secs,
        "reason": r.reason,
        "comment": r.comment,
        "grantExpiresAt": r.grant_expires_at,
    })
}

/// Whether `member` decides requests of this policy. The requester is ruled
/// out separately, per request.
pub(crate) fn is_approver(member: &MemberRow, policy: Option<&Policy>) -> bool {
    admin::privileged(member.role)
        || policy.is_some_and(|p| p.approver_member_ids.contains(&member.id))
}

/// What the store says a request is now: an undecided one past its time is
/// expired even before the worker has written that down.
fn current(mut r: AccessRequest, now: i64) -> AccessRequest {
    if r.status == AccessRequestStatus::Pending && r.expires_at <= now {
        r.status = AccessRequestStatus::Expired;
    }
    r
}

/// Status of a request as its tag in [`jafari_team_proto::listing::Paged::counts`].
fn status_tag(s: AccessRequestStatus) -> &'static str {
    match s {
        AccessRequestStatus::Pending => "pending",
        AccessRequestStatus::Approved => "approved",
        AccessRequestStatus::Denied => "denied",
        AccessRequestStatus::Cancelled => "cancelled",
        AccessRequestStatus::Expired => "expired",
        AccessRequestStatus::Revoked => "revoked",
    }
}

/// How the access-request tables are paged (`AccessRequestQuery` documents
/// filters, sorts and tags). `names` (member id → display name) widens the
/// search to the requester's name: given to administrators only, who can
/// list the members anyway.
fn request_lister<'a>(
    q: AccessRequestQuery,
    names: HashMap<String, String>,
    now: i64,
) -> Lister<'a, AccessRequest> {
    Lister::new()
        .filter(move |r: &AccessRequest| {
            q.status.is_none_or(|s| r.status == s)
                && q.member_id.as_ref().is_none_or(|m| &r.member_id == m)
                && q.id.as_ref().is_none_or(|id| &r.id == id)
        })
        .search(move |r| {
            let mut texts = vec![
                r.member_login.clone(),
                r.principal.clone(),
                opt(r.group_name.as_deref()),
                r.policy_name.clone(),
                r.reason.clone(),
                r.comment.clone(),
                opt(r.decided_by_login.as_deref()),
            ];
            texts.extend(names.get(&r.member_id).cloned());
            texts
        })
        .sort("requested", |r| Key::num(r.created_at))
        .sort("member", |r| Key::text(&r.member_login))
        // The order of the status picker: undecided first.
        .sort("status", |r| Key::num(r.status as i64))
        .sort("expires", |r| Key::num(r.expires_at))
        .sort("decided", |r| Key::opt_num(r.decided_at))
        .sort("until", |r| Key::opt_num(r.grant_expires_at))
        .tags(move |r, t| {
            t.add(status_tag(r.status));
            t.add_if(
                r.status == AccessRequestStatus::Approved
                    && r.grant_expires_at.is_some_and(|end| end > now),
                "running",
            );
        })
}

/// Display names by member id for [`request_lister`]'s search, when the
/// caller may read them (an administrator); empty otherwise.
async fn member_names(tx: &mut dyn Tx, caller: &MemberRow) -> ApiResult<HashMap<String, String>> {
    if !admin::privileged(caller.role) {
        return Ok(HashMap::new());
    }
    Ok(tx
        .members()
        .await?
        .into_iter()
        .map(|m| (m.id, m.display_name))
        .collect())
}

/// `GET /api/v1/access/requests[?scope=…][&page=…]`. The scope picks the
/// list; paged, `AccessRequestQuery`'s filters narrow it further (unpaged,
/// they are ignored here as before).
pub async fn my_requests(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<AccessRequestQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<AccessRequest>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let all: Vec<AccessRequestRow> = records::list(tx.as_mut(), KIND_ACCESS_REQUEST).await?;
    let out: Vec<AccessRequest> = match q.scope.as_deref().unwrap_or("mine") {
        "mine" => all
            .into_iter()
            .filter(|r| r.member_id == auth.member.id)
            .map(|r| current(r, now))
            .collect(),
        "approve" => {
            let policies = tx.policies().await?;
            all.into_iter()
                .filter(|r| {
                    r.status == AccessRequestStatus::Pending
                        && r.expires_at > now
                        && r.member_id != auth.member.id
                        && is_approver(&auth.member, policies.iter().find(|p| p.id == r.policy_id))
                })
                .collect()
        }
        // Phase 3: running grants of others the caller may end early.
        "granted" => {
            let policies = tx.policies().await?;
            all.into_iter()
                .filter(|r| {
                    r.status == AccessRequestStatus::Approved
                        && r.grant_expires_at.is_some_and(|end| end > now)
                        && r.member_id != auth.member.id
                        && is_approver(&auth.member, policies.iter().find(|p| p.id == r.policy_id))
                })
                .collect()
        }
        _ => {
            return Err(ApiErr::invalid(
                "the scope must be `mine`, `approve` or `granted`",
            ));
        }
    };
    let names = if p.page.is_some() {
        member_names(tx.as_mut(), &auth.member).await?
    } else {
        HashMap::new()
    };
    listed(out, &p, request_lister(q, names, now))
}

/// A request under its row lock.
async fn locked(tx: &mut dyn Tx, id: &str) -> ApiResult<AccessRequestRow> {
    records::get::<AccessRequestRow>(tx, KIND_ACCESS_REQUEST, id)
        .await?
        .ok_or_else(|| ApiErr::not_found("access request"))
}

fn must_be_pending(r: &AccessRequest, now: i64) -> ApiResult<()> {
    if r.status != AccessRequestStatus::Pending {
        return Err(ApiErr::conflict("this request was already decided"));
    }
    if r.expires_at <= now {
        return Err(ApiErr::conflict("this request has expired"));
    }
    Ok(())
}

async fn save(tx: &mut dyn Tx, r: &AccessRequest) -> ApiResult<()> {
    records::put(tx, KIND_ACCESS_REQUEST, &r.id, r, r.created_at).await?;
    Ok(())
}

pub async fn cancel(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<AccessRequest>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut row = locked(tx.as_mut(), &id).await?;
    // Somebody else's request does not exist for the caller.
    if row.member_id != auth.member.id {
        return Err(ApiErr::not_found("access request"));
    }
    must_be_pending(&row, now)?;
    row.status = AccessRequestStatus::Cancelled;
    row.decided_at = Some(now);
    save(tx.as_mut(), &row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("access.request.cancelled")
            .member(&auth.member)
            .details(details(&row)),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(row))
}

pub async fn decide(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(decision): Body<AccessDecision>,
) -> ApiResult<Json<AccessRequest>> {
    let comment = clean_reason(&decision.comment, "the comment", false)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut row = locked(tx.as_mut(), &id).await?;
    let policy = tx.policy_get(&row.policy_id).await?;
    // Who may not even know the request exists gets the same answer as for
    // one that does not.
    if !is_approver(&auth.member, policy.as_ref()) && row.member_id != auth.member.id {
        return Err(ApiErr::not_found("access request"));
    }
    // Nobody approves their own access, whatever their role.
    if row.member_id == auth.member.id {
        return Err(ApiErr::forbidden(
            "a request is decided by somebody other than the requester",
        ));
    }
    must_be_pending(&row, now)?;
    let requester = tx.member_get(&row.member_id).await?;
    if decision.approve {
        // Approving says "this policy, as it is now, for this person, as
        // they are now": anything that changed since voids the request.
        let policy = policy
            .as_ref()
            .filter(|p| p.enabled && p.requires_approval)
            .ok_or_else(|| ApiErr::conflict("the policy of this request no longer offers it"))?;
        let requester = requester
            .as_ref()
            .filter(|m| m.active)
            .ok_or_else(|| ApiErr::conflict("the requester is no longer an active member"))?;
        let groups = tx.groups().await?;
        if !policy::subject_matches(policy, &requester.id, requester.role, &requester.idp_groups)
            || !policy::policy_principals(policy, &groups).contains(&row.principal)
            || i64::from(row.duration_secs) > max_duration(policy)
        {
            return Err(ApiErr::conflict(
                "the policy of this request no longer offers it",
            ));
        }
        row.status = AccessRequestStatus::Approved;
        row.grant_expires_at = Some(now + i64::from(row.duration_secs));
    } else {
        row.status = AccessRequestStatus::Denied;
    }
    row.decided_by_member_id = Some(auth.member.id.clone());
    row.decided_by_login = Some(auth.member.login.clone());
    row.decided_at = Some(now);
    row.comment = comment;
    save(tx.as_mut(), &row).await?;
    let mut draft = AuditDraft::server(if decision.approve {
        "access.request.approved"
    } else {
        "access.request.denied"
    })
    .details(details(&row))
    .by(&auth.member);
    if let Some(m) = &requester {
        draft = draft.member(m);
    }
    let record = audit::append(tx.as_mut(), now, draft).await?;
    if decision.approve && reaches_production(tx.as_mut(), &row).await? {
        notify::raise(
            tx.as_mut(),
            now,
            Notice::new(
                "access.production_granted",
                SEVERITY_WARNING,
                format!(
                    "{} approved production access `{}` for {} ({} min)",
                    auth.member.login,
                    row.principal,
                    row.member_login,
                    row.duration_secs / 60
                ),
            )
            .member(&row.member_id)
            .details(json!({"requestId": row.id, "principal": row.principal,
                            "approvedBy": auth.member.login, "reason": row.reason,
                            "grantExpiresAt": row.grant_expires_at, "standing": false}))
            .audit(&record),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Json(row))
}

/// The principal is the production environment's, or one a production
/// server accepts.
async fn reaches_production(tx: &mut dyn Tx, r: &AccessRequest) -> ApiResult<bool> {
    if r.principal == Environment::Production.principal() {
        return Ok(true);
    }
    Ok(tx.servers().await?.iter().any(|s| {
        s.environment == Environment::Production
            && s.os_users
                .iter()
                .any(|u| u.principals.contains(&r.principal))
    }))
}

/// `GET /api/v1/admin/access-requests[?page=…]`: every request, newest
/// first. Unpaged, `status` and `memberId` filter the whole list as before;
/// paged, they (and `id`) are filters of the page while the counts and
/// `unfiltered` cover every request.
pub async fn admin_list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<AccessRequestQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<AccessRequest>> {
    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let all: Vec<AccessRequestRow> = records::list(tx.as_mut(), KIND_ACCESS_REQUEST).await?;
    let rows = all.into_iter().map(|r| current(r, now));
    if p.page.is_none() {
        return Ok(Listed::All(
            rows.filter(|r| q.status.is_none_or(|s| r.status == s))
                .filter(|r| q.member_id.as_ref().is_none_or(|m| &r.member_id == m))
                .collect(),
        ));
    }
    let names = member_names(tx.as_mut(), &auth.member).await?;
    listed(rows.collect(), &p, request_lister(q, names, now))
}

pub async fn admin_revoke(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CommentRequest>,
) -> ApiResult<Json<AccessRequest>> {
    auth.admin()?;
    let comment = clean_reason(&req.comment, "the comment", false)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = locked(tx.as_mut(), &id).await?;
    let row = end_running_grant(tx.as_mut(), row, &auth.member, "admin", comment, now).await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// Ends an approved grant now: no new certificate carries its principal
/// (the certificates already issued live to their own end, never past the
/// grant's original end).
async fn end_running_grant(
    tx: &mut dyn Tx,
    mut row: AccessRequest,
    by: &MemberRow,
    via: &str,
    comment: String,
    now: i64,
) -> ApiResult<AccessRequest> {
    if row.status != AccessRequestStatus::Approved
        || row.grant_expires_at.is_none_or(|end| end <= now)
    {
        return Err(ApiErr::conflict("this request has no running grant"));
    }
    row.status = AccessRequestStatus::Revoked;
    row.grant_expires_at = Some(now);
    if !comment.is_empty() {
        row.comment = comment;
    }
    save(tx, &row).await?;
    let mut details = details(&row);
    details["via"] = json!(via);
    let mut draft = AuditDraft::server("access.request.revoked")
        .details(details)
        .by(by);
    if let Some(m) = tx.member_get(&row.member_id).await? {
        draft = draft.member(&m);
    }
    audit::append(tx, now, draft).await?;
    Ok(row)
}

/// Phase 3: whether the caller decides access requests — the server's truth
/// for the «Запросы на одобрение» button, before any request has arrived.
pub async fn capabilities(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<AccessCapabilities>> {
    if admin::privileged(auth.member.role) {
        return Ok(Json(AccessCapabilities { approver: true }));
    }
    let mut tx = state.store.begin().await?;
    let approver = tx.policies().await?.iter().any(|p| {
        p.enabled && p.requires_approval && p.approver_member_ids.contains(&auth.member.id)
    });
    Ok(Json(AccessCapabilities { approver }))
}

/// Phase 3: an approver ends a running grant early. The same people who may
/// decide requests of the policy (TD-020) — admins, the owner, members the
/// policy names now — and never the requester, so that a grant is never
/// "managed" by the person it benefits.
pub async fn end_grant(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CommentRequest>,
) -> ApiResult<Json<AccessRequest>> {
    let comment = clean_reason(&req.comment, "the comment", false)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = locked(tx.as_mut(), &id).await?;
    let policy = tx.policy_get(&row.policy_id).await?;
    if !is_approver(&auth.member, policy.as_ref()) && row.member_id != auth.member.id {
        return Err(ApiErr::not_found("access request"));
    }
    if row.member_id == auth.member.id {
        return Err(ApiErr::forbidden(
            "a grant is ended by an approver, not by the requester",
        ));
    }
    let row = end_running_grant(tx.as_mut(), row, &auth.member, "approver", comment, now).await?;
    tx.commit().await?;
    Ok(Json(row))
}
