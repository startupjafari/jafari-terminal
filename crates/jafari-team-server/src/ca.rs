//! The space's certificate authorities at rest and in use (TD-004/005).
//!
//! A private key lives either sealed with the server secret in the database
//! (`signer = "file"`, the default) or inside a PKCS#11 token
//! (`signer = "pkcs11"`, `JAFARI_TEAM_CA_BACKEND=pkcs11`). Either way it is
//! used only through a [`CaSigner`]; the rest of the server never sees key
//! bytes. The configured backend decides where *new* keys are made (at
//! `init` and on a rotation); existing rows keep the backend they were made
//! with, so a sealed installation moves into an HSM by one CA rotation.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use jafari_team_ca::pkcs11::{KeyAlg, KeyRef, Pkcs11Signer, Pkcs11Token, TokenRef};
use jafari_team_ca::ssh_key::{HashAlg, PublicKey};
use jafari_team_ca::{CaRevocations, CaSigner, FileSigner, Krl};
use jafari_team_proto::CaInfo;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::AppState;
use crate::audit::{self, AuditDraft};
use crate::config::{CaBackend, Pkcs11Settings};
use crate::crypto::SecretBox;
use crate::error::{ApiErr, ApiResult};
use crate::model::{CaRow, SpaceRow, ThrottleRow};
use crate::notify::{self, Notice, SEVERITY_CRITICAL};
use crate::store::Tx;

pub const KIND_USER: &str = "user";
pub const KIND_HOST: &str = "host";
pub const SIGNER_FILE: &str = "file";
pub const SIGNER_PKCS11: &str = "pkcs11";

/// Where an HSM-held CA key is (`cas.signer_ref`). Nothing secret: the
/// token's PIN is configuration, never stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HsmKeyRef {
    pub v: u32,
    /// Token label or `slot:<n>`, as configured when the key was made.
    pub token: String,
    pub label: String,
    /// `CKA_ID`, hex.
    pub id: String,
    pub alg: String,
}

impl HsmKeyRef {
    fn new(token: &TokenRef, key: &KeyRef) -> Self {
        Self {
            v: 1,
            token: match token {
                TokenRef::Label(l) => l.clone(),
                TokenRef::Slot(n) => format!("slot:{n}"),
            },
            label: key.label.clone(),
            id: hex::encode(&key.id),
            alg: key.alg.as_str().to_owned(),
        }
    }

    fn key(&self) -> ApiResult<KeyRef> {
        Ok(KeyRef {
            label: self.label.clone(),
            id: hex::decode(&self.id).map_err(ApiErr::internal)?,
            alg: KeyAlg::parse(&self.alg)
                .ok_or_else(|| ApiErr::internal(format!("unknown HSM key type `{}`", self.alg)))?,
        })
    }

    fn of(row: &CaRow) -> ApiResult<Self> {
        let text = row
            .signer_ref
            .as_deref()
            .ok_or_else(|| ApiErr::internal("an HSM-held CA without its key reference"))?;
        let r: Self = serde_json::from_str(text).map_err(ApiErr::internal)?;
        if r.v != 1 {
            return Err(ApiErr::internal("unknown HSM key reference version"));
        }
        Ok(r)
    }
}

/// What the audit log records about where a CA key is.
pub fn signer_details(row: &CaRow) -> serde_json::Value {
    // A sealed CA has no key reference: reading one would log a false
    // internal error (`init` printed two).
    if row.signer != SIGNER_PKCS11 {
        return serde_json::Value::Null;
    }
    match HsmKeyRef::of(row) {
        Ok(r) => json!({"token": r.token, "label": r.label, "keyType": r.alg}),
        Err(_) => serde_json::Value::Null,
    }
}

fn seal_purpose(kind: &str, id: &str) -> String {
    format!("ca:{kind}:{id}")
}

