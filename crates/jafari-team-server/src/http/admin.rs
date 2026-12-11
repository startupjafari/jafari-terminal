//! Administration of the space. Every handler states who may call it first;
//! every change is written to the audit log in the same transaction.
//!
//! Roles: the owner does everything; an admin manages members, devices, the
//! catalog, policies and revocations, but cannot touch owners and admins,
//! grant those roles, or change the space settings (the SIEM export must stay
//! out of an admin's reach, threat T3); an auditor only reads the audit log
//! and presence.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jafari_team_proto::Environment;
use jafari_team_proto::listing::{ListParams, MemberListQuery};
use jafari_team_proto::phase2::BREAK_GLASS_PRINCIPAL;
use jafari_team_proto::server_ext::{ResetCredentialsRequest, ServerGroupInput};
use jafari_team_proto::{
    AuditQuery, AuditRecord, AuditVerification, CaInfo, Device, DeviceStatus, EnrollmentToken,
    Member, MemberInput, MemberPatch, OsUser, Page, Policy, PolicyInput, PresenceEntry, Revocation,
    RevocationKind, RevocationRequest, Role, ServerGroup, SpaceSettings, TeamServer,
    TeamServerInput,
};
use serde_json::json;

use super::access;
use super::changes::{self, Action};
use super::listing::{Key, Listed, Lister, listed};
use super::{Auth, Body, Qs, oidc};
use crate::audit::{self, AuditDraft};
use crate::domain::{
    self, ENROLL_PREFIX, ENROLL_TOKEN_TTL_SECS, MAX_SESSION_TTL_SECS, MIN_SESSION_TTL_SECS,
    PRESENCE_TTL_SECS, new_id,
};
use crate::error::{ApiErr, ApiResult};
use crate::model::{
    AuditFilter, EnrollTokenRow, MemberExt, MemberRow, OidcConfig, ServerExt, ServerRow,
    SiemConfig, SpaceRow,
};
use crate::notify::{self, Notice, SEVERITY_CRITICAL, SEVERITY_WARNING};
use crate::policy::{self, Cidr};
use crate::store::Tx;
use crate::{AppState, crypto, password, rotation};

pub fn clean_text(s: &str, max: usize, what: &str) -> ApiResult<String> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > max || s.chars().any(char::is_control) {
        return Err(ApiErr::invalid(format!(
            "{what} must be 1–{max} characters without control characters"
        )));
    }
    Ok(s.to_owned())
}

// ───────────────────────── members ─────────────────────────

/// `GET /api/v1/admin/members[?page=…]`: the whole list, or a page of it
/// (`MemberListQuery` documents the filters, sort columns and tags).
pub async fn members(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<MemberListQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<Member>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let rows: Vec<Member> = tx.members().await?.iter().map(domain::member_out).collect();
    let privileged = |m: &Member| matches!(m.role, Role::Owner | Role::Admin);
    let lister = Lister::new()
        .filter(move |m: &Member| f.role.is_none_or(|r| m.role == r))
        .filter(move |m: &Member| f.active.is_none_or(|a| m.active == a))
        .search(|m| {
            let mut texts = vec![m.login.clone(), m.email.clone(), m.display_name.clone()];
            texts.extend(m.idp_groups.iter().cloned());
            texts
        })
        .sort("name", |m| Key::text(&m.display_name))
        .sort("role", |m| Key::num(role_rank(m.role)))
        .sort("status", |m| Key::flag(m.active))
        .sort("seen", |m| Key::opt_num(m.last_seen_at))
        .tags(move |m, t| {
            t.add(if m.active { "active" } else { "inactive" });
            t.add_if(m.active && privileged(m), "privileged");
            t.add_if(m.active && m.role == Role::Owner, "owner");
            t.add_if(m.active && m.last_seen_at.is_none(), "never");
        });
    listed(rows, &p, lister)
}

/// Owner, admin, member, auditor: the order of the role picker and of the admin's sort.
fn role_rank(role: Role) -> i64 {
    match role {
        Role::Owner => 0,
        Role::Admin => 1,
        Role::Member => 2,
        Role::Auditor => 3,
    }
}

pub async fn member_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Member>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let m = tx
        .member_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    Ok(Json(domain::member_out(&m)))
}

pub fn privileged(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Admin)
}

/// Only the owner hands out, takes away or manages the roles that can change
/// access for everyone.
fn may_manage(actor: &MemberRow, target_role: Role) -> ApiResult<()> {
    if privileged(target_role) && actor.role != Role::Owner {
        Err(ApiErr::forbidden(
            "only the owner manages owners and administrators",
        ))
    } else {
        Ok(())
    }
}

/// Active owners and administrators: the people who can approve a
/// four-eyes change.
async fn active_privileged(tx: &mut dyn Tx) -> ApiResult<usize> {
    Ok(tx
        .members()
        .await?
        .iter()
        .filter(|m| m.active && privileged(m.role))
        .count())
}

async fn hash_initial(initial: String) -> ApiResult<String> {
    if initial.chars().count() < password::MIN_INITIAL_PASSWORD_LEN
        || initial.len() > password::MAX_PASSWORD_LEN
    {
        return Err(ApiErr::invalid(
            "the initial password must be at least 8 characters",
        ));
    }
    Ok(
        tokio::task::spawn_blocking(move || password::hash_password(&initial))
            .await
            .map_err(ApiErr::internal)??,
    )
}

pub async fn member_create(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<MemberInput>,
) -> ApiResult<Json<Member>> {
    auth.admin()?;
    may_manage(&auth.member, req.role)?;
    let login = req.login.trim().to_owned();
    // The login is a part of certificate key ids (`<login>@space/device/42`).
    if !policy::valid_name(&login) || login.len() > 32 || login != login.to_ascii_lowercase() {
        return Err(ApiErr::invalid(
            "the login must be 1–32 lowercase letters, digits, `-`, `_` or `.`",
        ));
    }
    let email = clean_text(&req.email, 254, "the email")?;
    if !email.contains('@') || email.contains(char::is_whitespace) {
        return Err(ApiErr::invalid("the email is not an email address"));
    }
    let display_name = if req.display_name.trim().is_empty() {
        login.clone()
    } else {
        clean_text(&req.display_name, 128, "the display name")?
    };
    let password_hash = match req.initial_password.filter(|p| !p.is_empty()) {
        Some(p) => Some(hash_initial(p).await?),
        None => None,
    };

    let now = state.now();
    let mut tx = state.store.begin().await?;
    if tx.member_by_login(&login).await?.is_some() {
        return Err(ApiErr::conflict("this login is taken"));
    }
    if tx.member_by_email(&email).await?.is_some() {
        return Err(ApiErr::conflict("a member with this email exists"));
    }
    let row = MemberRow {
        id: new_id(),
        login,
        email,
        display_name,
        role: req.role,
        active: true,
        idp_groups: Vec::new(),
        created_at: now,
        last_seen_at: None,
        must_change_password: password_hash.is_some(),
        password_hash,
        totp_secret_sealed: None,
        totp_confirmed: false,
        totp_last_step: 0,
        oidc_subject: None,
        ext: MemberExt::default(),
    };
    tx.member_insert(&row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.create")
            .member(&row)
            .details(json!({
                "role": row.role,
                "email": row.email,
                "localAccount": row.password_hash.is_some(),
            }))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(domain::member_out(&row)))
}

async fn active_owners(tx: &mut dyn Tx) -> ApiResult<usize> {
    Ok(tx
        .members()
        .await?
        .iter()
        .filter(|m| m.active && m.role == Role::Owner)
        .count())
}

