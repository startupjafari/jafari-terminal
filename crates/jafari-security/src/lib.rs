//! Security engine (ADR-0006): secrets live in the OS keychain when there is
//! one, otherwise in an encrypted vault file unlocked by a master password.
//! Never in SQLite, logs, events or IPC responses.

#![forbid(unsafe_code)]

use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use ts_rs::TS;
use zeroize::Zeroizing;

mod keychain;
pub mod team;
pub mod vault;

pub use team::TeamSecrets;
pub use vault::KdfParams;

/// A secret value: zeroed on drop, never printed.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SecretString(Zeroizing<String>);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(Zeroizing::new(value.into()))
    }

    /// The only way to read the value; every use is easy to audit.
    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString(***)")
    }
}

impl From<String> for SecretString {
    fn from(s: String) -> Self {
        Self::new(s)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SecurityError {
    #[error("the vault is locked")]
    VaultLocked,
    #[error("no vault has been created")]
    VaultMissing,
    #[error("a vault already exists")]
    VaultExists,
    #[error("wrong master password")]
    WrongMasterPassword,
    #[error("the vault file is damaged: {0}")]
    VaultCorrupt(String),
    #[error("no secure storage is available: create a vault or use the system keychain")]
    NoStorage,
    #[error("system keychain error: {0}")]
    Keychain(String),
    #[error("{0}")]
    Invalid(String),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}

impl SecurityError {
    /// Stable code for IPC / CLI.
    pub fn code(&self) -> &'static str {
        match self {
            Self::VaultLocked => "secrets.vault_locked",
            Self::VaultMissing => "secrets.vault_missing",
            Self::VaultExists => "secrets.vault_exists",
            Self::WrongMasterPassword => "secrets.wrong_master_password",
            Self::VaultCorrupt(_) => "secrets.vault_corrupt",
            Self::NoStorage => "secrets.no_storage",
            Self::Keychain(_) => "secrets.keychain",
            Self::Invalid(_) => "validation.invalid",
            Self::Io(_) => "secrets.io",
        }
    }
}

pub type SecurityResult<T> = Result<T, SecurityError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SecretBackend {
    Keychain,
    Vault,
}

/// What the UI shows in "Secret storage" and uses to decide what to ask.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SecretStatus {
    pub keychain_available: bool,
    /// Why the keychain is unavailable (e.g. no Secret Service on WSL).
    pub keychain_error: Option<String>,
    pub vault_exists: bool,
    pub vault_unlocked: bool,
    /// Where a newly saved secret goes right now; `None` = cannot save.
    pub active: Option<SecretBackend>,
}

/// Minimum master password length for the vault.
pub const MIN_MASTER_PASSWORD: usize = 8;

/// The secret store used by the core.
#[derive(Debug)]
pub struct SecretStore {
    keychain: Option<keychain::Keychain>,
    keychain_error: Option<String>,
    vault: Mutex<vault::Vault>,
}

impl SecretStore {
    /// Probes the OS keychain (if `use_keychain`) and opens (but does not
    /// unlock) the vault at `vault_path`.
    pub fn open(vault_path: PathBuf, use_keychain: bool) -> Self {
        Self::with_kdf(vault_path, use_keychain, KdfParams::default())
    }

    /// Same as [`SecretStore::open`] with explicit KDF cost (tests use a cheap one).
    pub fn with_kdf(vault_path: PathBuf, use_keychain: bool, kdf: KdfParams) -> Self {
        let (keychain, keychain_error) = if use_keychain {
            match keychain::Keychain::probe() {
                Ok(k) => (Some(k), None),
                Err(e) => {
                    tracing::info!(error = %e, "system keychain unavailable; the vault will be used");
                    (None, Some(e))
                }
            }
        } else {
            (None, Some("disabled".into()))
        };
        Self {
            keychain,
            keychain_error,
            vault: Mutex::new(vault::Vault::new(vault_path, kdf)),
        }
    }

