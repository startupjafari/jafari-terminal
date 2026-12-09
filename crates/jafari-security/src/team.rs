//! Secrets of the team mode (docs/teams/ARCHITECTURE.md §3.1, TD-007).
//!
//! Three things, all in the **OS keychain** and nowhere else:
//! * the device key — ed25519, generated on this machine; its private part
//!   never goes to SQLite, a file, a log or the encrypted vault file;
//! * the session token of the Team Server;
//! * the current user certificate (not a secret by itself, but it lives and
//!   dies with the key it certifies).
//!
//! Without an OS keychain there is no team mode: [`TeamSecrets::os_keychain`]
//! fails and the caller refuses the sign-in. [`TeamSecrets::wipe`] removes
//! everything on sign-out (threat T18).

use std::collections::HashMap;
use std::sync::Mutex;

use crate::keychain::Keychain;
use crate::{SecretString, SecurityError, SecurityResult};

const DEVICE_KEY: &str = "team:device-key";
const SESSION_TOKEN: &str = "team:session-token";
const CERTIFICATE: &str = "team:certificate";

/// Windows Credential Manager holds 2560 bytes per entry (UTF-16): longer
/// values are split into parts of this many characters.
const PART_CHARS: usize = 1000;
const MAX_PARTS: usize = 16;

enum Backend {
    Keychain(Keychain),
    /// Process memory, for tests: nothing survives the process.
    Memory(Mutex<HashMap<String, SecretString>>),
}

/// Keychain entries of the team mode.
pub struct TeamSecrets {
    backend: Backend,
}

impl std::fmt::Debug for TeamSecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self.backend {
            Backend::Keychain(_) => "TeamSecrets(keychain)",
            Backend::Memory(_) => "TeamSecrets(memory)",
        })
    }
}

impl TeamSecrets {
    /// The OS keychain, or an error when this machine has none (headless
    /// Linux without Secret Service, Portable Mode).
    pub fn os_keychain() -> SecurityResult<Self> {
        Keychain::probe()
            .map(|k| Self {
                backend: Backend::Keychain(k),
            })
            .map_err(SecurityError::Keychain)
    }

    /// Keeps everything in process memory. For tests only: a device key
    /// that does not survive a restart is useless to a real user.
    pub fn in_memory() -> Self {
        Self {
            backend: Backend::Memory(Mutex::default()),
        }
    }

    fn set(&self, key: &str, value: &SecretString) -> SecurityResult<()> {
        match &self.backend {
            Backend::Keychain(k) => k.set(key, value),
            Backend::Memory(m) => {
                m.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(key.to_owned(), value.clone());
                Ok(())
            }
        }
    }

    fn get(&self, key: &str) -> SecurityResult<Option<SecretString>> {
        match &self.backend {
            Backend::Keychain(k) => k.get(key),
            Backend::Memory(m) => Ok(m
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(key)
                .cloned()),
        }
    }

    fn delete(&self, key: &str) -> SecurityResult<()> {
        match &self.backend {
            Backend::Keychain(k) => k.delete(key),
            Backend::Memory(m) => {
                m.lock().unwrap_or_else(|p| p.into_inner()).remove(key);
                Ok(())
            }
        }
    }

    /// Stores a value that may exceed one keychain entry: `key` holds the
    /// number of parts, `key#<n>` the parts.
    fn set_long(&self, key: &str, value: &str) -> SecurityResult<()> {
        let chars: Vec<char> = value.chars().collect();
        let parts: Vec<String> = chars
            .chunks(PART_CHARS)
            .map(|c| c.iter().collect())
            .collect();
        if parts.len() > MAX_PARTS {
            return Err(SecurityError::Invalid(
                "value too large for the keychain".into(),
            ));
        }
        self.delete_long(key)?;
        for (i, part) in parts.iter().enumerate() {
            self.set(&format!("{key}#{i}"), &SecretString::new(part.clone()))?;
        }
        self.set(key, &SecretString::new(parts.len().to_string()))
    }

    fn get_long(&self, key: &str) -> SecurityResult<Option<String>> {
        let Some(count) = self.get(key)? else {
            return Ok(None);
        };
        let Some(count) = count
            .expose()
            .parse::<usize>()
            .ok()
            .filter(|n| *n <= MAX_PARTS)
        else {
            return Ok(None);
        };
        let mut value = String::new();
        for i in 0..count {
            match self.get(&format!("{key}#{i}"))? {
                Some(part) => value.push_str(part.expose()),
                // A part is missing (interrupted write): as good as nothing.
                None => return Ok(None),
            }
        }
        Ok(Some(value))
    }

    fn delete_long(&self, key: &str) -> SecurityResult<()> {
        for i in 0..MAX_PARTS {
            self.delete(&format!("{key}#{i}"))?;
        }
        self.delete(key)
    }

