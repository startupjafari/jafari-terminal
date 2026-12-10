//! CA keys inside a PKCS#11 token (HSM), TD-005.
//!
//! The private key is generated in the token as sensitive and
//! non-extractable, or an existing key with those properties is used by its
//! label. The process only ever asks the token to sign; it never sees key
//! bytes. Ed25519 (`CKM_EDDSA`) is preferred; a token without it can hold an
//! ECDSA P-256 or P-384 key instead (OpenSSH accepts any of them as a CA).
//!
//! Sessions are pooled. A session the token no longer knows (the HSM
//! restarted, a network HSM reconnected, the login was lost) is thrown
//! away and the operation is retried once on a fresh, logged-in session.
//!
//! The PIN is handed in by the caller (read from a file or the environment);
//! it is kept in a `SecretString` and never appears in `Debug` output.

use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cryptoki::context::{CInitializeArgs, CInitializeFlags, Pkcs11};
use cryptoki::error::{Error as PkError, RvError};
use cryptoki::mechanism::eddsa::{EddsaParams, EddsaSignatureScheme};
use cryptoki::mechanism::{Mechanism, MechanismType};
use cryptoki::object::{Attribute, AttributeType, KeyType, ObjectClass, ObjectHandle};
use cryptoki::session::{Session, UserType};
use cryptoki::slot::Slot;
use cryptoki::types::AuthPin;
use ssh_key::public::{EcdsaPublicKey, Ed25519PublicKey, KeyData};
use ssh_key::{Algorithm, EcdsaCurve, HashAlg, Mpint, PublicKey, Signature};
use zeroize::Zeroizing;

use crate::{CaError, CaResult, CaSigner};

/// DER of the curve OIDs, as `CKA_EC_PARAMS` carries them.
const OID_ED25519: &[u8] = &[0x06, 0x03, 0x2B, 0x65, 0x70];
/// `PrintableString "edwards25519"`, the older way some tokens name it.
const NAME_ED25519: &[u8] = b"\x13\x0cedwards25519";
const OID_P256: &[u8] = &[0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07];
const OID_P384: &[u8] = &[0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x22];

/// Idle sessions kept open for reuse.
const MAX_IDLE_SESSIONS: usize = 8;

/// Which token of the module holds the CA keys.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TokenRef {
    Label(String),
    Slot(u64),
}

/// How to reach the token. The PIN comes from a file or the environment,
/// never from a command line.
#[derive(Clone)]
pub struct TokenConfig {
    pub module: PathBuf,
    pub token: TokenRef,
    pub pin: Zeroizing<String>,
}

impl fmt::Debug for TokenConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenConfig")
            .field("module", &self.module)
            .field("token", &self.token)
            .finish_non_exhaustive()
    }
}

/// Key type of a CA key in a token.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KeyAlg {
    Ed25519,
    EcdsaP256,
    EcdsaP384,
}

impl KeyAlg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ed25519 => "ed25519",
            Self::EcdsaP256 => "ecdsa-p256",
            Self::EcdsaP384 => "ecdsa-p384",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ed25519" => Some(Self::Ed25519),
            "ecdsa-p256" => Some(Self::EcdsaP256),
            "ecdsa-p384" => Some(Self::EcdsaP384),
            _ => None,
        }
    }

    fn ec_params(self) -> &'static [u8] {
        match self {
            Self::Ed25519 => OID_ED25519,
            Self::EcdsaP256 => OID_P256,
            Self::EcdsaP384 => OID_P384,
        }
    }

    fn mechanisms(self) -> [MechanismType; 2] {
        match self {
            Self::Ed25519 => [
                MechanismType::EDDSA,
                MechanismType::ECC_EDWARDS_KEY_PAIR_GEN,
            ],
            Self::EcdsaP256 | Self::EcdsaP384 => {
                [MechanismType::ECDSA, MechanismType::ECC_KEY_PAIR_GEN]
            }
        }
    }
}

/// Where one CA key lives in the token: what the database records.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyRef {
    pub label: String,
    /// `CKA_ID`.
    pub id: Vec<u8>,
    pub alg: KeyAlg,
}

