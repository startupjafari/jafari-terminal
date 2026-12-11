//! A minimal, strict WebAuthn relying party for local accounts (TD-006).
//!
//! Security keys and passkeys are a second factor next to TOTP. Only what
//! this server needs is implemented, and every check that is implemented is
//! strict:
//!
//! - algorithms: ES256 (ECDSA P-256 with SHA-256, COSE −7) and EdDSA
//!   (Ed25519, COSE −8); nothing else is offered or accepted;
//! - client data: `type`, the exact origin of the public URL, no
//!   cross-origin use, and the challenge, which the server issued, stores
//!   hashed and accepts once within five minutes;
//! - authenticator data: the SHA-256 of the RP ID (the public URL's host),
//!   user presence always, user verification when configured, no trailing
//!   bytes;
//! - the signature counter: a value that does not grow (unless the
//!   authenticator keeps none and always sends 0) means a cloned key and is
//!   refused.
//!
//! **Attestation is not verified.** The server asks for `none`; a `packed`
//! statement is accepted and ignored. It therefore does not know which make
//! of authenticator a member registered — only that the member, signed in
//! with password and TOTP, presented this public key. That is what a second
//! factor needs; restricting members to certified hardware would need
//! attestation roots and is not done.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ciborium::Value;
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// COSE algorithm identifiers.
pub const ALG_ES256: i64 = -7;
pub const ALG_EDDSA: i64 = -8;
/// How long a challenge may be answered.
pub const CHALLENGE_TTL_SECS: i64 = 300;
/// The timeout the browser is given (milliseconds).
pub const TIMEOUT_MS: u32 = 300_000;

const MAX_CLIENT_DATA: usize = 4 * 1024;
const MAX_ATTESTATION: usize = 64 * 1024;
const MAX_AUTH_DATA: usize = 16 * 1024;
const MAX_CREDENTIAL_ID: usize = 1023;

const FLAG_UP: u8 = 0x01;
const FLAG_UV: u8 = 0x04;
const FLAG_AT: u8 = 0x40;
const FLAG_ED: u8 = 0x80;

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum WebauthnError {
    #[error("malformed client data: {0}")]
    ClientData(&'static str),
    #[error("the client data is for another kind of ceremony")]
    Type,
    #[error("the request came from another origin")]
    Origin,
    #[error("the challenge is unknown, used or expired")]
    Challenge,
    #[error("the authenticator data is for another relying party")]
    RpId,
    #[error("the security key was not touched (no user presence)")]
    UserPresence,
    #[error("the security key did not verify the user (PIN or biometrics required)")]
    UserVerification,
    #[error("malformed authenticator data: {0}")]
    AuthData(&'static str),
    #[error("unsupported attestation: {0}")]
    Attestation(&'static str),
    #[error("unsupported or malformed public key: {0}")]
    Key(&'static str),
    #[error("the signature does not verify")]
    Signature,
    #[error("the signature counter went back from {stored} to {got}: the key may be cloned")]
    CounterRegression { stored: u32, got: u32 },
}

pub type WebauthnResult<T> = Result<T, WebauthnError>;

/// This server as a relying party.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelyingParty {
    /// The public URL's host (`team.acme.com`).
    pub id: String,
    /// The public URL's origin (`https://team.acme.com[:port]`).
    pub origin: String,
    pub require_uv: bool,
}

/// A credential's public key as stored: the COSE algorithm and the raw key
/// (`x ‖ y` for ES256, the 32-byte point for EdDSA).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CredentialKey {
    pub alg: i64,
    pub raw: Vec<u8>,
}

/// What a successful registration yields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewCredential {
    pub credential_id: Vec<u8>,
    pub key: CredentialKey,
    pub sign_count: u32,
    pub user_verified: bool,
    /// Attestation format the authenticator sent (`none` or `packed`).
    pub attestation_format: String,
}

/// What a successful assertion yields.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Assertion {
    pub sign_count: u32,
    pub user_verified: bool,
}