/// Changes a member's role. The caller holds the member's row lock through
/// the transaction it passes in.
pub async fn apply_member_role(
    tx: &mut dyn Tx,
    actor: &MemberRow,
    id: &str,
    role: Role,
    now: i64,
) -> ApiResult<MemberRow> {
    let mut member = tx
        .member_lock(id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    may_manage(actor, member.role)?;
    may_manage(actor, role)?;
    // Nobody edits their own role, so the space cannot lose its last owner
    // by a slip and an admin cannot be talked into self-promotion.
    if member.id == actor.id {
        return Err(ApiErr::forbidden("you cannot change your own role"));
    }
    let before = member.role;
    if before == role {
        return Ok(member);
    }
    if before == Role::Owner && member.active && active_owners(tx).await? <= 1 {
        return Err(ApiErr::conflict(
            "the space must keep at least one active owner",
        ));
    }
    member.role = role;
    tx.member_update(&member).await?;
    audit::append(
        tx,
        now,
        AuditDraft::server("member.update")
            .member(&member)
            .details(json!({
                "role": member.role,
                "previousRole": before,
                "displayName": member.display_name,
            }))
            .by(actor),
    )
    .await?;
    Ok(member)
}

pub async fn member_patch(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(patch): Body<MemberPatch>,
) -> ApiResult<Response> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    // Deactivation revokes devices, which moves the KRL version.
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut member = tx
        .member_lock(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    may_manage(&auth.member, member.role)?;
    let before = member.clone();
    let myself = member.id == auth.member.id;

    if let Some(role) = patch.role.filter(|r| *r != member.role) {
        may_manage(&auth.member, role)?;
        if myself {
            return Err(ApiErr::forbidden("you cannot change your own role"));
        }
        // Four-eyes (T3): a new administrator can change access for everyone.
        if space.ext.four_eyes && privileged(role) {
            if patch.display_name.is_some() || patch.active.is_some() {
                return Err(ApiErr::invalid(
                    "with four-eyes on, a role change to admin or owner is sent on its own",
                ));
            }
            let change = changes::propose(
                tx.as_mut(),
                &space,
                &auth.member,
                "member.role",
                format!(
                    "member {}: role {:?} -> {:?}",
                    member.login, member.role, role
                )
                .to_lowercase(),
                Some(member.id.clone()),
                Action::MemberRole {
                    id: member.id.clone(),
                    role,
                },
                json!({"memberId": member.id, "login": member.login, "role": role,
                       "previousRole": member.role}),
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(changes::accepted(change));
        }
        member = apply_member_role(tx.as_mut(), &auth.member, &id, role, now).await?;
    }
    if let Some(name) = &patch.display_name {
        let name = clean_text(name, 128, "the display name")?;
        if name != member.display_name {
            member.display_name = name;
            tx.member_update(&member).await?;
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("member.update")
                    .member(&member)
                    .details(json!({
                        "role": member.role,
                        "previousRole": member.role,
                        "displayName": member.display_name,
                    }))
                    .by(&auth.member),
            )
            .await?;
        }
    }
    if let Some(active) = patch.active.filter(|a| *a != member.active) {
        if myself {
            return Err(ApiErr::forbidden("you cannot deactivate yourself"));
        }
        if !active {
            if before.role == Role::Owner && active_owners(tx.as_mut()).await? <= 1 {
                return Err(ApiErr::conflict(
                    "the space must keep at least one active owner",
                ));
            }
            // With four-eyes on, somebody must be left to approve.
            if space.ext.four_eyes
                && privileged(member.role)
                && active_privileged(tx.as_mut()).await? <= 2
            {
                return Err(ApiErr::conflict(
                    "with four-eyes on, the space must keep two active administrators",
                ));
            }
            // Offboarding (T4).
            domain::offboard(
                tx.as_mut(),
                &mut space,
                &mut member,
                Some(&auth.member),
                "admin",
                now,
            )
            .await?;
        } else {
            member.active = true;
            tx.member_update(&member).await?;
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("member.activate")
                    .member(&member)
                    .by(&auth.member),
            )
            .await?;
        }
    }
    tx.commit().await?;
    Ok(Json(domain::member_out(&member)).into_response())
}

/// A reset that leaves the administrator holding both of the member's
/// factors: the two were reset together, or one within a day of the other.
const FULL_RESET_WINDOW_SECS: i64 = 86_400;

/// Resets credentials of a local account. See
/// `jafari_team_proto::server_ext::ResetCredentialsRequest` for the rules.
pub async fn apply_credentials_reset(
    tx: &mut dyn Tx,
    actor: &MemberRow,
    id: &str,
    password_hash: Option<String>,
    reset_totp: bool,
    now: i64,
) -> ApiResult<MemberRow> {
    let mut member = tx
        .member_lock(id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    may_manage(actor, member.role)?;
    let full = is_full_reset(&member, password_hash.is_some(), reset_totp, now);
    if password_hash.is_some() {
        member.password_hash = password_hash.clone();
        member.must_change_password = true;
        member.ext.password_reset_at = Some(now);
    }
    if reset_totp {
        // The member enrols again themselves, at their next sign-in.
        member.totp_secret_sealed = None;
        member.totp_confirmed = false;
        member.totp_last_step = 0;
        member.ext.totp_reset_at = Some(now);
    }
    // Security keys are the same second factor as TOTP (TD-024): a reset of
    // the second factor removes them too.
    let keys_removed = if reset_totp {
        member.ext.webauthn_challenges.clear();
        std::mem::take(&mut member.ext.webauthn).len()
    } else {
        0
    };
    member.ext.reset_by = Some(actor.id.clone());
    member.ext.first_login_after_reset = true;
    tx.member_update(&member).await?;
    // Whatever was reset, nobody stays signed in on the old credentials.
    tx.sessions_revoke_for_member(&member.id, now).await?;
    let details = json!({
        "password": password_hash.is_some(),
        "totp": reset_totp,
        "webauthnKeysRemoved": keys_removed,
        "full": full,
    });
    if keys_removed > 0 {
        audit::append(
            tx,
            now,
            AuditDraft::server("member.webauthn.reset")
                .member(&member)
                .details(json!({"keysRemoved": keys_removed}))
                .by(actor),
        )
        .await?;
    }
    let record = audit::append(
        tx,
        now,
        AuditDraft::server("member.credentials.reset")
            .member(&member)
            .details(details.clone())
            .by(actor),
    )
    .await?;
    notify::raise(
        tx,
        now,
        Notice::new(
            "member.credentials.reset",
            if full {
                SEVERITY_CRITICAL
            } else {
                SEVERITY_WARNING
            },
            if full {
                format!(
                    "{} reset BOTH the password and the second factor of {}",
                    actor.login, member.login
                )
            } else {
                format!("{} reset credentials of {}", actor.login, member.login)
            },
        )
        .member(&member.id)
        .details(json!({"by": actor.login, "byMemberId": actor.id, "reset": details}))
        .audit(&record),
    )
    .await?;
    Ok(member)
}

fn is_full_reset(member: &MemberRow, password: bool, totp: bool, now: i64) -> bool {
    let recent = |t: Option<i64>| t.is_some_and(|t| now - t < FULL_RESET_WINDOW_SECS);
    // An account without a second factor yet has only the password.
    (password && (totp || !member.totp_confirmed || recent(member.ext.totp_reset_at)))
        || (totp && recent(member.ext.password_reset_at))
}

/// `POST …/reset-credentials`: a new initial password and/or a cleared TOTP
/// enrolment; always ends the member's sessions.
pub async fn member_reset(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<ResetCredentialsRequest>,
) -> ApiResult<Response> {
    auth.admin()?;
    if req.initial_password.is_empty() && !req.reset_totp {
        return Err(ApiErr::invalid(
            "nothing to reset: give an initial password, set resetTotp, or both",
        ));
    }
    let hash = if req.initial_password.is_empty() {
        None
    } else {
        Some(hash_initial(req.initial_password).await?)
    };
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space_locked(tx.as_mut()).await?;
    let member = tx
        .member_lock(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    may_manage(&auth.member, member.role)?;
    if member.id == auth.member.id {
        return Err(ApiErr::forbidden(
            "you cannot reset your own credentials here; change your password instead",
        ));
    }
    let full = is_full_reset(&member, hash.is_some(), req.reset_totp, now);
    // Four-eyes (T3): one administrator alone must not be able to walk into
    // another administrator's account, or fully into anybody's.
    if space.ext.four_eyes && (privileged(member.role) || full) {
        let change = changes::propose(
            tx.as_mut(),
            &space,
            &auth.member,
            "member.credentials.reset",
            format!(
                "member {}: reset {}",
                member.login,
                match (hash.is_some(), req.reset_totp) {
                    (true, true) => "password and second factor",
                    (true, false) => "password",
                    _ => "second factor",
                }
            ),
            Some(member.id.clone()),
            Action::CredentialsReset {
                id: member.id.clone(),
                password_hash: hash.clone(),
                reset_totp: req.reset_totp,
            },
            json!({"memberId": member.id, "login": member.login,
                   "password": hash.is_some(), "totp": req.reset_totp, "full": full}),
            now,
        )
        .await?;
        tx.commit().await?;
        return Ok(changes::accepted(change));
    }
    let member =
        apply_credentials_reset(tx.as_mut(), &auth.member, &id, hash, req.reset_totp, now).await?;
    tx.commit().await?;
    Ok(Json(domain::member_out(&member)).into_response())
}

// ───────────────────────── devices ─────────────────────────

/// `GET /api/v1/admin/devices[?page=…]`: the whole list, or a page of it
/// (`DeviceListQuery` documents the filters, sort columns and tags).
/// `memberId` narrows the list itself (the KPI counts are that member's);
/// `status` is a filter of the table.
pub async fn devices(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::DeviceListQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<Device>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let rows: Vec<Device> = match &f.member_id {
        Some(id) => tx.devices_for_member(id).await?,
        None => tx.devices().await?,
    }
    .iter()
    .map(domain::device_out)
    .collect();
    let status = f.status;
    if p.page.is_none() {
        // The whole list keeps its old meaning: `status` filters it.
        return Ok(Listed::All(
            rows.into_iter()
                .filter(|d| status.is_none_or(|s| d.status == s))
                .collect(),
        ));
    }
    // The owner's login and name: the search and the `member` sort look at them.
    let owners: std::collections::HashMap<String, (String, String)> = tx
        .members()
        .await?
        .into_iter()
        .map(|m| (m.id, (m.login, m.display_name)))
        .collect();
    let owners = &owners;
    let lister = Lister::new()
        .filter(move |d: &Device| status.is_none_or(|s| d.status == s))
        .search(move |d| {
            let mut texts = vec![d.name.clone(), d.platform.clone(), d.fingerprint.clone()];
            if let Some((login, name)) = owners.get(&d.member_id) {
                texts.extend([login.clone(), name.clone()]);
            }
            texts
        })
        .sort("name", |d| Key::text(&d.name))
        .sort("member", move |d| {
            Key::text(
                owners
                    .get(&d.member_id)
                    .map_or(&d.member_id, |(_, name)| name),
            )
        })
        .sort("status", |d| Key::num(device_status_rank(d.status)))
        .sort("cert", |d| Key::opt_num(d.last_certificate_at))
        .tags(|d, t| t.add(device_status_tag(d.status)));
    listed(rows, &p, lister)
}

/// Pending, active, disabled: what needs a decision first (the devices' sort).
pub(crate) fn device_status_rank(status: DeviceStatus) -> i64 {
    match status {
        DeviceStatus::Pending => 0,
        DeviceStatus::Active => 1,
        DeviceStatus::Disabled => 2,
    }
}

/// The KPI tag of a device's status (`Paged::counts`).
pub(crate) fn device_status_tag(status: DeviceStatus) -> &'static str {
    match status {
        DeviceStatus::Pending => "pending",
        DeviceStatus::Active => "active",
        DeviceStatus::Disabled => "disabled",
    }
}

pub async fn device_approve(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Device>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut device = tx
        .device_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("device"))?;
    match device.status {
        DeviceStatus::Active => return Ok(Json(domain::device_out(&device))),
        // A disabled key is in the revocation list for good.
        DeviceStatus::Disabled => {
            return Err(ApiErr::conflict(
                "a disabled device cannot be approved; the member registers a new key",
            ));
        }
        DeviceStatus::Pending => {}
    }
    device.status = DeviceStatus::Active;
    tx.device_update(&device).await?;
    let mut draft = AuditDraft::server("device.approve")
        .device(&device.id)
        .details(json!({"name": device.name, "fingerprint": device.fingerprint}))
        .by(&auth.member);
    if let Some(owner) = tx.member_get(&device.member_id).await? {
        draft = draft.member(&owner);
    }
    audit::append(tx.as_mut(), now, draft).await?;
    tx.commit().await?;
    Ok(Json(domain::device_out(&device)))
}

