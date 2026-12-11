//! First-time bootstrap (`jafari-team-server init`): the space, its two
//! certificate authorities and the owner's local account.

use jafari_team_proto::Role;
use serde_json::json;

use crate::audit::{self, AuditDraft};
use crate::crypto::SecretBox;
use crate::domain::new_id;
use crate::model::{MemberExt, MemberRow, SpaceExt, SpaceRow};
use crate::notify::{self, Notice, SEVERITY_CRITICAL};
use crate::records::{self, ChangeRow, KIND_PENDING_CHANGE};
use crate::store::Store;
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
        ext: SpaceExt::default(),
    };
    tx.space_insert(&space).await.map_err(|e| e.to_string())?;
    let user_ca = state
        .signers
        .generate(&state.secrets, &[], ca::KIND_USER, &p.slug, now)
        .map_err(|e| e.message)?;
    let host_ca = state
        .signers
        .generate(&state.secrets, &[], ca::KIND_HOST, &p.slug, now)
        .map_err(|e| e.message)?;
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
        ext: MemberExt::default(),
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
                AuditDraft::server("ca.create").details(json!({
                    "kind": c.kind,
                    "fingerprint": c.fingerprint,
                    "signer": c.signer,
                    "hsmKey": ca::signer_details(c),
                })),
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

/// What `rotate-secret` re-sealed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RotateOutcome {
    pub cas: usize,
    pub totp_secrets: usize,
    pub settings_secrets: usize,
    pub pending_changes: usize,
}

/// Re-seals everything the server secret protects — CA private keys, TOTP
/// secrets, the OIDC client secret, the SIEM and webhook tokens (also inside
/// pending four-eyes changes) — from `old` to `new`, in one transaction:
/// either every value opens with the old secret and is stored under the new
/// one, or nothing changes.
///
/// Run it with every node stopped: a node still holding the old secret can
/// open nothing afterwards.
pub async fn rotate_secret(
    store: &dyn Store,
    old: &SecretBox,
    new: &SecretBox,
    now: i64,
) -> Result<RotateOutcome, String> {
    let reseal = |purpose: &str, sealed: &str| -> Result<String, String> {
        let plain = old.open(purpose, sealed).map_err(|_| {
            format!("`{purpose}` does not open with the current secret: nothing was changed")
        })?;
        new.seal(purpose, &plain).map_err(|e| e.to_string())
    };
    let err = |e: crate::store::StoreError| e.to_string();
    let mut out = RotateOutcome::default();
    let mut tx = store.begin().await.map_err(err)?;
    let mut space = tx
        .space_lock()
        .await
        .map_err(err)?
        .ok_or("no space yet: there is nothing to re-seal")?;

    for mut row in tx.cas().await.map_err(err)? {
        if row.signer != ca::SIGNER_FILE || row.sealed_key.is_empty() {
            continue;
        }
        row.sealed_key = reseal(&format!("ca:{}:{}", row.kind, row.id), &row.sealed_key)?;
        tx.ca_update(&row).await.map_err(err)?;
        out.cas += 1;
    }
    for listed in tx.members().await.map_err(err)? {
        if listed.totp_secret_sealed.is_none() {
            continue;
        }
        let Some(mut member) = tx.member_lock(&listed.id).await.map_err(err)? else {
            continue;
        };
        if let Some(sealed) = &member.totp_secret_sealed {
            member.totp_secret_sealed = Some(reseal(&format!("totp:{}", member.id), sealed)?);
            tx.member_update(&member).await.map_err(err)?;
            out.totp_secrets += 1;
        }
    }
    if let Some(oidc) = space
        .oidc
        .as_mut()
        .filter(|o| !o.client_secret_sealed.is_empty())
    {
        oidc.client_secret_sealed = reseal("oidc:client-secret", &oidc.client_secret_sealed)?;
        out.settings_secrets += 1;
    }
    if let Some(siem) = space.siem.as_mut().filter(|s| !s.token_sealed.is_empty()) {
        siem.token_sealed = reseal("siem:token", &siem.token_sealed)?;
        out.settings_secrets += 1;
    }
    if let Some(hook) = space
        .ext
        .notify
        .as_mut()
        .filter(|n| !n.token_sealed.is_empty())
    {
        hook.token_sealed = reseal("notify:token", &hook.token_sealed)?;
        out.settings_secrets += 1;
    }
    // A proposed change of the security settings carries a sealed webhook
    // token until it is decided.
    let changes: Vec<ChangeRow> = records::list(tx.as_mut(), KIND_PENDING_CHANGE)
        .await
        .map_err(err)?;
    for mut change in changes {
        let Some(sealed) = change
            .action
            .get("token_sealed")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            continue;
        };
        change.action["token_sealed"] = json!(reseal("notify:token", &sealed)?);
        records::put(
            tx.as_mut(),
            KIND_PENDING_CHANGE,
            &change.public.id,
            &change,
            change.public.created_at,
        )
        .await
        .map_err(err)?;
        out.pending_changes += 1;
    }
    tx.space_update(&space).await.map_err(err)?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("secret.rotate").details(json!({
            "cas": out.cas,
            "totpSecrets": out.totp_secrets,
            "settingsSecrets": out.settings_secrets,
            "pendingChanges": out.pending_changes,
            "by": "cli",
        })),
    )
    .await
    .map_err(err)?;
    tx.commit().await.map_err(err)?;
    Ok(out)
}

/// The way out when four-eyes is on and nobody is left to approve (the
/// second administrator is gone): somebody with access to the server's
/// configuration and database switches it off. Loud: audited and notified.
pub async fn disable_four_eyes(store: &dyn Store, now: i64) -> Result<bool, String> {
    let err = |e: crate::store::StoreError| e.to_string();
    let mut tx = store.begin().await.map_err(err)?;
    let mut space = tx.space_lock().await.map_err(err)?.ok_or("no space yet")?;
    if !space.ext.four_eyes {
        return Ok(false);
    }
    space.ext.four_eyes = false;
    tx.space_update(&space).await.map_err(err)?;
    let record = audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("settings.security.update")
            .details(json!({"fourEyes": false, "by": "cli disable-four-eyes"})),
    )
    .await
    .map_err(err)?;
    notify::raise(
        tx.as_mut(),
        now,
        Notice::new(
            "settings.four_eyes",
            SEVERITY_CRITICAL,
            "Four-eyes was switched OFF from the server's command line",
        )
        .details(json!({"fourEyes": false, "by": "cli"}))
        .audit(&record),
    )
    .await
    .map_err(err)?;
    tx.commit().await.map_err(err)?;
    Ok(true)
}