fn err(what: &str, e: impl fmt::Display) -> CaError {
    CaError::Signer(format!("PKCS#11 {what}: {e}"))
}

/// Errors after which the session (or the login, or the whole library
/// state) is gone and a fresh session may succeed.
fn is_stale(e: &PkError) -> bool {
    matches!(
        e,
        PkError::Pkcs11(
            RvError::SessionHandleInvalid
                | RvError::SessionClosed
                | RvError::DeviceRemoved
                | RvError::DeviceError
                | RvError::TokenNotPresent
                | RvError::TokenNotRecognized
                | RvError::UserNotLoggedIn
                | RvError::CryptokiNotInitialized
                | RvError::ObjectHandleInvalid
                | RvError::KeyHandleInvalid,
            _
        )
    )
}

/// An opened PKCS#11 module and the token holding the CA keys.
pub struct Pkcs11Token {
    ctx: Pkcs11,
    slot: Slot,
    pin: AuthPin,
    idle: Mutex<Vec<Session>>,
    description: String,
}

impl fmt::Debug for Pkcs11Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pkcs11Token")
            .field("token", &self.description)
            .finish_non_exhaustive()
    }
}

impl Pkcs11Token {
    /// Loads the module, finds the token and checks that the PIN logs in.
    pub fn open(cfg: &TokenConfig) -> CaResult<Self> {
        let ctx = Pkcs11::new(&cfg.module).map_err(|e| err("module", e))?;
        match ctx.initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK)) {
            Ok(()) | Err(PkError::Pkcs11(RvError::CryptokiAlreadyInitialized, _)) => {}
            Err(e) => return Err(err("initialize", e)),
        }
        let slots = ctx.get_slots_with_token().map_err(|e| err("slots", e))?;
        let mut found = None;
        for slot in slots {
            let info = ctx.get_token_info(slot).map_err(|e| err("token info", e))?;
            let matches = match &cfg.token {
                TokenRef::Label(label) => info.label().trim_end() == label.as_str(),
                TokenRef::Slot(id) => slot.id() == *id,
            };
            if matches && info.token_initialized() {
                if found.is_some() {
                    return Err(err(
                        "token",
                        "more than one token has this label; name the slot instead",
                    ));
                }
                found = Some((slot, info.label().trim_end().to_owned()));
            }
        }
        let (slot, label) = found.ok_or_else(|| err("token", "no initialised token matches"))?;
        let token = Self {
            ctx,
            slot,
            pin: AuthPin::from(cfg.pin.as_str().to_owned()),
            idle: Mutex::new(Vec::new()),
            description: format!("slot {} `{label}`", slot.id()),
        };
        // Fails early on a wrong PIN instead of at the first certificate.
        token.with_session(|_| Ok(()))?;
        Ok(token)
    }

    fn fresh_session(&self) -> Result<Session, PkError> {
        let session = match self.ctx.open_rw_session(self.slot) {
            Err(PkError::Pkcs11(RvError::CryptokiNotInitialized, _)) => {
                // The library state was lost (a network HSM client restarted
                // underneath us): initialise again and retry once.
                match self
                    .ctx
                    .initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK))
                {
                    Ok(()) | Err(PkError::Pkcs11(RvError::CryptokiAlreadyInitialized, _)) => {}
                    Err(e) => return Err(e),
                }
                self.ctx.open_rw_session(self.slot)?
            }
            other => other?,
        };
        match session.login(UserType::User, Some(&self.pin)) {
            Ok(()) | Err(PkError::Pkcs11(RvError::UserAlreadyLoggedIn, _)) => Ok(session),
            Err(e) => Err(e),
        }
    }

    /// Runs `f` on a pooled session; on a stale-session error drops every
    /// idle session and retries once on a new one.
    fn with_session<R>(&self, f: impl Fn(&Session) -> Result<R, PkError>) -> CaResult<R> {
        let pooled = self.idle.lock().ok().and_then(|mut idle| idle.pop());
        let mut retried = pooled.is_none();
        let mut session = match pooled {
            Some(s) => s,
            None => self.fresh_session().map_err(|e| err("session", e))?,
        };
        loop {
            match f(&session) {
                Ok(value) => {
                    if let Ok(mut idle) = self.idle.lock()
                        && idle.len() < MAX_IDLE_SESSIONS
                    {
                        idle.push(session);
                    }
                    return Ok(value);
                }
                Err(e) if is_stale(&e) && !retried => {
                    retried = true;
                    if let Ok(mut idle) = self.idle.lock() {
                        idle.clear();
                    }
                    drop(session);
                    session = self.fresh_session().map_err(|e| err("reconnect", e))?;
                }
                Err(e) => return Err(err("operation", e)),
            }
        }
    }

    /// Key types this token can generate and sign with, best first.
    pub fn supported(&self) -> CaResult<Vec<KeyAlg>> {
        let list = self
            .ctx
            .get_mechanism_list(self.slot)
            .map_err(|e| err("mechanisms", e))?;
        Ok([KeyAlg::Ed25519, KeyAlg::EcdsaP256, KeyAlg::EcdsaP384]
            .into_iter()
            .filter(|alg| alg.mechanisms().iter().all(|m| list.contains(m)))
            .collect())
    }

    /// `want`, if the token can do it; otherwise (`None`) the best it can.
    pub fn pick_alg(&self, want: Option<KeyAlg>) -> CaResult<KeyAlg> {
        let supported = self.supported()?;
        match want {
            Some(alg) if supported.contains(&alg) => Ok(alg),
            Some(alg) => Err(err(
                "key type",
                format!("the token cannot generate and sign with {}", alg.as_str()),
            )),
            None => supported
                .first()
                .copied()
                .ok_or_else(|| err("key type", "the token supports neither EdDSA nor ECDSA")),
        }
    }

    /// Generates a CA key pair inside the token: the private half is
    /// sensitive, non-extractable and stays there.
    pub fn generate(&self, label: &str, alg: KeyAlg) -> CaResult<(KeyRef, PublicKey)> {
        if label.is_empty() || label.len() > 64 {
            return Err(CaError::Invalid("PKCS#11 key label"));
        }
        let mut id = [0u8; 16];
        getrandom::fill(&mut id).map_err(|e| CaError::Random(e.to_string()))?;
        let key = KeyRef {
            label: label.to_owned(),
            id: id.to_vec(),
            alg,
        };
        let mechanism = match alg {
            KeyAlg::Ed25519 => Mechanism::EccEdwardsKeyPairGen,
            KeyAlg::EcdsaP256 | KeyAlg::EcdsaP384 => Mechanism::EccKeyPairGen,
        };
        let public_template = [
            Attribute::Token(true),
            Attribute::Private(false),
            Attribute::Verify(true),
            Attribute::EcParams(alg.ec_params().to_vec()),
            Attribute::Label(label.as_bytes().to_vec()),
            Attribute::Id(key.id.clone()),
        ];
        let private_template = [
            Attribute::Token(true),
            Attribute::Private(true),
            Attribute::Sensitive(true),
            Attribute::Extractable(false),
            Attribute::Sign(true),
            Attribute::Label(label.as_bytes().to_vec()),
            Attribute::Id(key.id.clone()),
        ];
        self.with_session(|s| {
            s.generate_key_pair(&mechanism, &public_template, &private_template)
                .map(|_| ())
        })?;
        let public = self.public_key(&key)?;
        Ok((key, public))
    }

    /// An existing CA key by its label: exactly one private key with that
    /// label, sensitive, non-extractable and allowed to sign, and its public
    /// half (same `CKA_ID`). `None` when no key has the label.
    pub fn find(&self, label: &str) -> CaResult<Option<(KeyRef, PublicKey)>> {
        let template = [
            Attribute::Class(ObjectClass::PRIVATE_KEY),
            Attribute::Label(label.as_bytes().to_vec()),
        ];
        let found = self.with_session(|s| {
            let handles = s.find_objects(&template)?;
            let mut out = Vec::new();
            for h in handles {
                out.push(s.get_attributes(
                    h,
                    &[
                        AttributeType::Id,
                        AttributeType::KeyType,
                        AttributeType::Sensitive,
                        AttributeType::Extractable,
                        AttributeType::Sign,
                    ],
                )?);
            }
            Ok(out)
        })?;
        let attrs = match found.as_slice() {
            [] => return Ok(None),
            [one] => one,
            _ => {
                return Err(err(
                    "key",
                    format!("more than one private key is labelled `{label}`"),
                ));
            }
        };
        let (mut id, mut key_type) = (None, None);
        let (mut sensitive, mut extractable, mut sign) = (false, true, false);
        for a in attrs {
            match a {
                Attribute::Id(v) => id = Some(v.clone()),
                Attribute::KeyType(t) => key_type = Some(*t),
                Attribute::Sensitive(v) => sensitive = *v,
                Attribute::Extractable(v) => extractable = *v,
                Attribute::Sign(v) => sign = *v,
                _ => {}
            }
        }
        if !sensitive || extractable {
            return Err(err(
                "key",
                format!(
                    "the key `{label}` can leave the token (it must be sensitive and \
                     non-extractable)"
                ),
            ));
        }
        if !sign {
            return Err(err("key", format!("the key `{label}` may not sign")));
        }
        let id = id
            .filter(|v| !v.is_empty())
            .ok_or_else(|| err("key", format!("the key `{label}` has no CKA_ID")))?;
        // The curve is read from the public half below; the key type only
        // tells EdDSA from ECDSA.
        let edwards = key_type == Some(KeyType::EC_EDWARDS);
        if !edwards && key_type != Some(KeyType::EC) {
            return Err(err(
                "key",
                format!("the key `{label}` is neither EdDSA nor ECDSA"),
            ));
        }
        let probe = KeyRef {
            label: label.to_owned(),
            id,
            alg: if edwards {
                KeyAlg::Ed25519
            } else {
                KeyAlg::EcdsaP256
            },
        };
        let (alg, public) = self.read_public(&probe)?;
        if edwards != (alg == KeyAlg::Ed25519) {
            return Err(err(
                "key",
                "the public key does not match the private key type",
            ));
        }
        Ok(Some((KeyRef { alg, ..probe }, public)))
    }

    fn object(s: &Session, class: ObjectClass, key: &KeyRef) -> Result<ObjectHandle, PkError> {
        let mut handles = s.find_objects(&[
            Attribute::Class(class),
            Attribute::Label(key.label.as_bytes().to_vec()),
            Attribute::Id(key.id.clone()),
        ])?;
        match handles.len() {
            1 => Ok(handles.remove(0)),
            // Not an error code of the token: report it as an invalid
            // handle so a missing key never signs with something else.
            _ => Err(PkError::Pkcs11(
                RvError::KeyHandleInvalid,
                cryptoki::context::Function::FindObjects,
            )),
        }
    }

    fn read_public(&self, key: &KeyRef) -> CaResult<(KeyAlg, PublicKey)> {
        let attrs = self
            .with_session(|s| {
                let h = Self::object(s, ObjectClass::PUBLIC_KEY, key)?;
                s.get_attributes(h, &[AttributeType::EcParams, AttributeType::EcPoint])
            })
            .map_err(|_| {
                err(
                    "key",
                    format!(
                        "no public key labelled `{}` with the private key's CKA_ID",
                        key.label
                    ),
                )
            })?;
        let (mut params, mut point) = (None, None);
        for a in attrs {
            match a {
                Attribute::EcParams(v) => params = Some(v),
                Attribute::EcPoint(v) => point = Some(v),
                _ => {}
            }
        }
        let params = params.ok_or_else(|| err("key", "no CKA_EC_PARAMS"))?;
        let point = point.ok_or_else(|| err("key", "no CKA_EC_POINT"))?;
        let alg = match params.as_slice() {
            p if p == OID_ED25519 || p == NAME_ED25519 => KeyAlg::Ed25519,
            p if p == OID_P256 => KeyAlg::EcdsaP256,
            p if p == OID_P384 => KeyAlg::EcdsaP384,
            _ => return Err(err("key", "unsupported curve")),
        };
        let data = key_data(alg, &point)?;
        Ok((alg, PublicKey::new(data, "")))
    }

    /// The public key of a CA key held in the token.
    pub fn public_key(&self, key: &KeyRef) -> CaResult<PublicKey> {
        let (alg, public) = self.read_public(key)?;
        if alg != key.alg {
            return Err(err("key", "the key in the token is of another type"));
        }
        Ok(public)
    }

    fn sign_raw(&self, key: &KeyRef, message: &[u8]) -> CaResult<Vec<u8>> {
        // Only the digest crosses to the token for ECDSA; EdDSA signs the
        // whole message (Ed25519 has no pre-hashed form in SSH).
        let input: Vec<u8> = match key.alg {
            KeyAlg::Ed25519 => message.to_vec(),
            KeyAlg::EcdsaP256 => HashAlg::Sha256.digest(message),
            KeyAlg::EcdsaP384 => {
                use ssh_key::sha2::Digest;
                ssh_key::sha2::Sha384::digest(message).to_vec()
            }
        };
        let mechanism = match key.alg {
            KeyAlg::Ed25519 => Mechanism::Eddsa(EddsaParams::new(EddsaSignatureScheme::Pure)),
            KeyAlg::EcdsaP256 | KeyAlg::EcdsaP384 => Mechanism::Ecdsa,
        };
        self.with_session(|s| {
            let h = Self::object(s, ObjectClass::PRIVATE_KEY, key)?;
            s.sign(&mechanism, h, &input)
        })
    }
}