    fn vault(&self) -> std::sync::MutexGuard<'_, vault::Vault> {
        self.vault.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn status(&self) -> SecretStatus {
        let v = self.vault();
        let active = if self.keychain.is_some() {
            Some(SecretBackend::Keychain)
        } else if v.is_unlocked() {
            Some(SecretBackend::Vault)
        } else {
            None
        };
        SecretStatus {
            keychain_available: self.keychain.is_some(),
            keychain_error: self.keychain_error.clone(),
            vault_exists: v.exists(),
            vault_unlocked: v.is_unlocked(),
            active,
        }
    }

    /// Stores a secret under `key` in the active backend.
    pub fn set(&self, key: &str, secret: &SecretString) -> SecurityResult<SecretBackend> {
        validate_key(key)?;
        if let Some(k) = &self.keychain {
            k.set(key, secret)?;
            // Never leave an older copy behind in the other backend.
            let mut v = self.vault();
            if v.is_unlocked() {
                v.remove(key)?;
            }
            return Ok(SecretBackend::Keychain);
        }
        let mut v = self.vault();
        if !v.exists() {
            return Err(SecurityError::NoStorage);
        }
        v.insert(key, secret)?;
        Ok(SecretBackend::Vault)
    }

    /// Reads a secret. `Ok(None)` = not stored. A locked vault that may hold
    /// it is an error the UI can act on (ask for the master password).
    pub fn get(&self, key: &str) -> SecurityResult<Option<SecretString>> {
        validate_key(key)?;
        if let Some(k) = &self.keychain
            && let Some(s) = k.get(key)?
        {
            return Ok(Some(s));
        }
        let v = self.vault();
        if !v.exists() {
            return Ok(None);
        }
        v.get(key)
    }

    /// Deletes a secret from every backend (missing is fine).
    ///
    /// Without a system keychain the vault is the only place the secret can
    /// be: a locked vault is then an error (the UI asks for the master
    /// password) instead of a success that leaves the secret behind.
    pub fn delete(&self, key: &str) -> SecurityResult<()> {
        validate_key(key)?;
        if let Some(k) = &self.keychain {
            k.delete(key)?;
        }
        let mut v = self.vault();
        if v.is_unlocked() {
            v.remove(key)?;
        } else if self.keychain.is_none() && v.exists() {
            return Err(SecurityError::VaultLocked);
        }
        Ok(())
    }

    pub fn create_vault(&self, master: &SecretString) -> SecurityResult<()> {
        if master.expose().chars().count() < MIN_MASTER_PASSWORD {
            return Err(SecurityError::Invalid(format!(
                "master password must have at least {MIN_MASTER_PASSWORD} characters"
            )));
        }
        self.vault().create(master)
    }

    pub fn unlock_vault(&self, master: &SecretString) -> SecurityResult<()> {
        self.vault().unlock(master)
    }

    pub fn lock_vault(&self) {
        self.vault().lock();
    }
}

/// Shared handle type used by the core.
pub type SharedSecrets = Arc<SecretStore>;