pub async fn device_disable(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Device>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let device = tx
        .device_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("device"))?;
    if device.status != DeviceStatus::Disabled {
        domain::revoke(
            tx.as_mut(),
            &mut space,
            RevocationKind::Device,
            &device.id,
            "device disabled",
            Some(&auth.member),
            now,
        )
        .await?;
    }
    let device = tx
        .device_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("device"))?;
    tx.commit().await?;
    Ok(Json(domain::device_out(&device)))
}

// ───────────────────────── server groups ─────────────────────────

/// `GET /api/v1/admin/groups[?page=…]`: the bare groups, or a page of
/// `ServerGroupRow`s that also carry how many servers and policies refer
/// to each group (`ServerGroupRow` documents the sort columns and counts).
pub async fn groups(
    State(state): State<AppState>,
    auth: Auth,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Response> {
    use jafari_team_proto::listing::ServerGroupRow;

    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let groups = tx.groups().await?;
    if p.page.is_none() {
        return Ok(Json(groups).into_response());
    }
    let servers = tx.servers().await?;
    let policies = tx.policies().await?;
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let rows: Vec<ServerGroupRow> = groups
        .iter()
        .map(|g| ServerGroupRow {
            id: g.id.clone(),
            name: g.name.clone(),
            principal: g.principal.clone(),
            servers: count(
                servers
                    .iter()
                    .filter(|s| s.group_id.as_deref() == Some(g.id.as_str()))
                    .count(),
            ),
            policies: count(
                policies
                    .iter()
                    .filter(|x| x.group_ids.contains(&g.id))
                    .count(),
            ),
        })
        .collect();
    // A server whose group was removed under it counts as ungrouped.
    let grouped = servers
        .iter()
        .filter(|s| {
            s.group_id
                .as_deref()
                .is_some_and(|id| groups.iter().any(|g| g.id == id))
        })
        .count() as u64;
    let lister = Lister::new()
        .search(|g: &ServerGroupRow| vec![g.name.clone(), g.principal.clone()])
        .sort("name", |g| Key::text(&g.name))
        .sort("principal", |g| Key::text(&g.principal))
        .sort("servers", |g| Key::num(g.servers))
        .sort("policies", |g| Key::num(g.policies))
        .count("servers", servers.len() as u64)
        .count("grouped", grouped)
        .count("ungrouped", servers.len() as u64 - grouped)
        .count("policies", policies.len() as u64)
        .count(
            "policiesWithGroups",
            policies.iter().filter(|x| !x.group_ids.is_empty()).count() as u64,
        );
    Ok(Listed::Page(lister.page(rows, &p)?).into_response())
}

pub async fn group_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<ServerGroup>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    Ok(Json(
        tx.group_get(&id)
            .await?
            .ok_or_else(|| ApiErr::not_found("group"))?,
    ))
}

async fn group_from_input(
    tx: &mut dyn Tx,
    id: String,
    input: ServerGroupInput,
) -> ApiResult<ServerGroup> {
    let name = clean_text(&input.name, 64, "the group name")?;
    let principal = match input.principal.filter(|p| !p.trim().is_empty()) {
        Some(p) => p.trim().to_owned(),
        None => format!("grp-{}", policy::slug(&name)),
    };
    // `env-…` names belong to environments; a group must not collide with them.
    if !principal.starts_with("grp-") || principal.len() < 5 || !policy::valid_name(&principal) {
        return Err(ApiErr::invalid(
            "the group principal must look like `grp-billing` (letters, digits, `-`, `_`, `.`)",
        ));
    }
    for other in tx.groups().await?.iter().filter(|g| g.id != id) {
        if other.name == name {
            return Err(ApiErr::conflict("a group with this name exists"));
        }
        if other.principal == principal {
            return Err(ApiErr::conflict("a group with this principal exists"));
        }
    }
    Ok(ServerGroup {
        id,
        name,
        principal,
    })
}