/// Generates a new authority and seals its private key (the default
/// backend). [`Signers::generate`] picks the configured backend.
pub fn generate(secrets: &SecretBox, kind: &str, space_slug: &str, now: i64) -> ApiResult<CaRow> {
    let id = uuid::Uuid::new_v4().to_string();
    let signer = FileSigner::generate(&format!("jafari-team {kind} ca ({space_slug})"))?;
    let private = signer.to_openssh()?;
    let public = signer.public_key();
    Ok(CaRow {
        sealed_key: secrets.seal(&seal_purpose(kind, &id), private.as_bytes())?,
        id,
        kind: kind.to_owned(),
        public_key: public.to_openssh().map_err(ApiErr::internal)?,
        fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        signer: SIGNER_FILE.to_owned(),
        created_at: now,
        active: true,
        retired_at: None,
        signer_ref: None,
    })
}

pub const STATE_SIGNING: &str = "signing";
pub const STATE_TRUST_ONLY: &str = "trust-only";
pub const STATE_RETIRED: &str = "retired";

/// The authority of `kind` that signs new certificates: the newest trusted
/// one. During a rotation the previous one is still trusted but signs nothing.
pub fn signing_row<'a>(cas: &'a [CaRow], kind: &str) -> Option<&'a CaRow> {
    cas.iter()
        .filter(|c| c.kind == kind && c.active)
        .max_by_key(|c| c.created_at)
}

pub fn state_of(cas: &[CaRow], row: &CaRow) -> &'static str {
    if !row.active {
        STATE_RETIRED
    } else if signing_row(cas, &row.kind).is_some_and(|s| s.id == row.id) {
        STATE_SIGNING
    } else {
        STATE_TRUST_ONLY
    }
}

/// Whether `row` is the first authority of its kind: certificates recorded
/// before rotation existed name no CA and belong to it.
pub fn is_first(cas: &[CaRow], row: &CaRow) -> bool {
    cas.iter()
        .filter(|c| c.kind == row.kind)
        .min_by_key(|c| c.created_at)
        .is_some_and(|c| c.id == row.id)
}

pub fn info(cas: &[CaRow], row: &CaRow) -> CaInfo {
    CaInfo {
        kind: row.kind.clone(),
        public_key: row.public_key.clone(),
        fingerprint: row.fingerprint.clone(),
        signer: row.signer.clone(),
        created_at: row.created_at,
        active: row.active,
        id: row.id.clone(),
        state: state_of(cas, row).to_owned(),
        retired_at: row.retired_at,
        needed_until: None,
        blockers: Vec::new(),
    }
}

/// Opened signers, by CA id, and the HSM session pool. A cache only: any
/// node can rebuild it from the database, the server secret and the token.
pub struct Signers {
    open: Mutex<HashMap<String, Arc<dyn CaSigner>>>,
    backend: CaBackend,
    token: Mutex<Option<Arc<Pkcs11Token>>>,
}

impl Default for Signers {
    fn default() -> Self {
        Self::new(CaBackend::Sealed)
    }
}

impl std::fmt::Debug for Signers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Signers(..)")
    }
}

impl Signers {
    pub fn new(backend: CaBackend) -> Self {
        Self {
            open: Mutex::new(HashMap::new()),
            backend,
            token: Mutex::new(None),
        }
    }

    fn pkcs11(&self) -> ApiResult<&Pkcs11Settings> {
        match &self.backend {
            CaBackend::Pkcs11(p) => Ok(p),
            CaBackend::Sealed => Err(ApiErr::internal(
                "this CA key is in an HSM, but JAFARI_TEAM_CA_BACKEND is not `pkcs11`",
            )),
        }
    }

    /// The token, opened on first use and kept; a failure is not cached.
    pub fn token(&self) -> ApiResult<Arc<Pkcs11Token>> {
        let settings = self.pkcs11()?;
        let mut slot = self
            .token
            .lock()
            .map_err(|_| ApiErr::internal("HSM state lock poisoned"))?;
        if let Some(t) = slot.as_ref() {
            return Ok(t.clone());
        }
        let opened = Arc::new(Pkcs11Token::open(&settings.token)?);
        *slot = Some(opened.clone());
        Ok(opened)
    }