pub fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Strict base64url without padding (what browsers' JSON helpers send);
/// a trailing `=` is tolerated.
pub fn unb64(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text.trim_end_matches('=')).ok()
}

/// SHA-256 of a challenge, hex: how a challenge is stored and found.
pub fn challenge_hash(challenge: &[u8]) -> String {
    hex::encode(Sha256::digest(challenge))
}

#[derive(Deserialize)]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
    #[serde(default, rename = "crossOrigin")]
    cross_origin: Option<bool>,
}

/// The challenge a client-data JSON answers (to find the stored one).
pub fn client_challenge(client_data_json: &[u8]) -> WebauthnResult<Vec<u8>> {
    if client_data_json.len() > MAX_CLIENT_DATA {
        return Err(WebauthnError::ClientData("too long"));
    }
    let cd: ClientData = serde_json::from_slice(client_data_json)
        .map_err(|_| WebauthnError::ClientData("not the expected JSON"))?;
    unb64(&cd.challenge).ok_or(WebauthnError::ClientData("challenge is not base64url"))
}

fn check_client_data(
    rp: &RelyingParty,
    client_data_json: &[u8],
    kind: &str,
    expected_challenge: &[u8],
) -> WebauthnResult<()> {
    if client_data_json.len() > MAX_CLIENT_DATA {
        return Err(WebauthnError::ClientData("too long"));
    }
    let cd: ClientData = serde_json::from_slice(client_data_json)
        .map_err(|_| WebauthnError::ClientData("not the expected JSON"))?;
    if cd.kind != kind {
        return Err(WebauthnError::Type);
    }
    let challenge =
        unb64(&cd.challenge).ok_or(WebauthnError::ClientData("challenge is not base64url"))?;
    if !crate::crypto::ct_eq(&challenge, expected_challenge) || challenge.is_empty() {
        return Err(WebauthnError::Challenge);
    }
    if cd.origin != rp.origin {
        return Err(WebauthnError::Origin);
    }
    // Used inside a frame of another site: never for this console.
    if cd.cross_origin == Some(true) {
        return Err(WebauthnError::Origin);
    }
    Ok(())
}

/// The fixed head of authenticator data: RP ID hash, flags, counter.
struct AuthHead {
    flags: u8,
    sign_count: u32,
}

fn check_head(rp: &RelyingParty, auth_data: &[u8]) -> WebauthnResult<AuthHead> {
    if auth_data.len() < 37 {
        return Err(WebauthnError::AuthData("shorter than 37 bytes"));
    }
    if auth_data.len() > MAX_AUTH_DATA {
        return Err(WebauthnError::AuthData("too long"));
    }
    let expected = Sha256::digest(rp.id.as_bytes());
    if !crate::crypto::ct_eq(&auth_data[..32], expected.as_slice()) {
        return Err(WebauthnError::RpId);
    }
    let flags = auth_data[32];
    if flags & FLAG_UP == 0 {
        return Err(WebauthnError::UserPresence);
    }
    if rp.require_uv && flags & FLAG_UV == 0 {
        return Err(WebauthnError::UserVerification);
    }
    let sign_count =
        u32::from_be_bytes([auth_data[33], auth_data[34], auth_data[35], auth_data[36]]);
    Ok(AuthHead { flags, sign_count })
}

/// Reads one CBOR item from the front of `rest`, advancing it.
fn cbor_item(rest: &mut &[u8], what: &'static str) -> WebauthnResult<Value> {
    ciborium::de::from_reader_with_recursion_limit(&mut *rest, 16)
        .map_err(|_| WebauthnError::AuthData(what))
}

fn map_get<'a>(map: &'a [(Value, Value)], key: &Value) -> Option<&'a Value> {
    map.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn int_key(n: i64) -> Value {
    Value::Integer(n.into())
}

fn as_i64(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Integer(i) => i64::try_from(*i).ok(),
        _ => None,
    }
}

