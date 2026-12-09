//! The space's certificate authorities at rest and in use (TD-004/005).
//!
//! Private keys are sealed with the server secret before they reach the
//! database and are opened only into a [`CaSigner`]; the rest of the server
//! signs through that trait and never sees key bytes. `signer = "pkcs11"` is
//! reserved for an HSM-backed implementation of the same trait.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use jafari_team_ca::ssh_key::{HashAlg, PublicKey};
use jafari_team_ca::{CaRevocations, CaSigner, FileSigner, Krl};
use jafari_team_proto::CaInfo;

use crate::crypto::SecretBox;
use crate::error::{ApiErr, ApiResult};
use crate::model::{CaRow, SpaceRow};
use crate::store::Tx;

pub const KIND_USER: &str = "user";
pub const KIND_HOST: &str = "host";
pub const SIGNER_FILE: &str = "file";

fn seal_purpose(kind: &str, id: &str) -> String {
    format!("ca:{kind}:{id}")
}

/// Generates a new authority and seals its private key.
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

/// Opened signers, by CA id. A cache only: any node can rebuild it from the
/// database and the server secret.
#[derive(Default)]
pub struct Signers {
    open: Mutex<HashMap<String, Arc<dyn CaSigner>>>,
}

impl std::fmt::Debug for Signers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Signers(..)")
    }
}

impl Signers {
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
        if row.signer != SIGNER_FILE {
            return Err(ApiErr::internal(format!(
                "CA signer `{}` is not supported by this build",
                row.signer
            )));
        }
        let pem = secrets
            .open(&seal_purpose(&row.kind, &row.id), &row.sealed_key)
            .map_err(ApiErr::internal)?;
        let pem = std::str::from_utf8(&pem).map_err(ApiErr::internal)?;
        let signer = FileSigner::from_openssh(pem)?;
        // The public key in the row is what clients and agents trust; a sealed
        // key that does not match it must never sign.
        if signer.public_key().fingerprint(HashAlg::Sha256).to_string() != row.fingerprint {
            return Err(ApiErr::internal("CA key does not match its public key"));
        }
        let signer: Arc<dyn CaSigner> = Arc::new(signer);
        if let Ok(mut open) = self.open.lock() {
            open.insert(row.id.clone(), signer.clone());
        }
        Ok((signer, row.id.clone()))
    }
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