pub async fn group_create(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<ServerGroupInput>,
) -> ApiResult<Json<ServerGroup>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let group = group_from_input(tx.as_mut(), new_id(), input).await?;
    tx.group_insert(&group).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("group.create")
            .details(json!({"groupId": group.id, "name": group.name, "principal": group.principal}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(group))
}

pub async fn group_update(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(input): Body<ServerGroupInput>,
) -> ApiResult<Json<ServerGroup>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let before = tx
        .group_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("group"))?;
    let group = group_from_input(tx.as_mut(), id, input).await?;
    // Servers list principals by value in their OS users; renaming the
    // principal under them would silently cut access.
    if group.principal != before.principal {
        let used = tx.servers().await?.iter().any(|s| {
            s.os_users
                .iter()
                .any(|u| u.principals.contains(&before.principal))
        });
        if used {
            return Err(ApiErr::conflict(
                "servers still use this group's principal; update them first",
            ));
        }
    }
    tx.group_update(&group).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("group.update")
            .details(json!({
                "groupId": group.id,
                "name": group.name,
                "principal": group.principal,
                "previousPrincipal": before.principal,
            }))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(group))
}

pub async fn group_delete(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let group = tx
        .group_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("group"))?;
    if tx
        .servers()
        .await?
        .iter()
        .any(|s| s.group_id.as_deref() == Some(&id))
    {
        return Err(ApiErr::conflict("servers still belong to this group"));
    }
    if tx
        .policies()
        .await?
        .iter()
        .any(|p| p.group_ids.contains(&id))
    {
        return Err(ApiErr::conflict("policies still grant this group"));
    }
    tx.group_delete(&id).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("group.delete")
            .details(json!({"groupId": group.id, "name": group.name, "principal": group.principal}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── servers ─────────────────────────

/// `GET /api/v1/admin/servers[?page=…]`: the whole list, or a page of it
/// (`ServerListQuery` documents the filters, sort columns and tags).
pub async fn servers(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::ServerListQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<TeamServer>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let rows: Vec<TeamServer> = tx
        .servers()
        .await?
        .iter()
        .map(|s| domain::server_out(&space, s, now))
        .collect();
    if p.page.is_none() {
        return Ok(Listed::All(rows));
    }
    let groups: std::collections::HashMap<String, String> = tx
        .groups()
        .await?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    let group_name = |s: &TeamServer| s.group_id.as_ref().and_then(|id| groups.get(id));
    let jafari_team_proto::listing::ServerListQuery { environment, id } = f;
    let lister = Lister::new()
        .filter(move |s: &TeamServer| environment.is_none_or(|e| s.environment == e))
        .filter(move |s| id.as_deref().is_none_or(|id| s.id == id))
        .search(move |s| {
            let mut texts = vec![s.name.clone(), s.host.clone(), s.notes.clone()];
            texts.extend(s.os_users.iter().map(|u| u.user.clone()));
            texts.extend(group_name(s).cloned());
            texts
        })
        .sort("name", |s| Key::text(&s.name))
        .sort("access", move |s| {
            group_name(s).map_or(Key::Null, |n| Key::text(n))
        })
        .sort("agent", |s| {
            agent_health(&s.agent).map_or(Key::Null, |h| Key::num(h as i64))
        })
        .tags(|s, t| {
            t.add_if(s.environment == Environment::Production, "production");
            match agent_health(&s.agent) {
                None => t.add("noAgent"),
                Some(h) => {
                    t.add("enrolled");
                    t.add(if h == AgentHealth::Ok {
                        "healthy"
                    } else {
                        "attention"
                    });
                }
            }
        });
    listed(rows, &p, lister)
}

/// The agent's health as the admin shows it (apps/team-admin/src/lib/health.ts
/// `agentHealth`), read from the `lagging` verdict `server_out` already gave
/// by the space's thresholds. The order is the `agent` sort: worst first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentHealth {
    KrlBehind = 0,
    Stale = 1,
    NeverSeen = 2,
    /// In touch and up to date, but it reported a problem applying its configuration.
    Error = 3,
    Ok = 4,
}

/// `None`: no agent enrolled.
fn agent_health(a: &jafari_team_proto::AgentState) -> Option<AgentHealth> {
    if !a.enrolled {
        return None;
    }
    Some(if a.lagging {
        if a.lag_reason == "krl" {
            AgentHealth::KrlBehind
        } else if a.last_seen_at.is_none() {
            AgentHealth::NeverSeen
        } else {
            AgentHealth::Stale
        }
    } else if !a.last_error.is_empty() || a.sshd_ok == Some(false) {
        AgentHealth::Error
    } else {
        AgentHealth::Ok
    })
}

pub async fn server_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<TeamServer>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let s = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    Ok(Json(domain::server_out(&space, &s, now)))
}

/// Host names and addresses clients dial; also the host certificate principal.
fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
}

struct CheckedServer {
    name: String,
    host: String,
    port: u16,
    os_users: Vec<OsUser>,
    notes: String,
    break_glass_users: Vec<String>,
}

async fn check_server(
    tx: &mut dyn Tx,
    id: &str,
    input: &TeamServerInput,
) -> ApiResult<CheckedServer> {
    let name = clean_text(&input.name, 64, "the server name")?;
    let host = input.host.trim().to_owned();
    if !valid_host(&host) {
        return Err(ApiErr::invalid(
            "the host must be a DNS name or an IP address",
        ));
    }
    if input.port == 0 {
        return Err(ApiErr::invalid("the port must be 1–65535"));
    }
    if input.notes.chars().count() > 2000 {
        return Err(ApiErr::invalid("the notes are too long"));
    }
    if input.os_users.len() > 64 {
        return Err(ApiErr::invalid("too many OS users"));
    }
    let mut os_users: Vec<OsUser> = Vec::new();
    for u in &input.os_users {
        let user = u.user.trim().to_owned();
        // The user names a file the agent writes (`principals/<user>`).
        if !policy::valid_name(&user) || user.len() > 32 {
            return Err(ApiErr::invalid(
                "an OS user name is not a valid Unix user name",
            ));
        }
        if os_users.iter().any(|x| x.user == user) {
            return Err(ApiErr::invalid("an OS user is listed twice"));
        }
        let mut principals: Vec<String> = Vec::new();
        for p in &u.principals {
            let p = p.trim();
            if !policy::valid_name(p) {
                return Err(ApiErr::invalid(
                    "a principal has characters that are not allowed",
                ));
            }
            // Emergency access is switched on per OS user in
            // `breakGlassUsers`, where it is visible and audited as such.
            if p == BREAK_GLASS_PRINCIPAL {
                return Err(ApiErr::invalid(
                    "`break-glass` is reserved: enable it with breakGlassUsers",
                ));
            }
            // Gateway principals are written by the server for its gateway
            // mode only (phase 3).
            if crate::gateway::is_reserved_principal(p) {
                return Err(ApiErr::invalid(
                    "principals starting with `gw-` are reserved for the gateway",
                ));
            }
            if !principals.iter().any(|x| x == p) {
                principals.push(p.to_owned());
            }
        }
        if principals.len() > 64 {
            return Err(ApiErr::invalid("too many principals for one OS user"));
        }
        os_users.push(OsUser { user, principals });
    }
    let mut break_glass_users: Vec<String> = Vec::new();
    for user in &input.break_glass_users {
        let user = user.trim().to_owned();
        if !policy::valid_name(&user) || user.len() > 32 {
            return Err(ApiErr::invalid(
                "a break-glass OS user name is not a valid Unix user name",
            ));
        }
        if !break_glass_users.contains(&user) {
            break_glass_users.push(user);
        }
    }
    if break_glass_users.len() > 16 {
        return Err(ApiErr::invalid("too many break-glass OS users"));
    }
    if let Some(group_id) = &input.group_id
        && tx.group_get(group_id).await?.is_none()
    {
        return Err(ApiErr::invalid("the group does not exist"));
    }
    if tx
        .servers()
        .await?
        .iter()
        .any(|s| s.id != id && s.name == name)
    {
        return Err(ApiErr::conflict("a server with this name exists"));
    }
    Ok(CheckedServer {
        name,
        host,
        port: input.port,
        os_users,
        notes: input.notes.clone(),
        break_glass_users,
    })
}