/// Parses a COSE_Key and checks it is a valid ES256 or EdDSA key.
pub fn parse_cose_key(cose: &Value) -> WebauthnResult<CredentialKey> {
    let Value::Map(map) = cose else {
        return Err(WebauthnError::Key("not a COSE map"));
    };
    let kty = as_i64(map_get(map, &int_key(1)));
    let alg = as_i64(map_get(map, &int_key(3)));
    let crv = as_i64(map_get(map, &int_key(-1)));
    let bytes = |k: i64| match map_get(map, &int_key(k)) {
        Some(Value::Bytes(b)) => Some(b.clone()),
        _ => None,
    };
    match (kty, alg, crv) {
        (Some(2), Some(ALG_ES256), Some(1)) => {
            let (Some(x), Some(y)) = (bytes(-2), bytes(-3)) else {
                return Err(WebauthnError::Key("EC2 key without x or y"));
            };
            if x.len() != 32 || y.len() != 32 {
                return Err(WebauthnError::Key("P-256 coordinates are 32 bytes"));
            }
            let mut raw = x;
            raw.extend_from_slice(&y);
            es256_key(&raw)?;
            Ok(CredentialKey {
                alg: ALG_ES256,
                raw,
            })
        }
        (Some(1), Some(ALG_EDDSA), Some(6)) => {
            let x = bytes(-2).ok_or(WebauthnError::Key("OKP key without x"))?;
            ed25519_key(&x)?;
            Ok(CredentialKey {
                alg: ALG_EDDSA,
                raw: x,
            })
        }
        _ => Err(WebauthnError::Key("only ES256 (P-256) and EdDSA (Ed25519)")),
    }
}

fn es256_key(raw: &[u8]) -> WebauthnResult<p256::ecdsa::VerifyingKey> {
    let mut sec1 = Vec::with_capacity(65);
    sec1.push(0x04);
    sec1.extend_from_slice(raw);
    p256::ecdsa::VerifyingKey::from_sec1_bytes(&sec1)
        .map_err(|_| WebauthnError::Key("not a point on P-256"))
}

fn ed25519_key(raw: &[u8]) -> WebauthnResult<ed25519_dalek::VerifyingKey> {
    let bytes: [u8; 32] = raw
        .try_into()
        .map_err(|_| WebauthnError::Key("an Ed25519 key is 32 bytes"))?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(&bytes)
        .map_err(|_| WebauthnError::Key("not an Ed25519 point"))?;
    if key.is_weak() {
        return Err(WebauthnError::Key("a weak Ed25519 key"));
    }
    Ok(key)
}

