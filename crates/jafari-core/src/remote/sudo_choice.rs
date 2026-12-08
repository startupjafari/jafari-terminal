//! How the UI asks for root on one call: not at all, `sudo -n`, or `sudo -S`
//! with a password that lives only for this call (never stored, never
//! logged — it becomes a [`SecretString`] on arrival).

use jafari_security::SecretString;
use serde::Deserialize;
use ts_rs::TS;

use super::Sudo;

#[derive(Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", tag = "mode")]
#[ts(export)]
pub enum SudoChoice {
    /// As the login user.
    #[default]
    None,
    /// Passwordless sudo (or already root).
    NonInteractive,
    Password {
        password: String,
    },
}

impl std::fmt::Debug for SudoChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::None => "SudoChoice::None",
            Self::NonInteractive => "SudoChoice::NonInteractive",
            Self::Password { .. } => "SudoChoice::Password(***)",
        })
    }
}

impl SudoChoice {
    pub fn into_sudo(self) -> Sudo {
        match self {
            Self::None => Sudo::No,
            Self::NonInteractive => Sudo::NonInteractive,
            Self::Password { password } => Sudo::Password(SecretString::new(password)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_form_and_no_password_in_debug() {
        let c: SudoChoice =
            serde_json::from_str(r#"{"mode":"password","password":"hunter2"}"#).unwrap();
        assert!(!format!("{c:?}").contains("hunter2"));
        assert!(matches!(c.into_sudo(), Sudo::Password(_)));
        let n: SudoChoice = serde_json::from_str(r#"{"mode":"nonInteractive"}"#).unwrap();
        assert!(matches!(n.into_sudo(), Sudo::NonInteractive));
        assert!(serde_json::from_str::<SudoChoice>(r#"{"mode":"root"}"#).is_err());
    }
}