    /// Makes the key of a new authority with the configured backend. With an
    /// HSM, the first CA of a kind uses the key already under the configured
    /// label if there is one (it must be non-extractable); every later one
    /// (a rotation) is generated under that label plus a suffix.
    pub fn generate(
        &self,
        secrets: &SecretBox,
        cas: &[CaRow],
        kind: &str,
        space_slug: &str,
        now: i64,
    ) -> ApiResult<CaRow> {
        let settings = match &self.backend {
            CaBackend::Sealed => return generate(secrets, kind, space_slug, now),
            CaBackend::Pkcs11(p) => p,
        };
        let token = self.token()?;
        let id = uuid::Uuid::new_v4().to_string();
        let base = if kind == KIND_USER {
            &settings.user_ca_label
        } else {
            &settings.host_ca_label
        };
        let first = !cas.iter().any(|c| c.kind == kind);
        let existing = if first { token.find(base)? } else { None };
        let (key, public) = match existing {
            Some(found) => found,
            None => {
                let label = if first {
                    base.clone()
                } else {
                    format!("{base}-{}", &id[..8])
                };
                if token.find(&label)?.is_some() {
                    return Err(ApiErr::conflict(format!(
                        "the HSM already holds a key labelled `{label}`"
                    )));
                }
                let alg = token.pick_alg(settings.key_type)?;
                token.generate(&label, alg)?
            }
        };
        let public = PublicKey::new(
            public.key_data().clone(),
            format!("jafari-team {kind} ca ({space_slug})"),
        );
        let reference = HsmKeyRef::new(&settings.token.token, &key);
        Ok(CaRow {
            id,
            kind: kind.to_owned(),
            public_key: public.to_openssh().map_err(ApiErr::internal)?,
            fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
            signer: SIGNER_PKCS11.to_owned(),
            sealed_key: String::new(),
            created_at: now,
            active: true,
            retired_at: None,
            signer_ref: Some(serde_json::to_string(&reference).map_err(ApiErr::internal)?),
        })
    }

    fn open_row(&self, secrets: &SecretBox, row: &CaRow) -> ApiResult<Arc<dyn CaSigner>> {
        let signer: Arc<dyn CaSigner> = match row.signer.as_str() {
            SIGNER_FILE => {
                let pem = secrets
                    .open(&seal_purpose(&row.kind, &row.id), &row.sealed_key)
                    .map_err(ApiErr::internal)?;
                let pem = std::str::from_utf8(&pem).map_err(ApiErr::internal)?;
                Arc::new(FileSigner::from_openssh(pem)?)
            }
            SIGNER_PKCS11 => {
                let key = HsmKeyRef::of(row)?.key()?;
                Arc::new(Pkcs11Signer::new(self.token()?, key)?)
            }
            other => {
                return Err(ApiErr::internal(format!(
                    "CA signer `{other}` is not supported by this build"
                )));
            }
        };
        // The public key in the row is what clients and agents trust; a key
        // that does not match it must never sign.
        if signer.public_key().fingerprint(HashAlg::Sha256).to_string() != row.fingerprint {
            return Err(ApiErr::internal("CA key does not match its public key"));
        }
        Ok(signer)
    }

    /// The signer of the signing authority of `kind`, and that CA's id.
    pub fn for_kind(
        &self,
        secrets: &SecretBox,
        cas: &[CaRow],
        kind: &str,
    ) -> ApiResult<(Arc<dyn CaSigner>, String)> {
        let row = signing_row(cas, kind)
            .ok_or_else(|| ApiErr::internal(format!("no active {kind} CA")))?;
        if let Ok(open) = self.open.lock()
            && let Some(signer) = open.get(&row.id)
        {
            return Ok((signer.clone(), row.id.clone()));
        }
        let signer = self.open_row(secrets, row)?;
        if let Ok(mut open) = self.open.lock() {
            open.insert(row.id.clone(), signer.clone());
        }
        Ok((signer, row.id.clone()))
    }