/// Checks a `navigator.credentials.create()` answer against the challenge
/// this server issued.
pub fn verify_registration(
    rp: &RelyingParty,
    expected_challenge: &[u8],
    client_data_json: &[u8],
    attestation_object: &[u8],
) -> WebauthnResult<NewCredential> {
    check_client_data(rp, client_data_json, "webauthn.create", expected_challenge)?;
    if attestation_object.len() > MAX_ATTESTATION {
        return Err(WebauthnError::Attestation("too long"));
    }
    let mut rest = attestation_object;
    let Value::Map(att) = cbor_item(&mut rest, "attestation object is not CBOR")? else {
        return Err(WebauthnError::Attestation("not a map"));
    };
    if !rest.is_empty() {
        return Err(WebauthnError::Attestation("trailing bytes"));
    }
    let text = |k: &str| Value::Text(k.to_owned());
    let format = match map_get(&att, &text("fmt")) {
        Some(Value::Text(f)) => f.clone(),
        _ => return Err(WebauthnError::Attestation("no fmt")),
    };
    // Attestation is not verified (module docs): `none` is what we ask for,
    // `packed` is what some authenticators send anyway.
    if !matches!(format.as_str(), "none" | "packed") {
        return Err(WebauthnError::Attestation("only `none` and `packed`"));
    }
    if !matches!(map_get(&att, &text("attStmt")), Some(Value::Map(_))) {
        return Err(WebauthnError::Attestation("no attStmt"));
    }
    let Some(Value::Bytes(auth_data)) = map_get(&att, &text("authData")) else {
        return Err(WebauthnError::Attestation("no authData"));
    };
    let head = check_head(rp, auth_data)?;
    if head.flags & FLAG_AT == 0 {
        return Err(WebauthnError::AuthData("no attested credential data"));
    }
    let mut rest = &auth_data[37..];
    if rest.len() < 18 {
        return Err(WebauthnError::AuthData(
            "attested credential data is cut short",
        ));
    }
    // AAGUID (16 bytes): which make of authenticator. Not trusted without
    // attestation, so not kept.
    rest = &rest[16..];
    let id_len = usize::from(u16::from_be_bytes([rest[0], rest[1]]));
    rest = &rest[2..];
    if id_len == 0 || id_len > MAX_CREDENTIAL_ID || rest.len() < id_len {
        return Err(WebauthnError::AuthData("bad credential id length"));
    }
    let credential_id = rest[..id_len].to_vec();
    rest = &rest[id_len..];
    let cose = cbor_item(&mut rest, "credential public key is not CBOR")?;
    let key = parse_cose_key(&cose)?;
    if head.flags & FLAG_ED != 0 {
        cbor_item(&mut rest, "extensions are not CBOR")?;
    }
    if !rest.is_empty() {
        return Err(WebauthnError::AuthData("trailing bytes"));
    }
    Ok(NewCredential {
        credential_id,
        key,
        sign_count: head.sign_count,
        user_verified: head.flags & FLAG_UV != 0,
        attestation_format: format,
    })
}

/// Checks a `navigator.credentials.get()` answer for a stored credential
/// whose last counter value was `stored_count`.
pub fn verify_assertion(
    rp: &RelyingParty,
    expected_challenge: &[u8],
    key: &CredentialKey,
    stored_count: u32,
    client_data_json: &[u8],
    auth_data: &[u8],
    signature: &[u8],
) -> WebauthnResult<Assertion> {
    check_client_data(rp, client_data_json, "webauthn.get", expected_challenge)?;
    let head = check_head(rp, auth_data)?;
    if head.flags & FLAG_AT != 0 {
        return Err(WebauthnError::AuthData(
            "an assertion carries no credential data",
        ));
    }
    let mut rest = &auth_data[37..];
    if head.flags & FLAG_ED != 0 {
        cbor_item(&mut rest, "extensions are not CBOR")?;
    }
    if !rest.is_empty() {
        return Err(WebauthnError::AuthData("trailing bytes"));
    }
    let mut signed = auth_data.to_vec();
    signed.extend_from_slice(&Sha256::digest(client_data_json));
    match key.alg {
        ALG_ES256 => {
            use p256::ecdsa::signature::Verifier;
            let vk = es256_key(&key.raw)?;
            let sig = p256::ecdsa::Signature::from_der(signature)
                .map_err(|_| WebauthnError::Signature)?;
            vk.verify(&signed, &sig)
                .map_err(|_| WebauthnError::Signature)?;
        }
        ALG_EDDSA => {
            let vk = ed25519_key(&key.raw)?;
            let sig = ed25519_dalek::Signature::from_slice(signature)
                .map_err(|_| WebauthnError::Signature)?;
            vk.verify_strict(&signed, &sig)
                .map_err(|_| WebauthnError::Signature)?;
        }
        _ => return Err(WebauthnError::Key("unknown stored algorithm")),
    }
    // Only after the signature: an unsigned counter proves nothing.
    let got = head.sign_count;
    if (got != 0 || stored_count != 0) && got <= stored_count {
        return Err(WebauthnError::CounterRegression {
            stored: stored_count,
            got,
        });
    }
    Ok(Assertion {
        sign_count: got,
        user_verified: head.flags & FLAG_UV != 0,
    })
}

/// Test vectors: an authenticator made of a P-256 or Ed25519 key, producing
/// the exact bytes a browser would send.
#[cfg(test)]
pub mod testkit {
    use super::*;

