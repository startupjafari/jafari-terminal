//! Certificate authority of a Jafari Terminal team space.
//!
//! The Team Server holds two authorities (TD-004): one signs **user**
//! certificates for device keys, one signs **host** certificates for servers.
//! A private key lives behind [`CaSigner`]: [`FileSigner`] for small installs,
//! an HSM (PKCS#11) for large ones (TD-005) — callers never see key bytes.
//!
//! Nothing here talks to a network or a database; policy (who may get which
//! principals, for how long) is decided by the caller and passed in.

pub mod krl;
#[cfg(feature = "pkcs11")]
pub mod pkcs11;

use std::fmt;

use ssh_key::certificate::{Builder, CertType};
use ssh_key::private::{Ed25519Keypair, KeypairData};
use ssh_key::public::KeyData;
use ssh_key::{Certificate, HashAlg, PrivateKey, PublicKey, Signature, SshSig};
use zeroize::Zeroize;

pub use krl::{CaRevocations, Krl};
pub use ssh_key;

/// SSHSIG namespace for device-key proofs (never reuse for anything else).
pub const PROOF_NAMESPACE: &str = "jafari-team-device-proof-v1";
/// Shortest and longest user certificate the CA will sign (TD-003).
pub const MIN_TTL_SECS: u64 = 15 * 60;
pub const MAX_TTL_SECS: u64 = 12 * 3600;
/// Clock skew allowance between Team Server and targets.
pub const BACKDATE_SECS: u64 = 60;
/// Shortest certificate signed when a time-limited grant is about to end:
/// the certificate is clamped to the grant instead of outliving it.
pub const MIN_CLAMPED_TTL_SECS: u64 = 60;
/// Longest lifetime of an emergency (break-glass) certificate (TD-014).
pub const MAX_EMERGENCY_TTL_SECS: u64 = 90 * 86_400;

#[derive(Debug, thiserror::Error)]
pub enum CaError {
    #[error("ssh key: {0}")]
    Key(#[from] ssh_key::Error),
    #[error("random source unavailable: {0}")]
    Random(String),
    #[error("certificate lifetime {0} s is outside {MIN_TTL_SECS}..={MAX_TTL_SECS} s")]
    Ttl(u64),
    #[error("a user certificate needs at least one principal")]
    NoPrincipals,
    #[error("invalid {0}")]
    Invalid(&'static str),
    #[error("device proof rejected: {0}")]
    Proof(&'static str),
    #[error("signer: {0}")]
    Signer(String),
}

pub type CaResult<T> = Result<T, CaError>;

/// Where a CA private key lives. Implementations sign; they never export.
pub trait CaSigner: Send + Sync {
    fn public_key(&self) -> &PublicKey;
    /// Signs `message` with the CA key (the to-be-signed certificate body).
    fn sign(&self, message: &[u8]) -> CaResult<Signature>;
}

/// CA key held in process memory, loaded from an OpenSSH private key file.
pub struct FileSigner {
    key: PrivateKey,
    public: PublicKey,
}

impl fmt::Debug for FileSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileSigner")
            .field(
                "fingerprint",
                &self.public.fingerprint(HashAlg::Sha256).to_string(),
            )
            .finish_non_exhaustive()
    }
}

impl FileSigner {
    /// New random ed25519 authority.
    pub fn generate(comment: &str) -> CaResult<Self> {
        Ok(Self::from_private(generate_ed25519(comment)?))
    }

    pub fn from_private(key: PrivateKey) -> Self {
        let public = key.public_key().clone();
        Self { key, public }
    }

    /// Parses an OpenSSH private key (`-----BEGIN OPENSSH PRIVATE KEY-----`).
    pub fn from_openssh(pem: &str) -> CaResult<Self> {
        Ok(Self::from_private(PrivateKey::from_openssh(pem)?))
    }

