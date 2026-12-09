//! Small cryptographic helpers: random tokens, hashes of stored secrets, and
//! the at-rest seal for CA private keys and other secrets (TD-005, T1).

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("random source unavailable")]
    Random,
    #[error("the server secret must be at least {MIN_SECRET_LEN} characters")]
    WeakSecret,
    #[error("key derivation failed")]
    Kdf,
    #[error("sealed value cannot be opened: wrong server secret or damaged data")]
    Open,
    #[error("sealing failed")]
    Seal,
}

pub const MIN_SECRET_LEN: usize = 32;

pub fn random_bytes<const N: usize>() -> Result<[u8; N], CryptoError> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|_| CryptoError::Random)?;
    Ok(b)
}

/// `prefix` + 256 random bits, URL-safe. The prefix only helps secret
/// scanners and people recognise what leaked.
pub fn random_token(prefix: &str) -> Result<String, CryptoError> {
    Ok(format!(
        "{prefix}{}",
        URL_SAFE_NO_PAD.encode(random_bytes::<32>()?)
    ))
}

pub fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// How bearer tokens, nonces and one-time tokens are stored: the database
/// never holds a value that can be replayed.
pub fn token_hash(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
}

/// Code shown in the client and on the login page (`K7QM-2HXP`). No look-alike
/// characters; it identifies a login to a person, it is not a secret.
pub fn user_code() -> Result<String, CryptoError> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw = random_bytes::<8>()?;
    let mut out = String::with_capacity(9);
    for (i, b) in raw.iter().enumerate() {
        if i == 4 {
            out.push('-');
        }
        out.push(ALPHABET[usize::from(b & 31)] as char);
    }
    Ok(out)
}

/// RFC 4648 base32 without padding (TOTP secrets for authenticator apps).
pub fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((acc >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// Seals secrets for the database with a key derived from the server secret
/// (environment or file, never stored next to the data).
///
/// Format: `v1.` + base64(24-byte nonce ‖ XChaCha20-Poly1305 ciphertext). The
/// `purpose` is authenticated, so a sealed value cannot be moved to another
/// column or row and still open.
pub struct SecretBox {
    key: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for SecretBox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretBox(..)")
    }
}

impl SecretBox {
    /// Argon2id over the server secret. The salt is fixed on purpose: every
    /// node must derive the same key from the same secret, and the secret is
    /// required to be long and random (not a human password).
    pub fn from_secret(secret: &str) -> Result<Self, CryptoError> {
        if secret.len() < MIN_SECRET_LEN {
            return Err(CryptoError::WeakSecret);
        }
        let params = argon2::Params::new(19_456, 2, 1, Some(32)).map_err(|_| CryptoError::Kdf)?;
        let argon =
            argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
        let mut key = Zeroizing::new([0u8; 32]);
        argon
            .hash_password_into(
                secret.as_bytes(),
                b"jafari-team-server/seal/v1",
                key.as_mut(),
            )
            .map_err(|_| CryptoError::Kdf)?;
        Ok(Self { key })
    }

    fn cipher(&self) -> Result<XChaCha20Poly1305, CryptoError> {
        XChaCha20Poly1305::new_from_slice(self.key.as_ref()).map_err(|_| CryptoError::Seal)
    }

    pub fn seal(&self, purpose: &str, plain: &[u8]) -> Result<String, CryptoError> {
        let nonce_bytes = random_bytes::<24>()?;
        let nonce = XNonce::try_from(&nonce_bytes[..]).map_err(|_| CryptoError::Seal)?;
        let ciphertext = self
            .cipher()?
            .encrypt(
                &nonce,
                Payload {
                    msg: plain,
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| CryptoError::Seal)?;
        let mut blob = nonce_bytes.to_vec();
        blob.extend_from_slice(&ciphertext);
        Ok(format!("v1.{}", STANDARD_NO_PAD.encode(blob)))
    }

    pub fn open(&self, purpose: &str, sealed: &str) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        let blob = sealed
            .strip_prefix("v1.")
            .and_then(|b| STANDARD_NO_PAD.decode(b).ok())
            .filter(|b| b.len() > 24)
            .ok_or(CryptoError::Open)?;
        let nonce = XNonce::try_from(&blob[..24]).map_err(|_| CryptoError::Open)?;
        self.cipher()?
            .decrypt(
                &nonce,
                Payload {
                    msg: &blob[24..],
                    aad: purpose.as_bytes(),
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| CryptoError::Open)
    }

    /// Key for values this server derives rather than stores (CSRF tokens).
    pub fn derive(&self, label: &str, data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(self.key.as_ref());
        h.update(label.as_bytes());
        h.update([0u8]);
        h.update(data);
        hex::encode(h.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef-test";

    #[test]
    fn seal_round_trips_and_binds_purpose() {
        let b = SecretBox::from_secret(SECRET).unwrap();
        let sealed = b.seal("ca:user:1", b"private key").unwrap();
        assert!(!sealed.contains("private"));
        assert_eq!(&**b.open("ca:user:1", &sealed).unwrap(), b"private key");
        assert!(b.open("ca:host:1", &sealed).is_err(), "other purpose");
        let other = SecretBox::from_secret("another-secret-another-secret-0000").unwrap();
        assert!(other.open("ca:user:1", &sealed).is_err(), "other secret");
        let mut tampered = sealed.clone();
        tampered.pop();
        tampered.push(if sealed.ends_with('A') { 'B' } else { 'A' });
        assert!(b.open("ca:user:1", &tampered).is_err());
        // Two seals of the same text differ (random nonce).
        assert_ne!(sealed, b.seal("ca:user:1", b"private key").unwrap());
    }

    #[test]
    fn short_secret_is_refused() {
        assert!(matches!(
            SecretBox::from_secret("short"),
            Err(CryptoError::WeakSecret)
        ));
        assert!(!format!("{:?}", SecretBox::from_secret(SECRET).unwrap()).contains("0123"));
    }

    #[test]
    fn base32_matches_rfc4648() {
        assert_eq!(base32(b""), "");
        assert_eq!(base32(b"f"), "MY");
        assert_eq!(base32(b"fo"), "MZXQ");
        assert_eq!(base32(b"foo"), "MZXW6");
        assert_eq!(base32(b"foob"), "MZXW6YQ");
        assert_eq!(base32(b"fooba"), "MZXW6YTB");
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
    }

    #[test]
    fn tokens_and_codes() {
        let t = random_token("jts_").unwrap();
        assert!(t.starts_with("jts_") && t.len() == 4 + 43);
        assert_ne!(t, random_token("jts_").unwrap());
        assert_eq!(token_hash("a").len(), 64);
        let c = user_code().unwrap();
        assert_eq!(c.len(), 9);
        assert_eq!(c.as_bytes()[4], b'-');
        assert!(ct_eq(b"abc", b"abc") && !ct_eq(b"abc", b"abd") && !ct_eq(b"abc", b"ab"));
    }
}