    #[allow(missing_debug_implementations)] // holds private keys
    pub enum AuthKey {
        Es256(p256::ecdsa::SigningKey),
        Ed25519(ed25519_dalek::SigningKey),
    }

    #[allow(missing_debug_implementations)]
    pub struct Authenticator {
        pub key: AuthKey,
        pub credential_id: Vec<u8>,
        pub counter: u32,
        pub flags: u8,
        pub rp_id: String,
        pub origin: String,
    }

    impl Authenticator {
        pub fn es256(seed: u8, rp: &RelyingParty) -> Self {
            let mut bytes = [seed; 32];
            bytes[0] = 1;
            Self::with(
                AuthKey::Es256(p256::ecdsa::SigningKey::from_slice(&bytes).unwrap()),
                seed,
                rp,
            )
        }

        pub fn ed25519(seed: u8, rp: &RelyingParty) -> Self {
            Self::with(
                AuthKey::Ed25519(ed25519_dalek::SigningKey::from_bytes(&[seed; 32])),
                seed,
                rp,
            )
        }

        fn with(key: AuthKey, seed: u8, rp: &RelyingParty) -> Self {
            Self {
                key,
                credential_id: vec![seed; 20],
                counter: 0,
                flags: FLAG_UP | FLAG_UV,
                rp_id: rp.id.clone(),
                origin: rp.origin.clone(),
            }
        }

        pub fn cose(&self) -> Vec<u8> {
            let map = match &self.key {
                AuthKey::Es256(k) => {
                    let point = k.verifying_key().to_sec1_point(false);
                    let point = point.as_bytes();
                    Value::Map(vec![
                        (int_key(1), int_key(2)),
                        (int_key(3), int_key(ALG_ES256)),
                        (int_key(-1), int_key(1)),
                        (int_key(-2), Value::Bytes(point[1..33].to_vec())),
                        (int_key(-3), Value::Bytes(point[33..65].to_vec())),
                    ])
                }
                AuthKey::Ed25519(k) => Value::Map(vec![
                    (int_key(1), int_key(1)),
                    (int_key(3), int_key(ALG_EDDSA)),
                    (int_key(-1), int_key(6)),
                    (
                        int_key(-2),
                        Value::Bytes(k.verifying_key().to_bytes().to_vec()),
                    ),
                ]),
            };
            let mut out = Vec::new();
            ciborium::ser::into_writer(&map, &mut out).unwrap();
            out
        }

        fn head(&self, extra_flags: u8) -> Vec<u8> {
            let mut a = Sha256::digest(self.rp_id.as_bytes()).to_vec();
            a.push(self.flags | extra_flags);
            a.extend_from_slice(&self.counter.to_be_bytes());
            a
        }

        pub fn client_data(&self, kind: &str, challenge: &[u8]) -> Vec<u8> {
            serde_json::to_vec(&serde_json::json!({
                "type": kind,
                "challenge": b64(challenge),
                "origin": self.origin,
                "crossOrigin": false,
            }))
            .unwrap()
        }

        /// `(clientDataJSON, attestationObject)` of a registration.
        pub fn register(&self, challenge: &[u8]) -> (Vec<u8>, Vec<u8>) {
            let mut auth = self.head(FLAG_AT);
            auth.extend_from_slice(&[0u8; 16]);
            auth.extend_from_slice(&(self.credential_id.len() as u16).to_be_bytes());
            auth.extend_from_slice(&self.credential_id);
            auth.extend_from_slice(&self.cose());
            let att = Value::Map(vec![
                (Value::Text("fmt".into()), Value::Text("none".into())),
                (Value::Text("attStmt".into()), Value::Map(vec![])),
                (Value::Text("authData".into()), Value::Bytes(auth)),
            ]);
            let mut out = Vec::new();
            ciborium::ser::into_writer(&att, &mut out).unwrap();
            (self.client_data("webauthn.create", challenge), out)
        }