    /// OpenSSH private key text, for the caller to encrypt and store.
    pub fn to_openssh(&self) -> CaResult<zeroize::Zeroizing<String>> {
        Ok(self.key.to_openssh(ssh_key::LineEnding::LF)?)
    }
}

impl CaSigner for FileSigner {
    fn public_key(&self) -> &PublicKey {
        &self.public
    }

    fn sign(&self, message: &[u8]) -> CaResult<Signature> {
        use signature::Signer;
        self.key
            .try_sign(message)
            .map_err(|e| CaError::Signer(e.to_string()))
    }
}

/// Bridges a [`CaSigner`] to what `ssh_key`'s certificate builder wants.
struct Bridge<'a>(&'a dyn CaSigner);

impl signature::Signer<Signature> for Bridge<'_> {
    fn try_sign(&self, msg: &[u8]) -> Result<Signature, signature::Error> {
        self.0.sign(msg).map_err(signature::Error::from_source)
    }
}

impl From<&Bridge<'_>> for KeyData {
    fn from(b: &Bridge<'_>) -> Self {
        b.0.public_key().key_data().clone()
    }
}

fn random<const N: usize>() -> CaResult<[u8; N]> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|e| CaError::Random(e.to_string()))?;
    Ok(b)
}

/// New ed25519 private key (device keys in tests, CA keys in [`FileSigner`]).
pub fn generate_ed25519(comment: &str) -> CaResult<PrivateKey> {
    let mut seed = random::<32>()?;
    let key = PrivateKey::new(
        KeypairData::Ed25519(Ed25519Keypair::from_seed(&seed)),
        comment,
    );
    seed.zeroize();
    Ok(key?)
}

/// `member@space/device/serial` — what sshd writes to its log on every login
/// and what a KRL can revoke by (docs/teams/ARCHITECTURE.md §3.1).
pub fn key_id(member: &str, space: &str, device: &str, serial: u64) -> String {
    format!("{member}@{space}/{device}/{serial}")
}

/// Everything the policy decided about one user certificate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserCertRequest {
    pub serial: u64,
    pub key_id: String,
    /// Access labels (`env-prod`, `grp-billing` …); never empty.
    pub principals: Vec<String>,
    /// Unix seconds "now" as the Team Server sees it.
    pub now: u64,
    pub ttl_secs: u64,
    pub permit_pty: bool,
    pub permit_port_forwarding: bool,
    pub permit_agent_forwarding: bool,
    /// CIDR list for the `source-address` critical option; empty = anywhere.
    pub source_addresses: Vec<String>,
}

fn valid_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@' | '/' | ':'))
}

/// Signs a user certificate for a device public key.
pub fn issue_user_certificate(
    ca: &dyn CaSigner,
    device_key: &PublicKey,
    req: &UserCertRequest,
) -> CaResult<Certificate> {
    issue_user_certificate_with_limits(ca, device_key, req, MIN_TTL_SECS, MAX_TTL_SECS)
}