/// `CKA_EC_POINT` is a DER OCTET STRING around the point; some tokens give
/// the bare point. The expected lengths tell the two apart.
fn key_data(alg: KeyAlg, point: &[u8]) -> CaResult<KeyData> {
    let raw_len = match alg {
        KeyAlg::Ed25519 => 32,
        KeyAlg::EcdsaP256 => 65,
        KeyAlg::EcdsaP384 => 97,
    };
    let raw = if point.len() == raw_len {
        point
    } else if point.len() == raw_len + 2 && point[0] == 0x04 && usize::from(point[1]) == raw_len {
        &point[2..]
    } else {
        return Err(err("key", "CKA_EC_POINT has an unexpected length"));
    };
    Ok(match alg {
        KeyAlg::Ed25519 => {
            let bytes: [u8; 32] = raw
                .try_into()
                .map_err(|_| err("key", "bad Ed25519 point"))?;
            KeyData::Ed25519(Ed25519PublicKey(bytes))
        }
        KeyAlg::EcdsaP256 | KeyAlg::EcdsaP384 => {
            let key = EcdsaPublicKey::from_sec1_bytes(raw).map_err(|e| err("key", e))?;
            let curve = if alg == KeyAlg::EcdsaP256 {
                EcdsaCurve::NistP256
            } else {
                EcdsaCurve::NistP384
            };
            if key.curve() != curve {
                return Err(err("key", "the point is on another curve"));
            }
            KeyData::Ecdsa(key)
        }
    })
}