        /// `(clientDataJSON, authenticatorData, signature)` of a sign-in;
        /// the counter goes up first.
        pub fn assert(&mut self, challenge: &[u8]) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
            self.counter += 1;
            let client = self.client_data("webauthn.get", challenge);
            self.sign_with(client)
        }

        pub fn sign_with(&self, client: Vec<u8>) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
            let auth = self.head(0);
            let mut signed = auth.clone();
            signed.extend_from_slice(&Sha256::digest(&client));
            let sig = match &self.key {
                AuthKey::Es256(k) => {
                    use p256::ecdsa::signature::Signer;
                    let s: p256::ecdsa::Signature = k.sign(&signed);
                    s.to_der().as_bytes().to_vec()
                }
                AuthKey::Ed25519(k) => {
                    use ed25519_dalek::Signer;
                    k.sign(&signed).to_bytes().to_vec()
                }
            };
            (client, auth, sig)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testkit::Authenticator;
    use super::*;

    fn rp() -> RelyingParty {
        RelyingParty {
            id: "team.acme.test".into(),
            origin: "https://team.acme.test".into(),
            require_uv: false,
        }
    }

    const CHALLENGE: &[u8] = b"0123456789abcdef0123456789abcdef";

    fn registered(a: &Authenticator) -> NewCredential {
        let (cd, att) = a.register(CHALLENGE);
        verify_registration(&rp(), CHALLENGE, &cd, &att).unwrap()
    }

    #[test]
    fn es256_and_eddsa_register_and_sign_in() {
        for mut a in [
            Authenticator::es256(3, &rp()),
            Authenticator::ed25519(4, &rp()),
        ] {
            let cred = registered(&a);
            assert_eq!(cred.credential_id, a.credential_id);
            assert!(cred.user_verified);
            assert_eq!(cred.attestation_format, "none");
            let (cd, ad, sig) = a.assert(b"login-challenge");
            let ok =
                verify_assertion(&rp(), b"login-challenge", &cred.key, 0, &cd, &ad, &sig).unwrap();
            assert_eq!(ok.sign_count, 1);
        }
    }

    #[test]
    fn wrong_origin_rp_id_type_and_challenge_are_refused() {
        let mut a = Authenticator::es256(5, &rp());
        let cred = registered(&a);

        let mut evil = Authenticator::es256(5, &rp());
        evil.origin = "https://team.acme.test.evil.example".into();
        let (cd, att) = evil.register(CHALLENGE);
        assert_eq!(
            verify_registration(&rp(), CHALLENGE, &cd, &att),
            Err(WebauthnError::Origin)
        );
        let (cd, ad, sig) = evil.assert(b"c");
        assert_eq!(
            verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Origin)
        );