    /// Start-up check: every trusted authority's key can be opened and
    /// matches its public key (a missing HSM key or a wrong PIN stops the
    /// node instead of failing the first certificate).
    pub fn check(&self, secrets: &SecretBox, cas: &[CaRow]) -> ApiResult<()> {
        if matches!(self.backend, CaBackend::Pkcs11(_)) {
            self.token()?;
        }
        for row in cas.iter().filter(|c| c.active) {
            // Run at start-up only: the operator reads this message, so it
            // names the authority and the cause (a wrong server secret after
            // a restore, ADMIN_GUIDE §12.4).
            if row.signer == SIGNER_FILE
                && let Err(e) = secrets.open(&seal_purpose(&row.kind, &row.id), &row.sealed_key)
            {
                let mut err = ApiErr::internal(&e);
                err.message = format!(
                    "the {} CA key ({}) cannot be opened: {e}",
                    row.kind, row.fingerprint
                );
                return Err(err);
            }
            self.open_row(secrets, row)?;
        }
        Ok(())
    }
}

// ───────────────────────── issuance limit ─────────────────────────

/// Length of one counting window of the issuance limit.
pub const ISSUE_WINDOW_SECS: i64 = 60;

fn issue_key(ca_id: &str) -> String {
    format!("ca-issue:{ca_id}")
}

/// Counts one signature by `ca_id` against the configured limit per minute,
/// in the request's transaction (it commits with the certificate). Over the
/// limit the request is refused with `429`, and the alarm — an audit record
/// `ca.issuance.limited` and a critical notification, once per window — is
/// written by a separate task: the refused request's transaction rolls back.
///
/// An HSM stops the key from being copied, not from being used by whoever
/// controls this process; the limit turns mass issuance through the API (a
/// stolen session in a loop, a runaway script, a bug) into a loud, bounded
/// event. It does not stop an attacker who runs code inside the server.
pub async fn issuance_guard(
    state: &AppState,
    tx: &mut dyn Tx,
    ca_id: &str,
    kind: &str,
    now: i64,
) -> ApiResult<()> {
    let limit = i64::from(state.config.ca_issue_limit_per_minute);
    if limit == 0 {
        return Ok(());
    }
    let key = issue_key(ca_id);
    let mut row = tx
        .throttle_get(&key)
        .await?
        .filter(|t| now - t.last_failure_at < ISSUE_WINDOW_SECS)
        .unwrap_or(ThrottleRow {
            key,
            failures: 0,
            last_failure_at: now,
            locked_until: 0,
        });
    if row.failures >= limit {
        let window_start = row.last_failure_at;
        tracing::error!(
            kind,
            ca = ca_id,
            limit,
            "CA issuance limit reached: certificates are refused until the minute is over"
        );
        raise_issuance_alarm(
            state.clone(),
            ca_id.to_owned(),
            kind.to_owned(),
            limit,
            window_start,
            now,
        );
        return Err(ApiErr::rate_limited(window_start + ISSUE_WINDOW_SECS - now));
    }
    row.failures += 1;
    // Lets housekeeping drop the row once the window is long over.
    row.locked_until = row.last_failure_at + ISSUE_WINDOW_SECS;
    tx.throttle_put(&row).await?;
    Ok(())
}