/// A [`CaSigner`] whose key never leaves the token.
pub struct Pkcs11Signer {
    token: Arc<Pkcs11Token>,
    key: KeyRef,
    public: PublicKey,
}

impl fmt::Debug for Pkcs11Signer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pkcs11Signer")
            .field("token", &self.token)
            .field("label", &self.key.label)
            .field("alg", &self.key.alg)
            .field(
                "fingerprint",
                &self.public.fingerprint(HashAlg::Sha256).to_string(),
            )
            .finish()
    }
}

impl Pkcs11Signer {
    /// Reads the public half from the token.
    pub fn new(token: Arc<Pkcs11Token>, key: KeyRef) -> CaResult<Self> {
        let public = token.public_key(&key)?;
        Ok(Self { token, key, public })
    }

    pub fn key(&self) -> &KeyRef {
        &self.key
    }
}

impl CaSigner for Pkcs11Signer {
    fn public_key(&self) -> &PublicKey {
        &self.public
    }

    fn sign(&self, message: &[u8]) -> CaResult<Signature> {
        let raw = self.token.sign_raw(&self.key, message)?;
        let signature = match self.key.alg {
            KeyAlg::Ed25519 => {
                if raw.len() != 64 {
                    return Err(err("sign", "an Ed25519 signature is 64 bytes"));
                }
                Signature::new(Algorithm::Ed25519, raw)?
            }
            KeyAlg::EcdsaP256 | KeyAlg::EcdsaP384 => {
                let (size, curve) = if self.key.alg == KeyAlg::EcdsaP256 {
                    (32, EcdsaCurve::NistP256)
                } else {
                    (48, EcdsaCurve::NistP384)
                };
                if raw.len() != 2 * size {
                    return Err(err("sign", "unexpected ECDSA signature length"));
                }
                use ssh_key::encoding::Encode;
                let mut data = Vec::with_capacity(2 * size + 10);
                Mpint::from_positive_bytes(&raw[..size])
                    .encode(&mut data)
                    .and_then(|()| Mpint::from_positive_bytes(&raw[size..]).encode(&mut data))
                    .map_err(|e| err("sign", e))?;
                Signature::new(Algorithm::Ecdsa { curve }, data)?
            }
        };
        // A token that answers with garbage (or with another key's signature)
        // must not produce a certificate nobody can verify.
        use signature::Verifier;
        self.public
            .key_data()
            .verify(message, &signature)
            .map_err(|_| err("sign", "the token's signature does not verify"))?;
        Ok(signature)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_alg_names_round_trip() {
        for alg in [KeyAlg::Ed25519, KeyAlg::EcdsaP256, KeyAlg::EcdsaP384] {
            assert_eq!(KeyAlg::parse(alg.as_str()), Some(alg));
        }
        assert_eq!(KeyAlg::parse("rsa"), None);
    }

    #[test]
    fn ec_point_in_both_encodings() {
        let raw = [7u8; 32];
        let mut der = vec![0x04, 32];
        der.extend_from_slice(&raw);
        for point in [&raw[..], &der[..]] {
            match key_data(KeyAlg::Ed25519, point).unwrap() {
                KeyData::Ed25519(k) => assert_eq!(k.0, raw),
                other => panic!("{other:?}"),
            }
        }
        assert!(key_data(KeyAlg::Ed25519, &[0u8; 31]).is_err());
        assert!(key_data(KeyAlg::EcdsaP256, &[4u8; 33]).is_err());
    }

    /// Against a real PKCS#11 module (SoftHSM2 in CI and development):
    /// `JAFARI_TEAM_TEST_PKCS11_MODULE` names the library and the module's
    /// own configuration (for SoftHSM2 `SOFTHSM2_CONF`, with a scratch
    /// `directories.tokendir`) must be set. A fresh token is initialised in
    /// the first free slot. Without the variable the test passes silently.
    #[test]
    fn softhsm_generates_signs_finds_and_reconnects() {
        let Ok(module) = std::env::var("JAFARI_TEAM_TEST_PKCS11_MODULE") else {
            eprintln!("skipped: set JAFARI_TEAM_TEST_PKCS11_MODULE to run the PKCS#11 test");
            return;
        };
        let mut tag = [0u8; 4];
        getrandom::fill(&mut tag).unwrap();
        let label = format!(
            "jt-{:02x}{:02x}{:02x}{:02x}",
            tag[0], tag[1], tag[2], tag[3]
        );
        let pin = "test-user-pin-1";
        {
            let ctx = Pkcs11::new(&module).unwrap();
            match ctx.initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK)) {
                Ok(()) | Err(PkError::Pkcs11(RvError::CryptokiAlreadyInitialized, _)) => {}
                Err(e) => panic!("{e}"),
            }
            let free = ctx
                .get_slots_with_token()
                .unwrap()
                .into_iter()
                .find(|s| !ctx.get_token_info(*s).unwrap().token_initialized())
                .expect("a free slot");
            let so = AuthPin::from("test-so-pin-1".to_owned());
            ctx.init_token(free, &so, &label).unwrap();
            let s = ctx.open_rw_session(free).unwrap();
            s.login(UserType::So, Some(&so)).unwrap();
            s.init_pin(&AuthPin::from(pin.to_owned())).unwrap();
            s.logout().unwrap();
        }
        let cfg = TokenConfig {
            module: module.clone().into(),
            token: TokenRef::Label(label.clone()),
            pin: Zeroizing::new(pin.into()),
        };
        let wrong = TokenConfig {
            pin: Zeroizing::new("wrong-pin".into()),
            ..cfg.clone()
        };
        assert!(Pkcs11Token::open(&wrong).is_err(), "a wrong PIN is refused");
        let token = Arc::new(Pkcs11Token::open(&cfg).unwrap());
        let supported = token.supported().unwrap();
        eprintln!("token supports {supported:?}");
        assert!(!supported.is_empty());
        assert_eq!(token.pick_alg(None).unwrap(), supported[0]);