        let mut other_rp = Authenticator::es256(5, &rp());
        other_rp.rp_id = "acme.test".into();
        let (cd, ad, sig) = other_rp.assert(b"c");
        assert_eq!(
            verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::RpId)
        );

        // A registration answer replayed as a sign-in, and the other way.
        let (cd, att) = a.register(CHALLENGE);
        let _ = att;
        let (_, ad, sig) = a.sign_with(cd.clone());
        assert_eq!(
            verify_assertion(&rp(), CHALLENGE, &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Type)
        );

        // An answer to another challenge.
        let (cd, ad, sig) = a.assert(b"old");
        assert_eq!(
            verify_assertion(&rp(), b"new", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Challenge)
        );

        // Cross-origin use (an iframe of another site).
        let mut cross: serde_json::Value =
            serde_json::from_slice(&a.client_data("webauthn.get", b"x")).unwrap();
        cross["crossOrigin"] = serde_json::json!(true);
        let (cd, ad, sig) = a.sign_with(serde_json::to_vec(&cross).unwrap());
        assert_eq!(
            verify_assertion(&rp(), b"x", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Origin)
        );
    }

    #[test]
    fn signature_must_be_by_the_registered_key() {
        let a = Authenticator::ed25519(6, &rp());
        let cred = registered(&a);
        let mut thief = Authenticator::ed25519(7, &rp());
        let (cd, ad, sig) = thief.assert(b"c");
        assert_eq!(
            verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Signature)
        );
        // Tampered authenticator data (counter changed after signing).
        let mut honest = Authenticator::ed25519(6, &rp());
        let (cd, mut ad, sig) = honest.assert(b"c");
        ad[36] ^= 0x10;
        assert_eq!(
            verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::Signature)
        );
    }

    #[test]
    fn counter_must_grow_unless_the_key_keeps_none() {
        let mut a = Authenticator::es256(8, &rp());
        let cred = registered(&a);
        a.counter = 41;
        let (cd, ad, sig) = a.assert(b"c");
        let check = |stored| verify_assertion(&rp(), b"c", &cred.key, stored, &cd, &ad, &sig);
        assert_eq!(check(41).unwrap().sign_count, 42);
        assert_eq!(
            check(42),
            Err(WebauthnError::CounterRegression {
                stored: 42,
                got: 42
            })
        );
        assert_eq!(
            check(50),
            Err(WebauthnError::CounterRegression {
                stored: 50,
                got: 42
            })
        );
        // An authenticator without a counter always sends 0: accepted, but
        // 0 after a key that counted is a regression.
        let zero = Authenticator::ed25519(9, &rp());
        let cred = registered(&zero);
        let (cd, ad, sig) = zero.sign_with(zero.client_data("webauthn.get", b"z"));
        let check = |stored| verify_assertion(&rp(), b"z", &cred.key, stored, &cd, &ad, &sig);
        assert_eq!(check(0).unwrap().sign_count, 0);
        assert_eq!(
            check(5),
            Err(WebauthnError::CounterRegression { stored: 5, got: 0 })
        );
    }

    #[test]
    fn presence_always_and_verification_when_required() {
        let strict = RelyingParty {
            require_uv: true,
            ..rp()
        };
        let mut a = Authenticator::es256(10, &rp());
        let cred = registered(&a);
        a.flags = FLAG_UP;
        let (cd, ad, sig) = a.assert(b"c");
        assert!(verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig).is_ok());
        assert_eq!(
            verify_assertion(&strict, b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::UserVerification)
        );
        let (cd, att) = a.register(CHALLENGE);
        assert_eq!(
            verify_registration(&strict, CHALLENGE, &cd, &att),
            Err(WebauthnError::UserVerification)
        );
        a.flags = 0;
        let (cd, ad, sig) = a.assert(b"c");
        assert_eq!(
            verify_assertion(&rp(), b"c", &cred.key, 0, &cd, &ad, &sig),
            Err(WebauthnError::UserPresence)
        );
    }

    #[test]
    fn malformed_and_unsupported_input_is_refused() {
        let a = Authenticator::es256(11, &rp());
        let (cd, mut att) = a.register(CHALLENGE);
        att.push(0);
        assert!(verify_registration(&rp(), CHALLENGE, &cd, &att).is_err());
        assert!(verify_registration(&rp(), CHALLENGE, &cd, b"\xff\x00").is_err());
        assert!(verify_registration(&rp(), CHALLENGE, b"{}", b"").is_err());
        // An RS256 key (COSE -257) is not offered and not accepted.
        let rsa = Value::Map(vec![(int_key(1), int_key(3)), (int_key(3), int_key(-257))]);
        assert!(parse_cose_key(&rsa).is_err());
        // A point that is not on the curve.
        let bad = Value::Map(vec![
            (int_key(1), int_key(2)),
            (int_key(3), int_key(ALG_ES256)),
            (int_key(-1), int_key(1)),
            (int_key(-2), Value::Bytes(vec![1; 32])),
            (int_key(-3), Value::Bytes(vec![2; 32])),
        ]);
        assert!(parse_cose_key(&bad).is_err());
        assert_eq!(
            client_challenge(&a.client_data("webauthn.get", b"abc")).unwrap(),
            b"abc"
        );
        assert!(client_challenge(b"not json").is_err());
    }
}