    /// Generates a new ed25519 device key, stores its private part and
    /// returns the OpenSSH **public** key line. Replaces an existing key.
    pub fn generate_device_key(&self, comment: &str) -> SecurityResult<String> {
        let key = jafari_team_ca::generate_ed25519(comment)
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        let private = key
            .to_openssh(jafari_team_ca::ssh_key::LineEnding::LF)
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        let public = key
            .public_key()
            .to_openssh()
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        self.set(DEVICE_KEY, &SecretString::new(private.as_str()))?;
        Ok(public)
    }

    /// OpenSSH private key of the device, for the SSH engine and for
    /// signing certificate requests. Never log or persist the result.
    pub fn device_key(&self) -> SecurityResult<Option<SecretString>> {
        self.get(DEVICE_KEY)
    }

    /// OpenSSH public key line of the stored device key.
    pub fn device_public_key(&self) -> SecurityResult<Option<String>> {
        let Some(private) = self.device_key()? else {
            return Ok(None);
        };
        let key = jafari_team_ca::ssh_key::PrivateKey::from_openssh(private.expose())
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        key.public_key()
            .to_openssh()
            .map(Some)
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))
    }

    /// Signs a certificate request with the device key
    /// ([`jafari_team_ca::sign_proof`]); the key does not leave this call.
    pub fn sign_proof(
        &self,
        session_id: &str,
        device_id: &str,
        nonce: &str,
    ) -> SecurityResult<String> {
        let private = self
            .device_key()?
            .ok_or_else(|| SecurityError::Invalid("this device has no team key".into()))?;
        let key = jafari_team_ca::ssh_key::PrivateKey::from_openssh(private.expose())
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        jafari_team_ca::sign_proof(&key, session_id, device_id, nonce)
            .map_err(|e| SecurityError::Invalid(format!("device proof: {e}")))
    }

    pub fn set_session_token(&self, token: &SecretString) -> SecurityResult<()> {
        self.set(SESSION_TOKEN, token)
    }

    pub fn session_token(&self) -> SecurityResult<Option<SecretString>> {
        self.get(SESSION_TOKEN)
    }

    pub fn clear_session_token(&self) -> SecurityResult<()> {
        self.delete(SESSION_TOKEN)
    }

    /// Stores the current user certificate (OpenSSH line). It must certify
    /// the stored device key: anything else is refused, not kept.
    pub fn set_certificate(&self, certificate: &str) -> SecurityResult<()> {
        let cert = jafari_team_ca::ssh_key::Certificate::from_openssh(certificate.trim())
            .map_err(|e| SecurityError::Invalid(format!("certificate: {e}")))?;
        let private = self
            .device_key()?
            .ok_or_else(|| SecurityError::Invalid("this device has no team key".into()))?;
        let key = jafari_team_ca::ssh_key::PrivateKey::from_openssh(private.expose())
            .map_err(|e| SecurityError::Invalid(format!("device key: {e}")))?;
        if cert.public_key() != key.public_key().key_data() {
            return Err(SecurityError::Invalid(
                "the certificate was issued for another device key".into(),
            ));
        }
        self.set_long(CERTIFICATE, certificate.trim())
    }

    pub fn certificate(&self) -> SecurityResult<Option<String>> {
        self.get_long(CERTIFICATE)
    }

    pub fn clear_certificate(&self) -> SecurityResult<()> {
        self.delete_long(CERTIFICATE)
    }

    /// Sign-out: the device key, the session token and the certificate go.
    /// Every entry is attempted even if one fails; the first error is returned.
    pub fn wipe(&self) -> SecurityResult<()> {
        let results = [
            self.delete(DEVICE_KEY),
            self.delete(SESSION_TOKEN),
            self.delete_long(CERTIFICATE),
        ];
        results.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_key_round_trip_and_proof() {
        let s = TeamSecrets::in_memory();
        assert!(s.device_key().unwrap().is_none());
        assert!(s.sign_proof("s", "d", "n").is_err(), "no key, no proof");
        let public = s.generate_device_key("alice@acme laptop").unwrap();
        assert!(public.starts_with("ssh-ed25519 "), "{public}");
        assert_eq!(s.device_public_key().unwrap().unwrap(), public);
        let private = s.device_key().unwrap().unwrap();
        assert!(private.expose().contains("OPENSSH PRIVATE KEY"));
        assert!(!format!("{private:?}").contains("OPENSSH"), "never printed");
        assert!(!format!("{s:?}").contains("OPENSSH"));

        // The proof verifies with the public key alone, as on the server.
        let proof = s.sign_proof("sess-1", "dev-1", "nonce-1").unwrap();
        let key = jafari_team_ca::ssh_key::PublicKey::from_openssh(&public).unwrap();
        jafari_team_ca::verify_proof(&key, "sess-1", "dev-1", "nonce-1", &proof).unwrap();
        assert!(jafari_team_ca::verify_proof(&key, "sess-2", "dev-1", "nonce-1", &proof).is_err());

        // A new key replaces the old one.
        let second = s.generate_device_key("again").unwrap();
        assert_ne!(second, public);
        assert_eq!(s.device_public_key().unwrap().unwrap(), second);
    }

    /// A user certificate for `public` with `principals` principals.
    fn certificate(public: &str, principals: usize) -> String {
        let ca = jafari_team_ca::FileSigner::generate("ca").unwrap();
        let key = jafari_team_ca::ssh_key::PublicKey::from_openssh(public).unwrap();
        jafari_team_ca::issue_user_certificate(
            &ca,
            &key,
            &jafari_team_ca::UserCertRequest {
                serial: 1,
                key_id: "alice@acme/laptop-1/1".into(),
                principals: (0..principals)
                    .map(|n| format!("grp-team-number-{n:04}"))
                    .collect(),
                now: 1_800_000_000,
                ttl_secs: 3600,
                permit_pty: true,
                permit_port_forwarding: false,
                permit_agent_forwarding: false,
                source_addresses: vec![],
            },
        )
        .unwrap()
        .to_openssh()
        .unwrap()
    }

    #[test]
    fn long_certificates_are_split_and_restored() {
        let s = TeamSecrets::in_memory();
        assert!(s.certificate().unwrap().is_none());
        let public = s.generate_device_key("k").unwrap();
        let long = certificate(&public, 120);
        assert!(long.len() > 3 * PART_CHARS, "{}", long.len());
        s.set_certificate(&long).unwrap();
        assert_eq!(s.certificate().unwrap().unwrap(), long);
        if let Backend::Memory(m) = &s.backend {
            let m = m.lock().unwrap();
            assert!(m.len() > 4, "stored in several entries");
            assert!(m.values().all(|v| v.expose().chars().count() <= PART_CHARS));
        }
        // A shorter one leaves no parts of the longer behind.
        let short = certificate(&public, 1);
        assert!(short.len() < PART_CHARS);
        s.set_certificate(&short).unwrap();
        assert_eq!(s.certificate().unwrap().unwrap(), short);
        if let Backend::Memory(m) = &s.backend {
            assert_eq!(m.lock().unwrap().len(), 3, "key, part count, one part");
        }
        assert!(
            s.set_long(CERTIFICATE, &"x".repeat(PART_CHARS * MAX_PARTS + 1))
                .is_err()
        );
    }

    #[test]
    fn only_a_certificate_of_this_device_key_is_kept() {
        let s = TeamSecrets::in_memory();
        let other = TeamSecrets::in_memory();
        let foreign = certificate(&other.generate_device_key("other").unwrap(), 1);
        assert!(s.set_certificate(&foreign).is_err(), "no device key yet");
        s.generate_device_key("mine").unwrap();
        assert!(s.set_certificate(&foreign).is_err());
        assert!(
            s.set_certificate("ssh-ed25519 AAAA not-a-certificate")
                .is_err()
        );
        assert!(s.certificate().unwrap().is_none());
    }

    #[test]
    fn wipe_leaves_nothing() {
        let s = TeamSecrets::in_memory();
        let public = s.generate_device_key("k").unwrap();
        s.set_session_token(&SecretString::new("tok")).unwrap();
        s.set_certificate(&certificate(&public, 100)).unwrap();
        assert_eq!(s.session_token().unwrap().unwrap().expose(), "tok");
        s.wipe().unwrap();
        assert!(s.device_key().unwrap().is_none());
        assert!(s.session_token().unwrap().is_none());
        assert!(s.certificate().unwrap().is_none());
        if let Backend::Memory(m) = &s.backend {
            assert!(m.lock().unwrap().is_empty());
        }
        s.wipe().unwrap();
    }

    /// Runs only where a real OS keychain exists; elsewhere the team mode
    /// is refused, which is the point.
    #[test]
    fn os_keychain_when_available() {
        let Ok(s) = TeamSecrets::os_keychain() else {
            eprintln!("SKIP: no OS keychain here");
            return;
        };
        // Do not touch a real team sign-in of the developer running this.
        if s.device_key().unwrap().is_some() || s.session_token().unwrap().is_some() {
            eprintln!("SKIP: this machine is signed in to a team space");
            return;
        }
        s.set_long("team:test-probe", &"c".repeat(2100)).unwrap();
        assert_eq!(s.get_long("team:test-probe").unwrap().unwrap().len(), 2100);
        s.delete_long("team:test-probe").unwrap();
        assert!(s.get_long("team:test-probe").unwrap().is_none());
    }
}