        let device = crate::generate_ed25519("device").unwrap();
        let host = crate::generate_ed25519("host").unwrap();
        for alg in &supported {
            let key_label = format!("user-ca-{}", alg.as_str());
            let (key, public) = token.generate(&key_label, *alg).unwrap();
            assert_eq!(key.alg, *alg);
            let signer = Pkcs11Signer::new(token.clone(), key.clone()).unwrap();
            assert_eq!(signer.public_key(), &public);
            assert!(!format!("{signer:?}").contains(pin));
            let req = crate::UserCertRequest {
                serial: 7,
                key_id: "alice@acme/laptop/7".into(),
                principals: vec!["env-prod".into()],
                now: 1_800_000_000,
                ttl_secs: 3600,
                permit_pty: true,
                permit_port_forwarding: false,
                permit_agent_forwarding: false,
                source_addresses: vec![],
            };
            let cert = crate::issue_user_certificate(&signer, device.public_key(), &req).unwrap();
            let fp = public.fingerprint(HashAlg::Sha256);
            cert.validate_at(1_800_000_100, [&fp]).unwrap();
            let names = vec!["db-1.acme.internal".to_string()];
            let hc = crate::issue_host_certificate(
                &signer,
                host.public_key(),
                8,
                &names,
                1_800_000_000,
                86_400,
            )
            .unwrap();
            assert!(crate::host_certificate_trusted(
                &hc,
                std::slice::from_ref(&public),
                "db-1.acme.internal",
                1_800_000_100
            ));
            // Found again by its label, as `init` with an existing key does.
            let (again, again_public) = token.find(&key_label).unwrap().unwrap();
            assert_eq!((again, again_public), (key, public));
        }
        assert!(token.find("no-such-key").unwrap().is_none());

