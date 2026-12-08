//! The one way the UI asks for root on a call (ADR-0034, ТЗ §26 «безопасная
//! работа с sudo»): not at all, `sudo -n`, or `sudo -S` with a password.
//!
//! Every module (Docker, logs, services/processes/storage/archives, network,
//! certificates, firewall, users/scheduler/packages) takes this type; the TS
//! side has one control for it (`features/server/sudo`). The password is
//! wrapped in a [`SecretString`] on arrival, is never stored, never logged,
//! and reaches the server only on stdin (see [`super::stdin`]).

use jafari_security::SecretString;
use serde::Deserialize;
use ts_rs::TS;

use super::{RunOptions, Sudo};
use crate::CoreResult;

#[derive(Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", tag = "mode")]
#[ts(export)]
pub enum SudoChoice {
    /// As the login user (the default: no root for what a user can do).
    #[default]
    None,
    /// Passwordless sudo (or already root).
    NonInteractive,
    /// `sudo -S` with the password the user typed (held in memory by the UI
    /// for the session at most).
    Password { password: String },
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

    /// Whether the call runs as root through sudo.
    pub fn is_sudo(&self) -> bool {
        !matches!(self, Self::None)
    }

    /// Options for one run; a password that cannot work (empty, a line
    /// break) is refused here, before anything runs.
    pub fn options(self, confirmed: bool) -> CoreResult<RunOptions> {
        let sudo = self.into_sudo();
        super::stdin::check_sudo(&sudo)?;
        Ok(RunOptions {
            sudo,
            confirmed,
            ..RunOptions::default()
        })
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
        assert!(c.is_sudo());
        assert!(matches!(c.into_sudo(), Sudo::Password(_)));
        let n: SudoChoice = serde_json::from_str(r#"{"mode":"nonInteractive"}"#).unwrap();
        assert!(matches!(n.into_sudo(), Sudo::NonInteractive));
        let none: SudoChoice = serde_json::from_str(r#"{"mode":"none"}"#).unwrap();
        assert!(!none.is_sudo());
        assert!(serde_json::from_str::<SudoChoice>(r#"{"mode":"root"}"#).is_err());
        assert!(serde_json::from_str::<SudoChoice>(r#"{"mode":"password"}"#).is_err());
    }

    #[test]
    fn unusable_passwords_are_refused_up_front() {
        for bad in ["", "a\nb"] {
            let c = SudoChoice::Password {
                password: bad.into(),
            };
            assert_eq!(
                c.options(true).unwrap_err().code(),
                "validation.invalid",
                "{bad:?}"
            );
        }
        let ok = SudoChoice::Password {
            password: "pw".into(),
        }
        .options(true)
        .unwrap();
        assert!(ok.confirmed && matches!(ok.sudo, Sudo::Password(_)));
    }
}