/// Same, with the caller's own bounds on the lifetime. Two callers need
/// them: a certificate clamped to the end of a time-limited grant
/// ([`MIN_CLAMPED_TTL_SECS`]) and an emergency certificate
/// ([`MAX_EMERGENCY_TTL_SECS`]). Whatever is asked, nothing longer than
/// [`MAX_EMERGENCY_TTL_SECS`] is ever signed.
pub fn issue_user_certificate_with_limits(
    ca: &dyn CaSigner,
    device_key: &PublicKey,
    req: &UserCertRequest,
    min_ttl_secs: u64,
    max_ttl_secs: u64,
) -> CaResult<Certificate> {
    let max_ttl_secs = max_ttl_secs.min(MAX_EMERGENCY_TTL_SECS);
    if req.ttl_secs == 0 || !(min_ttl_secs..=max_ttl_secs).contains(&req.ttl_secs) {
        return Err(CaError::Ttl(req.ttl_secs));
    }
    if req.principals.is_empty() {
        return Err(CaError::NoPrincipals);
    }
    if !req.principals.iter().all(|p| valid_label(p)) {
        return Err(CaError::Invalid("principal"));
    }
    if !valid_label(&req.key_id) {
        return Err(CaError::Invalid("key id"));
    }
    if !req.source_addresses.iter().all(|a| valid_label(a)) {
        return Err(CaError::Invalid("source address"));
    }
    let mut b = Builder::new(
        random::<32>()?.to_vec(),
        device_key.key_data().clone(),
        req.now.saturating_sub(BACKDATE_SECS),
        req.now + req.ttl_secs,
    )?;
    b.serial(req.serial)?
        .cert_type(CertType::User)?
        .key_id(req.key_id.as_str())?;
    for p in &req.principals {
        b.valid_principal(p.as_str())?;
    }
    if req.permit_pty {
        b.extension("permit-pty", "")?;
    }
    if req.permit_port_forwarding {
        b.extension("permit-port-forwarding", "")?;
    }
    if req.permit_agent_forwarding {
        b.extension("permit-agent-forwarding", "")?;
    }
    if !req.source_addresses.is_empty() {
        b.critical_option("source-address", req.source_addresses.join(","))?;
    }
    Ok(b.sign(&Bridge(ca))?)
}

/// Signs a host certificate: `hostnames` are the names and addresses clients
/// connect to (the certificate is valid for exactly these).
pub fn issue_host_certificate(
    ca: &dyn CaSigner,
    host_key: &PublicKey,
    serial: u64,
    hostnames: &[String],
    now: u64,
    ttl_secs: u64,
) -> CaResult<Certificate> {
    if hostnames.is_empty() || !hostnames.iter().all(|h| valid_label(h)) {
        return Err(CaError::Invalid("host name"));
    }
    let mut b = Builder::new(
        random::<32>()?.to_vec(),
        host_key.key_data().clone(),
        now.saturating_sub(BACKDATE_SECS),
        now + ttl_secs,
    )?;
    b.serial(serial)?
        .cert_type(CertType::Host)?
        .key_id(format!("host/{}", hostnames[0]))?;
    for h in hostnames {
        b.valid_principal(h.as_str())?;
    }
    Ok(b.sign(&Bridge(ca))?)
}

/// What a client does with a presented host certificate: signed by one of the
/// space's host CAs, of type host, in date, and naming the host dialled.
pub fn host_certificate_trusted(
    cert: &Certificate,
    host_cas: &[PublicKey],
    host: &str,
    now: u64,
) -> bool {
    let fps: Vec<_> = host_cas
        .iter()
        .map(|k| k.fingerprint(HashAlg::Sha256))
        .collect();
    cert.cert_type() == CertType::Host
        && cert.validate_at(now, fps.iter()).is_ok()
        && cert.valid_principals().iter().any(|p| p == host)
}

/// The exact bytes a device signs to prove it holds its private key when it
/// asks for a certificate: bound to the session and a server nonce.
pub fn proof_message(session_id: &str, device_id: &str, nonce: &str) -> Vec<u8> {
    format!("{PROOF_NAMESPACE}\n{session_id}\n{device_id}\n{nonce}").into_bytes()
}

/// Client side: PEM `SSH SIGNATURE` over [`proof_message`].
pub fn sign_proof(
    device: &PrivateKey,
    session_id: &str,
    device_id: &str,
    nonce: &str,
) -> CaResult<String> {
    let sig = device.sign(
        PROOF_NAMESPACE,
        HashAlg::Sha512,
        &proof_message(session_id, device_id, nonce),
    )?;
    Ok(sig.to_pem(ssh_key::LineEnding::LF)?)
}