fn raise_issuance_alarm(
    state: AppState,
    ca_id: String,
    kind: String,
    limit: i64,
    window_start: i64,
    now: i64,
) {
    tokio::spawn(async move {
        let written: ApiResult<()> = async {
            let mut tx = state.store.begin().await?;
            let flag = format!("ca-issue-alarm:{ca_id}");
            if tx
                .throttle_get(&flag)
                .await?
                .is_some_and(|t| t.last_failure_at == window_start)
            {
                return Ok(());
            }
            tx.throttle_put(&ThrottleRow {
                key: flag,
                failures: 1,
                last_failure_at: window_start,
                locked_until: window_start + ISSUE_WINDOW_SECS,
            })
            .await?;
            let details = json!({
                "kind": kind,
                "caId": ca_id,
                "limitPerMinute": limit,
                "windowStart": window_start,
            });
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("ca.issuance.limited").details(details.clone()),
            )
            .await?;
            notify::raise(
                tx.as_mut(),
                now,
                Notice::new(
                    "ca.issuance.limited",
                    SEVERITY_CRITICAL,
                    format!(
                        "The {kind} CA reached its limit of {limit} certificates per minute; \
                         further certificates are refused until the minute is over"
                    ),
                )
                .details(details),
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        if let Err(error) = written {
            tracing::error!(error = %error.message, "cannot record the CA issuance alarm");
        }
    });
}

/// Public key lines of the trusted authorities of one kind: one normally,
/// two (old and new) while a rotation is open.
pub fn public_keys(cas: &[CaRow], kind: &str) -> Vec<String> {
    cas.iter()
        .filter(|c| c.kind == kind && c.active)
        .map(|c| c.public_key.clone())
        .collect()
}

/// The binary KRL agents install as `RevokedKeys`: serials under every user
/// CA, device keys as explicit keys. Entries whose certificates have all
/// expired are left out (they can no longer authenticate anyway).
pub async fn build_krl(
    tx: &mut dyn Tx,
    space: &SpaceRow,
    cas: &[CaRow],
    now: i64,
) -> ApiResult<Vec<u8>> {
    let entries = tx.krl_entries_active(now).await?;
    let serials: Vec<u64> = entries
        .iter()
        .filter_map(|e| e.serial)
        .map(|s| s as u64)
        .collect();
    let mut keys = Vec::new();
    for line in entries.iter().filter_map(|e| e.public_key.as_deref()) {
        let key = PublicKey::from_openssh(line).map_err(ApiErr::internal)?;
        let blob = key.to_bytes().map_err(ApiErr::internal)?;
        if !keys.contains(&blob) {
            keys.push(blob);
        }
    }
    let mut krl_cas = Vec::new();
    // Every user CA, active or not: a certificate signed before a rotation
    // must stay revoked.
    for ca in cas.iter().filter(|c| c.kind == KIND_USER) {
        let key = PublicKey::from_openssh(&ca.public_key).map_err(ApiErr::internal)?;
        krl_cas.push(CaRevocations {
            ca_key: key.to_bytes().map_err(ApiErr::internal)?,
            serials: serials.clone(),
            key_ids: Vec::new(),
        });
    }
    let krl = Krl {
        version: space.krl_version as u64,
        comment: format!("jafari-team {}", space.slug),
        cas: krl_cas,
        keys,
    };
    Ok(krl.encode(now.max(0) as u64))
}

pub fn krl_base64(krl: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(krl)
}

/// Parses a public key line and insists on plain ed25519 (TD-003): returns
/// the normalised line without a comment and its SHA-256 fingerprint.
pub fn parse_ed25519(line: &str) -> Result<(PublicKey, String, String), &'static str> {
    if line.len() > 1024 {
        return Err("the public key is too long");
    }
    let key = PublicKey::from_openssh(line.trim()).map_err(|_| "not an OpenSSH public key")?;
    if !key.key_data().is_ed25519() {
        return Err("only ed25519 keys are accepted");
    }
    let key = PublicKey::new(key.key_data().clone(), "");
    let normalised = key.to_openssh().map_err(|_| "not an OpenSSH public key")?;
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    Ok((key, normalised, fingerprint))
}