fn server_details(s: &ServerRow) -> serde_json::Value {
    json!({
        "host": s.host,
        "port": s.port,
        "groupId": s.group_id,
        "osUsers": s.os_users,
        "enforceCertificatesOnly": s.ext.enforce_certificates_only,
        "breakGlassUsers": s.ext.break_glass_users,
    })
}

pub async fn server_create(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<TeamServerInput>,
) -> ApiResult<Json<TeamServer>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let id = new_id();
    let checked = check_server(tx.as_mut(), &id, &input).await?;
    let row = ServerRow {
        id,
        name: checked.name,
        host: checked.host,
        port: checked.port,
        environment: input.environment,
        group_id: input.group_id,
        os_users: checked.os_users,
        notes: checked.notes,
        created_at: now,
        config_version: domain::next_config_version(&mut space),
        agent_token_hash: None,
        host_public_key: None,
        host_certificate: None,
        host_cert_expires_at: None,
        agent_last_seen_at: None,
        agent_krl_version: None,
        agent_config_version: None,
        sshd_version: None,
        agent_version: None,
        agent_error: String::new(),
        agent_event_seq: None,
        sshd_ok: None,
        ext: ServerExt {
            enforce_certificates_only: input.enforce_certificates_only,
            break_glass_users: checked.break_glass_users,
            ..ServerExt::default()
        },
    };
    tx.server_insert(&row).await?;
    tx.space_update(&space).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("server.create")
            .target_server(&row)
            .details(server_details(&row))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(domain::server_out(&space, &row, now)))
}

/// What of a server decides who gets into production.
fn production_relevant(row: &ServerRow) -> impl PartialEq + use<> {
    (
        row.environment,
        row.os_users.clone(),
        row.ext.break_glass_users.clone(),
        row.ext.enforce_certificates_only,
    )
}

/// Applies an edit of a catalog server. `space` is held locked by the caller,
/// who saves it.
pub async fn apply_server_update(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    actor: &MemberRow,
    id: &str,
    input: TeamServerInput,
    now: i64,
) -> ApiResult<ServerRow> {
    let mut row = tx
        .server_get(id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    let checked = check_server(tx, id, &input).await?;
    let host_changed = row.host != checked.host;
    let agent_files_changed = row.os_users != checked.os_users
        || row.ext.break_glass_users != checked.break_glass_users
        || row.ext.enforce_certificates_only != input.enforce_certificates_only;
    row.name = checked.name;
    row.host = checked.host;
    row.port = checked.port;
    row.environment = input.environment;
    row.group_id = input.group_id;
    row.os_users = checked.os_users;
    row.notes = checked.notes;
    row.ext.break_glass_users = checked.break_glass_users;
    row.ext.enforce_certificates_only = input.enforce_certificates_only;
    if agent_files_changed {
        row.config_version = domain::next_config_version(space);
    }
    audit::append(
        tx,
        now,
        AuditDraft::server("server.update")
            .target_server(&row)
            .details(server_details(&row))
            .by(actor),
    )
    .await?;
    // The host certificate names the old address: sign one for the new.
    if host_changed && row.host_public_key.is_some() {
        domain::issue_host_cert(state, tx, space, &mut row, now).await?;
    }
    tx.server_update(&row).await?;
    Ok(row)
}

pub async fn server_update(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(input): Body<TeamServerInput>,
) -> ApiResult<Response> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let before = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    if space.ext.four_eyes {
        // Four-eyes (T3): who gets into a production server is not one
        // person's decision. Validate now, apply after the second approval.
        let checked = check_server(tx.as_mut(), &id, &input).await?;
        let mut after = before.clone();
        after.environment = input.environment;
        after.os_users = checked.os_users;
        after.ext.break_glass_users = checked.break_glass_users;
        after.ext.enforce_certificates_only = input.enforce_certificates_only;
        let production = before.environment == Environment::Production
            || after.environment == Environment::Production;
        if production && production_relevant(&before) != production_relevant(&after) {
            let shown = serde_json::to_value(&input).map_err(ApiErr::internal)?;
            let change = changes::propose(
                tx.as_mut(),
                &space,
                &auth.member,
                "server.update",
                format!("server {}: access to a production server", before.name),
                Some(before.id.clone()),
                Action::ServerUpdate {
                    id: before.id.clone(),
                    input,
                },
                shown,
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(changes::accepted(change));
        }
    }
    let row = apply_server_update(
        &state,
        tx.as_mut(),
        &mut space,
        &auth.member,
        &id,
        input,
        now,
    )
    .await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(domain::server_out(&space, &row, now)).into_response())
}