        // A lost login (an HSM restart looks the same): the next signature
        // reconnects on a fresh session and still works.
        let alg = supported[0];
        let (key, public) = token.generate("reconnect", alg).unwrap();
        let signer = Pkcs11Signer::new(token.clone(), key).unwrap();
        signer.sign(b"before").unwrap();
        token
            .with_session(|s| s.logout())
            .expect("logout on a pooled session");
        let sig = signer.sign(b"after").unwrap();
        use signature::Verifier;
        public.key_data().verify(b"after", &sig).unwrap();

        // A key that may leave the token is refused.
        let mechanism = match alg {
            KeyAlg::Ed25519 => Mechanism::EccEdwardsKeyPairGen,
            _ => Mechanism::EccKeyPairGen,
        };
        token
            .with_session(|s| {
                s.generate_key_pair(
                    &mechanism,
                    &[
                        Attribute::Token(true),
                        Attribute::EcParams(alg.ec_params().to_vec()),
                        Attribute::Label(b"leaky".to_vec()),
                        Attribute::Id(vec![9, 9]),
                    ],
                    &[
                        Attribute::Token(true),
                        Attribute::Private(true),
                        Attribute::Sensitive(false),
                        Attribute::Extractable(true),
                        Attribute::Sign(true),
                        Attribute::Label(b"leaky".to_vec()),
                        Attribute::Id(vec![9, 9]),
                    ],
                )
                .map(|_| ())
            })
            .unwrap();
        let refused = token.find("leaky").unwrap_err().to_string();
        assert!(refused.contains("can leave the token"), "{refused}");
    }

    #[test]
    fn config_debug_hides_the_pin() {
        let cfg = TokenConfig {
            module: "/usr/lib/softhsm/libsofthsm2.so".into(),
            token: TokenRef::Label("ca".into()),
            pin: Zeroizing::new("123456-secret".into()),
        };
        assert!(!format!("{cfg:?}").contains("123456"));
    }
}