/// Server side: the proof was made by the registered device key.
pub fn verify_proof(
    device_key: &PublicKey,
    session_id: &str,
    device_id: &str,
    nonce: &str,
    proof_pem: &str,
) -> CaResult<()> {
    let sig = SshSig::from_pem(proof_pem).map_err(|_| CaError::Proof("not an SSH signature"))?;
    if sig.public_key() != device_key.key_data() {
        return Err(CaError::Proof("signed by another key"));
    }
    device_key
        .verify(
            PROOF_NAMESPACE,
            &proof_message(session_id, device_id, nonce),
            &sig,
        )
        .map_err(|_| CaError::Proof("bad signature"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(serial: u64) -> UserCertRequest {
        UserCertRequest {
            serial,
            key_id: key_id("alice", "acme", "laptop-1", serial),
            principals: vec!["env-staging".into(), "env-prod".into()],
            now: 1_800_000_000,
            ttl_secs: 8 * 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        }
    }

    #[test]
    fn user_certificate_carries_policy() {
        let ca = FileSigner::generate("user ca").unwrap();
        let device = generate_ed25519("device").unwrap();
        let cert = issue_user_certificate(&ca, device.public_key(), &req(1001)).unwrap();
        assert_eq!(cert.serial(), 1001);
        assert_eq!(cert.key_id(), "alice@acme/laptop-1/1001");
        assert_eq!(cert.valid_principals(), ["env-staging", "env-prod"]);
        assert_eq!(cert.valid_after(), 1_800_000_000 - BACKDATE_SECS);
        assert_eq!(cert.valid_before(), 1_800_000_000 + 8 * 3600);
        assert!(cert.extensions().contains_key("permit-pty"));
        assert!(!cert.extensions().contains_key("permit-port-forwarding"));
        let fp = ca.public_key().fingerprint(HashAlg::Sha256);
        cert.validate_at(1_800_000_100, [&fp]).unwrap();
        assert!(
            cert.validate_at(1_800_000_000 + 9 * 3600, [&fp]).is_err(),
            "expired"
        );
    }

    #[test]
    fn refuses_bad_requests() {
        let ca = FileSigner::generate("user ca").unwrap();
        let device = generate_ed25519("device").unwrap();
        let k = device.public_key();
        assert!(matches!(
            issue_user_certificate(
                &ca,
                k,
                &UserCertRequest {
                    ttl_secs: 60,
                    ..req(1)
                }
            ),
            Err(CaError::Ttl(60))
        ));
        assert!(matches!(
            issue_user_certificate(
                &ca,
                k,
                &UserCertRequest {
                    ttl_secs: 13 * 3600,
                    ..req(1)
                }
            ),
            Err(CaError::Ttl(_))
        ));
        assert!(matches!(
            issue_user_certificate(
                &ca,
                k,
                &UserCertRequest {
                    principals: vec![],
                    ..req(1)
                }
            ),
            Err(CaError::NoPrincipals)
        ));
        assert!(matches!(
            issue_user_certificate(
                &ca,
                k,
                &UserCertRequest {
                    principals: vec!["a,b".into()],
                    ..req(1)
                }
            ),
            Err(CaError::Invalid("principal"))
        ));
    }

    #[test]
    fn custom_limits_never_exceed_the_emergency_maximum() {
        let ca = FileSigner::generate("ca").unwrap();
        let device = generate_ed25519("d").unwrap();
        let key = device.public_key();
        let mut r = req(9);
        r.ttl_secs = MIN_CLAMPED_TTL_SECS;
        assert!(issue_user_certificate(&ca, key, &r).is_err());
        let cert =
            issue_user_certificate_with_limits(&ca, key, &r, MIN_CLAMPED_TTL_SECS, MAX_TTL_SECS)
                .unwrap();
        assert_eq!(cert.valid_before(), r.now + MIN_CLAMPED_TTL_SECS);
        r.ttl_secs = 30 * 86_400;
        assert!(issue_user_certificate(&ca, key, &r).is_err());
        assert!(
            issue_user_certificate_with_limits(&ca, key, &r, 86_400, MAX_EMERGENCY_TTL_SECS)
                .is_ok()
        );
        r.ttl_secs = MAX_EMERGENCY_TTL_SECS + 1;
        assert!(issue_user_certificate_with_limits(&ca, key, &r, 0, u64::MAX).is_err());
        r.ttl_secs = 0;
        assert!(issue_user_certificate_with_limits(&ca, key, &r, 0, u64::MAX).is_err());
    }

    #[test]
    fn source_address_is_a_critical_option() {
        let ca = FileSigner::generate("user ca").unwrap();
        let device = generate_ed25519("device").unwrap();
        let r = UserCertRequest {
            source_addresses: vec!["10.0.0.0/8".into(), "192.168.1.0/24".into()],
            ..req(5)
        };
        let cert = issue_user_certificate(&ca, device.public_key(), &r).unwrap();
        assert_eq!(
            cert.critical_options()
                .get("source-address")
                .map(String::as_str),
            Some("10.0.0.0/8,192.168.1.0/24")
        );
    }

    #[test]
    fn host_certificate_trust() {
        let ca = FileSigner::generate("host ca").unwrap();
        let other = FileSigner::generate("other").unwrap();
        let host = generate_ed25519("host").unwrap();
        let names = vec!["prod-01.acme.internal".to_string(), "10.0.0.5".to_string()];
        let cert = issue_host_certificate(&ca, host.public_key(), 1, &names, 1_800_000_000, 86_400)
            .unwrap();
        let cas = [ca.public_key().clone()];
        assert!(host_certificate_trusted(
            &cert,
            &cas,
            "prod-01.acme.internal",
            1_800_000_100
        ));
        assert!(host_certificate_trusted(
            &cert,
            &cas,
            "10.0.0.5",
            1_800_000_100
        ));
        assert!(!host_certificate_trusted(
            &cert,
            &cas,
            "evil.example",
            1_800_000_100
        ));
        assert!(
            !host_certificate_trusted(&cert, &cas, "10.0.0.5", 1_800_000_000 + 90_000),
            "expired"
        );
        assert!(!host_certificate_trusted(
            &cert,
            &[other.public_key().clone()],
            "10.0.0.5",
            1_800_000_100
        ));
        // A user certificate is never a host certificate.
        let user = issue_user_certificate(&ca, host.public_key(), &req(9)).unwrap();
        assert!(!host_certificate_trusted(
            &user,
            &cas,
            "env-prod",
            1_800_000_100
        ));
    }

    #[test]
    fn device_proof_binds_session_device_and_nonce() {
        let device = generate_ed25519("device").unwrap();
        let thief = generate_ed25519("thief").unwrap();
        let proof = sign_proof(&device, "sess-1", "dev-1", "nonce-1").unwrap();
        verify_proof(device.public_key(), "sess-1", "dev-1", "nonce-1", &proof).unwrap();
        assert!(verify_proof(device.public_key(), "sess-2", "dev-1", "nonce-1", &proof).is_err());
        assert!(verify_proof(device.public_key(), "sess-1", "dev-1", "nonce-2", &proof).is_err());
        let forged = sign_proof(&thief, "sess-1", "dev-1", "nonce-1").unwrap();
        assert!(verify_proof(device.public_key(), "sess-1", "dev-1", "nonce-1", &forged).is_err());
        assert!(
            verify_proof(device.public_key(), "sess-1", "dev-1", "nonce-1", "garbage").is_err()
        );
    }

    #[test]
    fn file_signer_round_trips() {
        let ca = FileSigner::generate("user ca").unwrap();
        let pem = ca.to_openssh().unwrap();
        let again = FileSigner::from_openssh(&pem).unwrap();
        assert_eq!(ca.public_key(), again.public_key());
        assert!(!format!("{ca:?}").contains("PRIVATE"));
    }
}
