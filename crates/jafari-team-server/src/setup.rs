//! First-time bootstrap (`jafari-team-server init`): the space, its two
//! certificate authorities and the owner's local account.

use jafari_team_proto::Role;
use serde_json::json;

use crate::audit::{self, AuditDraft};
use crate::domain::new_id;
use crate::model::{MemberRow, SpaceRow};
use crate::{AppState, ca, crypto, password, policy};

#[derive(Clone, Debug)]
pub struct InitParams {
    /// Short name used in key ids (`alice@<slug>/…`).
    pub slug: String,
    pub name: String,
    pub owner_login: String,
    pub owner_email: String,
    pub owner_name: String,
    /// Initial password; generated when absent. Replaced at first login.
    pub owner_password: Option<String>,
}

#[derive(Clone, Debug)]
pub struct InitOutcome {
    pub space_id: String,
    pub owner_id: String,
    /// Set only when the password was generated here: shown to the operator once.
    pub generated_password: Option<String>,
    pub user_ca: String,
    pub host_ca: String,
}

pub async fn init_space(state: &AppState, p: InitParams) -> Result<InitOutcome, String> {
    if !policy::valid_name(&p.slug) || p.slug.len() > 32 || p.slug != p.slug.to_ascii_lowercase() {
        return Err("the space name for key ids must be lowercase letters, digits, `-`, `_` or `.`, at most 32".into());
    }
    if !policy::valid_name(&p.owner_login) || p.owner_login.len() > 32 {
        return Err("the owner login must be letters, digits, `-`, `_` or `.`, at most 32".into());
    }
    if !p.owner_email.contains('@') {
        return Err("the owner email is not an email address".into());
    }
    let (password, generated) = match p.owner_password {
        Some(pw) if pw.len() >= password::MIN_INITIAL_PASSWORD_LEN => (pw, false),
        Some(_) => return Err("the initial password is too short".into()),
        None => (
            crypto::b64url(&crypto::random_bytes::<15>().map_err(|e| e.to_string())?),
            true,
        ),
    };
    let hash = {
        let pw = password.clone();
        tokio::task::spawn_blocking(move || password::hash_password(&pw))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
    };

    let now = state.now();
    let mut tx = state.store.begin().await.map_err(|e| e.to_string())?;
    if tx.space_lock().await.map_err(|e| e.to_string())?.is_some() {
        return Err("this database already holds a space".into());
    }
    let space = SpaceRow {
        id: new_id(),
        slug: p.slug.clone(),
        name: p.name.clone(),
        require_device_approval: false,
        personal_servers_allowed: true,
        session_ttl_secs: crate::domain::DEFAULT_SESSION_TTL_SECS,
        oidc: None,
        siem: None,
        next_serial: 1,
        krl_version: 1,
        config_version: 1,
        ca_version: 1,
        created_at: now,
    };
    tx.space_insert(&space).await.map_err(|e| e.to_string())?;
    let user_ca =
        ca::generate(&state.secrets, ca::KIND_USER, &p.slug, now).map_err(|e| e.message)?;
    let host_ca =
        ca::generate(&state.secrets, ca::KIND_HOST, &p.slug, now).map_err(|e| e.message)?;
    let owner = MemberRow {
        id: new_id(),
        login: p.owner_login,
        email: p.owner_email,
        display_name: p.owner_name,
        role: Role::Owner,
        active: true,
        idp_groups: vec![],
        created_at: now,
        last_seen_at: None,
        password_hash: Some(hash),
        must_change_password: true,
        totp_secret_sealed: None,
        totp_confirmed: false,
        totp_last_step: 0,
        oidc_subject: None,
    };
    let work = async {
        tx.ca_insert(&user_ca).await?;
        tx.ca_insert(&host_ca).await?;
        tx.member_insert(&owner).await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("space.init")
                .details(json!({"space": space.slug, "name": space.name})),
        )
        .await?;
        for c in [&user_ca, &host_ca] {
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("ca.create").details(
                    json!({"kind": c.kind, "fingerprint": c.fingerprint, "signer": c.signer}),
                ),
            )
            .await?;
        }
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("member.create")
                .member(&owner)
                .details(json!({"role": "owner", "email": owner.email, "by": "init"})),
        )
        .await?;
        Ok::<(), crate::store::StoreError>(())
    };
    work.await.map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(InitOutcome {
        space_id: space.id,
        owner_id: owner.id,
        generated_password: generated.then_some(password),
        user_ca: user_ca.public_key,
        host_ca: host_ca.public_key,
    })
}