pub async fn server_delete(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let row = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    // The agent's token goes with the row: it can no longer fetch anything.
    tx.server_delete(&id).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("server.delete")
            .target_server(&row)
            .details(server_details(&row))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// One-time token for the agent installer on this server.
pub async fn server_enroll(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<EnrollmentToken>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let server = tx
        .server_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;
    let token = crypto::random_token(ENROLL_PREFIX)?;
    let row = EnrollTokenRow {
        token_hash: crypto::token_hash(&token),
        server_id: server.id.clone(),
        expires_at: now + ENROLL_TOKEN_TTL_SECS,
        used_at: None,
    };
    tx.enroll_token_insert(&row).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("agent.enroll_token.create")
            .target_server(&server)
            .details(json!({"expiresAt": row.expires_at, "reEnrolment": server.agent_token_hash.is_some()}))
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    let install_command = state
        .config
        .agent_install_command
        .replace("{server}", &state.config.public_url)
        .replace("{token}", &token);
    Ok(Json(EnrollmentToken {
        token,
        expires_at: row.expires_at,
        install_command,
    }))
}

// ───────────────────────── policies ─────────────────────────

/// `GET /api/v1/admin/policies[?page=…]`: the whole list, or a page of it
/// (`PolicyListQuery` documents the filters, sort columns and tags).
pub async fn policies(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::PolicyListQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<Policy>> {
    use jafari_team_proto::listing::PolicyStateFilter;
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let rows = tx.policies().await?;
    if p.page.is_none() {
        return Ok(Listed::All(rows));
    }
    // The search finds a policy by the logins and group names it names, as the table shows them.
    let logins: std::collections::HashMap<String, String> = tx
        .members()
        .await?
        .into_iter()
        .map(|m| (m.id, m.login))
        .collect();
    let groups: std::collections::HashMap<String, String> = tx
        .groups()
        .await?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    let (logins, groups) = (&logins, &groups);
    let lister = Lister::new()
        .filter(move |x: &Policy| match f.state {
            None => true,
            Some(PolicyStateFilter::Enabled) => x.enabled,
            Some(PolicyStateFilter::Disabled) => !x.enabled,
            Some(PolicyStateFilter::OnRequest) => x.requires_approval,
        })
        .search(move |x| {
            let mut texts = vec![x.name.clone()];
            texts.extend(x.subjects.roles.iter().map(wire_name));
            texts.extend(
                x.subjects
                    .member_ids
                    .iter()
                    .map(|id| logins.get(id).unwrap_or(id).clone()),
            );
            texts.extend(x.subjects.idp_groups.iter().cloned());
            texts.extend(x.environments.iter().map(wire_name));
            texts.extend(
                x.group_ids
                    .iter()
                    .map(|id| groups.get(id).unwrap_or(id).clone()),
            );
            texts
        })
        .sort("name", |x| Key::text(&x.name))
        // Standing grants, then on request, then switched off: the table's mode badge.
        .sort("mode", |x| {
            Key::num(match (x.enabled, x.requires_approval) {
                (true, false) => 0,
                (true, true) => 1,
                (false, _) => 2,
            })
        })
        .tags(|x, t| {
            t.add(if x.enabled { "enabled" } else { "disabled" });
            t.add_if(x.enabled && !x.requires_approval, "standing");
            t.add_if(x.enabled && x.requires_approval, "onRequest");
            t.add_if(
                x.enabled && x.environments.contains(&Environment::Production),
                "production",
            );
        });
    listed(rows, &p, lister)
}

/// The wire value of a plain enum (`owner`, `production`): what the search matches.
fn wire_name<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub async fn policy_get(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Policy>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    Ok(Json(
        tx.policy_get(&id)
            .await?
            .ok_or_else(|| ApiErr::not_found("policy"))?,
    ))
}

fn dedup(list: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in list {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

async fn policy_from_input(tx: &mut dyn Tx, id: String, input: PolicyInput) -> ApiResult<Policy> {
    let name = clean_text(&input.name, 64, "the policy name")?;
    let ttl = u64::from(input.ttl_secs);
    if !(jafari_team_ca::MIN_TTL_SECS..=jafari_team_ca::MAX_TTL_SECS).contains(&ttl) {
        return Err(ApiErr::invalid(
            "the certificate lifetime must be between 15 minutes and 12 hours",
        ));
    }
    let mut sources = Vec::new();
    for s in &input.source_addresses {
        let cidr = Cidr::parse(s)
            .ok_or_else(|| ApiErr::invalid(format!("`{}` is not an address or CIDR", s.trim())))?;
        sources.push(cidr.to_string());
    }
    let mut subjects = input.subjects;
    subjects.member_ids = dedup(subjects.member_ids);
    subjects.idp_groups = dedup(subjects.idp_groups);
    subjects.roles.dedup();
    for member_id in &subjects.member_ids {
        if tx.member_get(member_id).await?.is_none() {
            return Err(ApiErr::invalid("a listed member does not exist"));
        }
    }
    if subjects.member_ids.len() > 1000 || subjects.idp_groups.len() > 200 {
        return Err(ApiErr::invalid("too many subjects in one policy"));
    }
    let group_ids = dedup(input.group_ids);
    for group_id in &group_ids {
        if tx.group_get(group_id).await?.is_none() {
            return Err(ApiErr::invalid("a listed server group does not exist"));
        }
    }
    let mut environments = input.environments;
    environments.dedup();
    let approver_member_ids = dedup(input.approver_member_ids);
    if approver_member_ids.len() > 100 {
        return Err(ApiErr::invalid("too many approvers in one policy"));
    }
    for member_id in &approver_member_ids {
        if tx.member_get(member_id).await?.is_none() {
            return Err(ApiErr::invalid("a listed approver does not exist"));
        }
    }
    if input.max_request_secs != 0
        && !(access::MIN_REQUEST_SECS..=access::MAX_REQUEST_SECS)
            .contains(&i64::from(input.max_request_secs))
    {
        return Err(ApiErr::invalid(
            "the longest access request must be between 5 minutes and 7 days (or 0 for the default)",
        ));
    }
    if tx
        .policies()
        .await?
        .iter()
        .any(|p| p.id != id && p.name == name)
    {
        return Err(ApiErr::conflict("a policy with this name exists"));
    }
    Ok(Policy {
        id,
        name,
        subjects,
        environments,
        group_ids,
        ttl_secs: input.ttl_secs,
        permit_port_forwarding: input.permit_port_forwarding,
        permit_agent_forwarding: input.permit_agent_forwarding,
        source_addresses: dedup(sources),
        enabled: input.enabled,
        requires_approval: input.requires_approval,
        approver_member_ids,
        max_request_secs: input.max_request_secs,
    })
}

/// The whole policy goes into the audit record: "who could reach production
/// on that day" must be answerable from the log alone.
async fn audit_policy(
    tx: &mut dyn Tx,
    now: i64,
    kind: &str,
    policy: &Policy,
    actor: &MemberRow,
) -> ApiResult<()> {
    audit::append(
        tx,
        now,
        AuditDraft::server(kind)
            .details(json!({"policyId": policy.id, "name": policy.name, "policy": policy}))
            .by(actor),
    )
    .await?;
    Ok(())
}

/// Whether a policy can let somebody into production: it grants `env-prod`,
/// or a principal that a production server accepts.
async fn touches_production(tx: &mut dyn Tx, policy: &Policy) -> ApiResult<bool> {
    if !policy.enabled {
        return Ok(false);
    }
    let groups = tx.groups().await?;
    let principals = policy::policy_principals(policy, &groups);
    if principals
        .iter()
        .any(|p| p == Environment::Production.principal())
    {
        return Ok(true);
    }
    Ok(tx.servers().await?.iter().any(|s| {
        s.environment == Environment::Production
            && s.os_users
                .iter()
                .any(|u| u.principals.iter().any(|p| principals.contains(p)))
    }))
}

/// "Production access granted" (a standing grant; just-in-time grants are
/// reported when a request is approved).
async fn notify_production_policy(
    tx: &mut dyn Tx,
    now: i64,
    policy: &Policy,
    actor: &MemberRow,
) -> ApiResult<()> {
    if policy.requires_approval || !touches_production(tx, policy).await? {
        return Ok(());
    }
    notify::raise(
        tx,
        now,
        Notice::new(
            "access.production_granted",
            SEVERITY_WARNING,
            format!(
                "Policy `{}` grants production access (saved by {})",
                policy.name, actor.login
            ),
        )
        .member(&actor.id)
        .details(json!({"policyId": policy.id, "policy": policy.name,
                        "subjects": policy.subjects, "standing": true})),
    )
    .await?;
    Ok(())
}

pub async fn apply_policy_create(
    tx: &mut dyn Tx,
    actor: &MemberRow,
    input: PolicyInput,
    now: i64,
) -> ApiResult<Policy> {
    let policy = policy_from_input(tx, new_id(), input).await?;
    tx.policy_insert(&policy).await?;
    audit_policy(tx, now, "policy.create", &policy, actor).await?;
    notify_production_policy(tx, now, &policy, actor).await?;
    Ok(policy)
}

pub async fn apply_policy_update(
    tx: &mut dyn Tx,
    actor: &MemberRow,
    id: &str,
    input: PolicyInput,
    now: i64,
) -> ApiResult<Policy> {
    if tx.policy_get(id).await?.is_none() {
        return Err(ApiErr::not_found("policy"));
    }
    let policy = policy_from_input(tx, id.to_owned(), input).await?;
    tx.policy_update(&policy).await?;
    audit_policy(tx, now, "policy.update", &policy, actor).await?;
    notify_production_policy(tx, now, &policy, actor).await?;
    Ok(policy)
}

/// Four-eyes (T3): creating, changing or enabling a policy that reaches
/// production waits for a second administrator. Taking access away does not.
async fn policy_change(
    state: &AppState,
    auth: &Auth,
    id: Option<String>,
    input: PolicyInput,
) -> ApiResult<Response> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space_locked(tx.as_mut()).await?;
    if let Some(id) = &id
        && tx.policy_get(id).await?.is_none()
    {
        return Err(ApiErr::not_found("policy"));
    }
    if space.ext.four_eyes {
        // Validate as it will be applied, with the id it has or a throwaway.
        let candidate = policy_from_input(
            tx.as_mut(),
            id.clone().unwrap_or_else(new_id),
            input.clone(),
        )
        .await?;
        if touches_production(tx.as_mut(), &candidate).await? {
            let shown = serde_json::to_value(&input).map_err(ApiErr::internal)?;
            let (kind, summary, action) = match id {
                Some(id) => (
                    "policy.update",
                    format!("policy {}: change (grants production)", candidate.name),
                    Action::PolicyUpdate { id, input },
                ),
                None => (
                    "policy.create",
                    format!("policy {}: create (grants production)", candidate.name),
                    Action::PolicyCreate { input },
                ),
            };
            let target = (kind == "policy.update").then(|| candidate.id.clone());
            let change = changes::propose(
                tx.as_mut(),
                &space,
                &auth.member,
                kind,
                summary,
                target,
                action,
                shown,
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(changes::accepted(change));
        }
    }
    let policy = match &id {
        Some(id) => apply_policy_update(tx.as_mut(), &auth.member, id, input, now).await?,
        None => apply_policy_create(tx.as_mut(), &auth.member, input, now).await?,
    };
    tx.commit().await?;
    Ok(Json(policy).into_response())
}

pub async fn policy_create(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<PolicyInput>,
) -> ApiResult<Response> {
    policy_change(&state, &auth, None, input).await
}

pub async fn policy_update(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(input): Body<PolicyInput>,
) -> ApiResult<Response> {
    policy_change(&state, &auth, Some(id), input).await
}

pub async fn policy_delete(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let policy = tx
        .policy_get(&id)
        .await?
        .ok_or_else(|| ApiErr::not_found("policy"))?;
    tx.policy_delete(&id).await?;
    audit_policy(tx.as_mut(), now, "policy.delete", &policy, &auth.member).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── revocation ─────────────────────────

/// `GET /api/v1/admin/revocations[?page=…]`: the whole list (newest first),
/// or a page of it (`RevocationListQuery` documents the filters, sort
/// columns and tags).
pub async fn revocations(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::RevocationListQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<Revocation>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let rows = tx.revocations().await?;
    if p.page.is_none() {
        return Ok(Listed::All(rows));
    }
    let logins: std::collections::HashMap<String, String> = tx
        .members()
        .await?
        .into_iter()
        .map(|m| (m.id, m.login))
        .collect();
    let devices: std::collections::HashMap<String, (String, String)> = tx
        .devices()
        .await?
        .into_iter()
        .map(|d| (d.id, (d.name, d.member_id)))
        .collect();
    // The label the admin's table shows: login, «device (owner)», `#serial`.
    let label = move |r: &Revocation| -> String {
        match r.kind {
            RevocationKind::Member => logins.get(&r.target).unwrap_or(&r.target).clone(),
            RevocationKind::Device => match devices.get(&r.target) {
                None => r.target.clone(),
                Some((name, owner)) => match logins.get(owner) {
                    Some(login) => format!("{name} ({login})"),
                    None => name.clone(),
                },
            },
            RevocationKind::Certificate => format!("#{}", r.target),
        }
    };
    let label = &label;
    let lister = Lister::new()
        .filter(move |r: &Revocation| f.kind.is_none_or(|k| r.kind == k))
        .search(move |r| vec![label(r), r.target.clone(), r.reason.clone()])
        .sort("target", move |r| Key::text(&label(r)))
        .sort("at", |r| Key::num(r.at))
        .sort("krl", |r| {
            Key::num(i64::try_from(r.krl_version).unwrap_or(i64::MAX))
        })
        .tags(|r, t| {
            t.add(match r.kind {
                RevocationKind::Certificate => "certificate",
                RevocationKind::Device => "device",
                RevocationKind::Member => "member",
            });
        });
    listed(rows, &p, lister)
}

pub async fn revoke(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<RevocationRequest>,
) -> ApiResult<Json<Revocation>> {
    auth.admin()?;
    let reason = clean_text(&req.reason, 500, "the reason")?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let revocation = domain::revoke(
        tx.as_mut(),
        &mut space,
        req.kind,
        req.target.trim(),
        &reason,
        Some(&auth.member),
        now,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(revocation))
}

// ───────────────────────── audit and presence ─────────────────────────

const AUDIT_PAGE_DEFAULT: u32 = 100;
const AUDIT_PAGE_MAX: u32 = 500;

/// `GET /api/v1/admin/audit`: newest first; `next` is the cursor of the
/// following (older) page.
///
/// With `?page=` (the web admin's table) it answers a numbered
/// `Paged<AuditRecord>` instead, cut by the store (`LIMIT`/`OFFSET` and a
/// count over the same filters): the log grows without bound and is never
/// loaded whole. Sort: `at` or `seq` (both the sequence order, the order the
/// log is written in); newest first by default, `dir=asc` for oldest first.
/// No free-text search (`q` is ignored), no counts; `unfiltered` is the whole
/// log. A `cursor` there still bounds the records (`seq < cursor`, the page
/// that starts at one record of a deep link) and the totals with them.
pub async fn audit_list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<AuditQuery>,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Response> {
    use super::listing::Window;
    use jafari_team_proto::listing::SortDir;

    auth.audit_reader()?;
    let before_seq = match q.cursor.as_deref().filter(|c| !c.is_empty()) {
        Some(c) => Some(
            c.parse::<i64>()
                .map_err(|_| ApiErr::invalid("the cursor is not one this server issued"))?,
        ),
        None => None,
    };
    let mut filter = AuditFilter {
        member_id: q.member_id.filter(|s| !s.is_empty()),
        server_id: q.server_id.filter(|s| !s.is_empty()),
        kind: q.kind.filter(|s| !s.is_empty()),
        source: q.source.filter(|s| !s.is_empty()),
        environment: q.environment,
        from: q.from,
        to: q.to,
        before_seq,
        ..AuditFilter::default()
    };
    let mut tx = state.store.begin().await?;

    if p.page.is_some() {
        let sort = p.sort.as_deref().filter(|s| !s.is_empty());
        if let Some(column) = sort.filter(|c| !matches!(*c, "at" | "seq")) {
            return Err(ApiErr::invalid(format!(
                "this list cannot be sorted by {column}"
            )));
        }
        let total = tx.audit_count(&filter).await?;
        let unfiltered = if filter == AuditFilter::default() {
            total
        } else {
            tx.audit_count(&AuditFilter::default()).await?
        };
        let window = Window::new(&p, total);
        (filter.limit, filter.offset) = window.sql();
        // `dir` alone works too; a sort column without it is ascending, as everywhere.
        filter.ascending = p.dir.map_or(sort.is_some(), |d| d == SortDir::Asc);
        let items: Vec<AuditRecord> = tx.audit_query(&filter).await?;
        let page = window.paged(items, total, unfiltered, Default::default());
        return Ok(Json(page).into_response());
    }

    let limit = i64::from(
        q.limit
            .unwrap_or(AUDIT_PAGE_DEFAULT)
            .clamp(1, AUDIT_PAGE_MAX),
    );
    // One more than asked tells whether another page exists.
    filter.limit = limit + 1;
    let mut items = tx.audit_query(&filter).await?;
    let next = if items.len() as i64 > limit {
        items.truncate(limit as usize);
        items.last().map(|r| r.seq.to_string())
    } else {
        None
    };
    Ok(Json(Page { items, next }).into_response())
}

pub async fn audit_verify(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<AuditVerification>> {
    auth.audit_reader()?;
    let mut tx = state.store.begin().await?;
    let result = audit::verify(tx.as_mut()).await?;
    if !result.ok {
        tracing::error!(broken_at = ?result.broken_at, "audit chain verification FAILED");
    }
    Ok(Json(result))
}

/// `GET /api/v1/admin/presence[?page=…]`: who is connected now, whole or a
/// page. The list is bounded by the live connections, so it is paged in
/// memory. Sort: `member`, `server`, `since`, `heartbeat`. Search: member
/// login, device, server name, OS user. Counts: `members`, `servers`,
/// `devices` (distinct ones over the whole list).
pub async fn presence(
    State(state): State<AppState>,
    auth: Auth,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<PresenceEntry>> {
    use std::collections::HashSet;

    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let rows = tx.presence_since(now - PRESENCE_TTL_SECS).await?;
    let members = tx.members().await?;
    let devices = tx.devices().await?;
    let servers = tx.servers().await?;
    let entries: Vec<PresenceEntry> = rows
        .into_iter()
        .filter_map(|p| {
            let member = members.iter().find(|m| m.id == p.member_id)?;
            let server = servers.iter().find(|s| s.id == p.server_id)?;
            let device = devices.iter().find(|d| d.id == p.device_id);
            Some(PresenceEntry {
                member_id: p.member_id,
                member_login: member.login.clone(),
                device_name: device.map(|d| d.name.clone()).unwrap_or_default(),
                server_id: p.server_id,
                server_name: server.name.clone(),
                environment: server.environment,
                os_user: p.os_user,
                since: p.since,
                last_heartbeat_at: p.last_heartbeat_at,
            })
        })
        .collect();
    let distinct = |key: fn(&PresenceEntry) -> String| {
        entries.iter().map(key).collect::<HashSet<_>>().len() as u64
    };
    let lister = Lister::new()
        .search(|e: &PresenceEntry| {
            vec![
                e.member_login.clone(),
                e.device_name.clone(),
                e.server_name.clone(),
                e.os_user.clone(),
            ]
        })
        .sort("member", |e| Key::text(&e.member_login))
        .sort("server", |e| Key::text(&e.server_name))
        .sort("since", |e| Key::num(e.since))
        .sort("heartbeat", |e| Key::num(e.last_heartbeat_at))
        .count("members", distinct(|e| e.member_id.clone()))
        .count("servers", distinct(|e| e.server_id.clone()))
        // A device by its name within its member, as the console tells them apart.
        .count(
            "devices",
            distinct(|e| format!("{}/{}", e.member_id, e.device_name)),
        );
    listed(entries, &p, lister)
}

// ───────────────────────── CAs and settings ─────────────────────────

/// `GET /api/v1/admin/cas[?page=…]`: the whole list, or a page of it (the
/// comment at the end of `jafari_team_proto::listing` documents the sort
/// columns and tags).
pub async fn cas(
    State(state): State<AppState>,
    auth: Auth,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<CaInfo>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut rows = rotation::list(tx.as_mut(), now).await?;
    if p.page.is_none() {
        return Ok(Listed::All(rows));
    }
    // The table's own order; an explicit sort keeps it among equal values.
    rows.sort_by_key(|c| {
        (
            ca_kind_rank(c),
            ca_state_rank(ca_state(c)),
            std::cmp::Reverse(c.created_at),
        )
    });
    let lister = Lister::new()
        .search(|c: &CaInfo| vec![c.kind.clone(), c.signer.clone(), c.fingerprint.clone()])
        .sort("kind", |c| Key::num(ca_kind_rank(c)))
        .sort("state", |c| Key::num(ca_state_rank(ca_state(c))))
        .sort("created", |c| Key::num(c.created_at))
        .tags(|c, t| {
            let state = ca_state(c);
            t.add(state);
            let trusted = state != "retired";
            t.add_if(trusted, "trusted");
            t.add_if(trusted && c.signer == "pkcs11", "hsm");
        });
    listed(rows, &p, lister)
}

/// `signing`, `trust-only` or `retired`. A CA without a state (written
/// before rotation existed) signs when it is the active one.
fn ca_state(c: &CaInfo) -> &'static str {
    match c.state.as_str() {
        "signing" => "signing",
        "trust-only" => "trust-only",
        "retired" => "retired",
        _ if c.active => "signing",
        _ => "trust-only",
    }
}

fn ca_state_rank(state: &str) -> i64 {
    match state {
        "signing" => 0,
        "trust-only" => 1,
        _ => 2,
    }
}

/// User CAs first.
fn ca_kind_rank(c: &CaInfo) -> i64 {
    i64::from(c.kind != "user")
}

pub async fn settings_get(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<SpaceSettings>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    Ok(Json(domain::settings_out(&space)))
}

/// `host:port`, the host being a DNS name, an IPv4 address or `[IPv6]`.
fn valid_host_port(target: &str) -> bool {
    target.rsplit_once(':').is_some_and(|(host, port)| {
        port.parse::<u16>().is_ok_and(|p| p > 0)
            && !host.is_empty()
            && host.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']')
            })
    })
}

pub async fn settings_put(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<SpaceSettings>,
) -> ApiResult<Json<SpaceSettings>> {
    auth.owner()?;
    let name = clean_text(&input.space_name, 128, "the space name")?;
    let ttl = i64::from(input.session_ttl_secs);
    if !(MIN_SESSION_TTL_SECS..=MAX_SESSION_TTL_SECS).contains(&ttl) {
        return Err(ApiErr::invalid(
            "the session lifetime must be between 15 minutes and 30 days",
        ));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;

    // Secrets are write-only: an empty value keeps the stored one, as long as
    // it would still go to the same party.
    let oidc = match input.oidc {
        None => None,
        Some(o) => {
            let issuer = o.issuer.trim().to_owned();
            if !oidc::issuer_allowed(&issuer) {
                return Err(ApiErr::invalid("the OIDC issuer must be an https URL"));
            }
            let client_id = clean_text(&o.client_id, 256, "the OIDC client id")?;
            let groups_claim = match o.groups_claim.trim() {
                "" => "groups".to_owned(),
                claim => clean_text(claim, 64, "the groups claim")?,
            };
            let previous = space.oidc.as_ref().filter(|p| p.issuer == issuer);
            let client_secret_sealed = if o.client_secret.is_empty() {
                previous
                    .map(|p| p.client_secret_sealed.clone())
                    .unwrap_or_default()
            } else {
                state
                    .secrets
                    .seal("oidc:client-secret", o.client_secret.as_bytes())?
            };
            Some(OidcConfig {
                issuer,
                client_id,
                client_secret_sealed,
                groups_claim,
                auto_provision: o.auto_provision,
            })
        }
    };
    let siem = match input.siem {
        None => None,
        Some(s) => {
            let target = s.target.trim().to_owned();
            match s.kind.as_str() {
                "syslog" if valid_host_port(&target) => {}
                "syslog" => return Err(ApiErr::invalid("the syslog target must be host:port")),
                "webhook" => {
                    let ok = url::Url::parse(&target).is_ok_and(|u| {
                        matches!(u.scheme(), "https" | "http") && u.host().is_some()
                    });
                    if !ok {
                        return Err(ApiErr::invalid("the webhook target must be an http(s) URL"));
                    }
                }
                _ => {
                    return Err(ApiErr::invalid(
                        "the SIEM kind must be `syslog` or `webhook`",
                    ));
                }
            }
            let previous = space
                .siem
                .as_ref()
                .filter(|p| p.kind == s.kind && p.target == target);
            let token_sealed = if s.token.is_empty() {
                previous.map(|p| p.token_sealed.clone()).unwrap_or_default()
            } else {
                state.secrets.seal("siem:token", s.token.as_bytes())?
            };
            Some(SiemConfig {
                kind: s.kind,
                target,
                tls: s.tls,
                token_sealed,
            })
        }
    };

    let secret_changed = |old: Option<&str>, new: Option<&str>| old != new;
    let details = json!({
        "spaceName": name,
        "requireDeviceApproval": input.require_device_approval,
        "personalServersAllowed": input.personal_servers_allowed,
        "sessionTtlSecs": ttl,
        "oidc": oidc.as_ref().map(|o| json!({
            "issuer": o.issuer,
            "clientId": o.client_id,
            "groupsClaim": o.groups_claim,
            "autoProvision": o.auto_provision,
            "clientSecretSet": !o.client_secret_sealed.is_empty(),
        })),
        "oidcSecretChanged": secret_changed(
            space.oidc.as_ref().map(|o| o.client_secret_sealed.as_str()),
            oidc.as_ref().map(|o| o.client_secret_sealed.as_str()),
        ),
        "siem": siem.as_ref().map(|s| json!({
            "kind": s.kind,
            "target": s.target,
            "tls": s.tls,
            "tokenSet": !s.token_sealed.is_empty(),
        })),
        "previous": {
            "spaceName": space.name,
            "requireDeviceApproval": space.require_device_approval,
            "personalServersAllowed": space.personal_servers_allowed,
            "sessionTtlSecs": space.session_ttl_secs,
            "oidcIssuer": space.oidc.as_ref().map(|o| o.issuer.clone()),
            "siemTarget": space.siem.as_ref().map(|s| s.target.clone()),
            "siemKind": space.siem.as_ref().map(|s| s.kind.clone()),
        },
    });
    space.name = name;
    space.require_device_approval = input.require_device_approval;
    space.personal_servers_allowed = input.personal_servers_allowed;
    let ttl_lowered = ttl < space.session_ttl_secs;
    space.session_ttl_secs = ttl;
    space.oidc = oidc;
    space.siem = siem;
    tx.space_update(&space).await?;
    // A shorter session lifetime applies to the sessions that exist, not
    // only to new ones: none may outlive `created_at + ttl` any more.
    if ttl_lowered {
        tx.sessions_clamp_ttl(ttl).await?;
    }
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("settings.update")
            .details(details)
            .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(domain::settings_out(&space)))
}