fn validate_key(key: &str) -> SecurityResult<()> {
    if key.is_empty() || key.len() > 200 || key.chars().any(char::is_control) {
        return Err(SecurityError::Invalid("invalid secret key".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(dir: &std::path::Path) -> SecretStore {
        SecretStore::with_kdf(
            dir.join("vault.json"),
            false,
            KdfParams::insecure_fast_for_tests(),
        )
    }

    #[test]
    fn secret_string_never_prints() {
        let s = SecretString::new("hunter2-canary");
        assert_eq!(format!("{s:?}"), "SecretString(***)");
        assert_eq!(s.expose(), "hunter2-canary");
    }

    #[test]
    fn without_keychain_or_vault_nothing_can_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let st = s.status();
        assert!(!st.keychain_available && !st.vault_exists && st.active.is_none());
        assert!(matches!(
            s.set("k", &SecretString::new("v")),
            Err(SecurityError::NoStorage)
        ));
        assert!(
            s.get("k").unwrap().is_none(),
            "nothing stored, nothing to unlock"
        );
    }

    #[test]
    fn vault_round_trip_lock_and_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        assert!(s.create_vault(&SecretString::new("short")).is_err());
        s.create_vault(&SecretString::new("correct horse battery"))
            .unwrap();
        assert_eq!(s.status().active, Some(SecretBackend::Vault));
        assert_eq!(
            s.set("ssh-password:p1", &SecretString::new("пароль 🚀"))
                .unwrap(),
            SecretBackend::Vault
        );
        assert_eq!(
            s.get("ssh-password:p1").unwrap().unwrap().expose(),
            "пароль 🚀"
        );

        s.lock_vault();
        assert!(matches!(
            s.get("ssh-password:p1"),
            Err(SecurityError::VaultLocked)
        ));
        assert!(matches!(
            s.unlock_vault(&SecretString::new("wrong password")),
            Err(SecurityError::WrongMasterPassword)
        ));
        s.unlock_vault(&SecretString::new("correct horse battery"))
            .unwrap();
        assert_eq!(
            s.get("ssh-password:p1").unwrap().unwrap().expose(),
            "пароль 🚀"
        );

        // Forgetting a password while the vault is locked must not report
        // success with the secret still inside.
        s.lock_vault();
        assert!(matches!(
            s.delete("ssh-password:p1"),
            Err(SecurityError::VaultLocked)
        ));
        s.unlock_vault(&SecretString::new("correct horse battery"))
            .unwrap();
        assert!(s.get("ssh-password:p1").unwrap().is_some());

        s.delete("ssh-password:p1").unwrap();
        assert!(s.get("ssh-password:p1").unwrap().is_none());
        assert!(matches!(
            s.create_vault(&SecretString::new("another password")),
            Err(SecurityError::VaultExists)
        ));
    }

    #[test]
    fn vault_survives_reopen_and_never_contains_plaintext() {
        let dir = tempfile::tempdir().unwrap();
        {
            let s = store(dir.path());
            s.create_vault(&SecretString::new("master-pass-1")).unwrap();
            s.set("k", &SecretString::new("canary-5ecret-value"))
                .unwrap();
        }
        let raw = std::fs::read(dir.path().join("vault.json")).unwrap();
        let text = String::from_utf8_lossy(&raw);
        assert!(!text.contains("canary-5ecret-value"), "plaintext on disk");
        assert!(!text.contains("master-pass-1"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("vault.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let s = store(dir.path());
        assert!(s.status().vault_exists && !s.status().vault_unlocked);
        s.unlock_vault(&SecretString::new("master-pass-1")).unwrap();
        assert_eq!(s.get("k").unwrap().unwrap().expose(), "canary-5ecret-value");
    }

    #[test]
    fn keys_are_validated() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        assert!(matches!(s.get(""), Err(SecurityError::Invalid(_))));
        assert!(matches!(s.get("a\nb"), Err(SecurityError::Invalid(_))));
    }

    /// Runs only where a real OS keychain exists (Windows, macOS, desktop
    /// Linux); on WSL/headless it reports and skips.
    #[test]
    fn os_keychain_round_trip_when_available() {
        let dir = tempfile::tempdir().unwrap();
        let s = SecretStore::with_kdf(
            dir.path().join("v.json"),
            true,
            KdfParams::insecure_fast_for_tests(),
        );
        let st = s.status();
        if !st.keychain_available {
            eprintln!("SKIP: no OS keychain here ({:?})", st.keychain_error);
            return;
        }
        let key = format!("test:{}", std::process::id());
        assert_eq!(
            s.set(&key, &SecretString::new("kc-value")).unwrap(),
            SecretBackend::Keychain
        );
        assert_eq!(s.get(&key).unwrap().unwrap().expose(), "kc-value");
        s.delete(&key).unwrap();
        assert!(s.get(&key).unwrap().is_none());
    }
}
