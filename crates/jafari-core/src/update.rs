//! Application updates (ADR-0036): what the UI is told about a newer
//! version. Checking, downloading and installing are done by the desktop
//! shell (Tauri updater); this module only holds the wire types and the
//! rule for when an update can install itself.

use serde::Serialize;
use ts_rs::TS;

/// Where a user installs by hand when the app cannot update itself.
pub const RELEASES_PAGE: &str = "https://github.com/startupjafari/jafari-terminal/releases/latest";

/// The answer to «is there a newer version?».
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateCheck {
    pub current_version: String,
    /// `None`: this is the latest version.
    pub available: Option<AvailableUpdate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AvailableUpdate {
    pub version: String,
    /// Release notes from the feed (Markdown), if any.
    pub notes: Option<String>,
    /// Publication date, RFC 3339, if the feed gives one.
    pub date: Option<String>,
    /// How this copy of the app can get it.
    pub install: UpdateInstall,
}

/// Whether the update can install itself here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum UpdateInstall {
    /// Download, verify the signature, install, restart.
    Automatic,
    /// Portable Mode: the files next to the executable are the user's to
    /// replace (an installer would put a second copy in the OS folders).
    ManualPortable,
    /// Not started from an installed package (a development build, an
    /// unpacked binary): there is nothing to update in place.
    ManualUnpackaged,
}

/// How the running app was installed, as far as updating is concerned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallKind {
    /// AppImage, deb, rpm, NSIS, MSI or a macOS `.app` from the DMG.
    Package { appimage: bool },
    /// No installer bundle detected.
    Unpackaged,
}

/// Can this copy update itself? Portable Mode only when it runs as an
/// AppImage (the AppImage file is replaced where it lies, data stays next to
/// it); elsewhere an installer would install a second, non-portable copy.
pub fn install_mode(kind: InstallKind, portable: bool) -> UpdateInstall {
    match kind {
        InstallKind::Unpackaged => UpdateInstall::ManualUnpackaged,
        InstallKind::Package { appimage } if portable && !appimage => UpdateInstall::ManualPortable,
        InstallKind::Package { .. } => UpdateInstall::Automatic,
    }
}

/// Download progress, sent as an event while an update downloads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateProgress {
    #[ts(type = "number")]
    pub downloaded: u64,
    /// Total size, if the server reports it.
    #[ts(type = "number | null")]
    pub total: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_updates_itself() {
        let pkg = InstallKind::Package { appimage: false };
        let appimage = InstallKind::Package { appimage: true };
        assert_eq!(install_mode(pkg, false), UpdateInstall::Automatic);
        assert_eq!(install_mode(appimage, false), UpdateInstall::Automatic);
        assert_eq!(install_mode(appimage, true), UpdateInstall::Automatic);
        assert_eq!(install_mode(pkg, true), UpdateInstall::ManualPortable);
        assert_eq!(
            install_mode(InstallKind::Unpackaged, false),
            UpdateInstall::ManualUnpackaged
        );
        assert_eq!(
            install_mode(InstallKind::Unpackaged, true),
            UpdateInstall::ManualUnpackaged
        );
    }

    #[test]
    fn wire_shape() {
        let c = UpdateCheck {
            current_version: "1.0.0".into(),
            available: Some(AvailableUpdate {
                version: "1.0.1".into(),
                notes: None,
                date: None,
                install: UpdateInstall::ManualPortable,
            }),
        };
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(v["currentVersion"], "1.0.0");
        assert_eq!(v["available"]["install"], "manualPortable");
    }
}
