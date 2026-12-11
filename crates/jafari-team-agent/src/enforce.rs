//! Certificates-only enforcement: with `enforceCertificatesOnly` in the
//! bundle the drop-in also switches off every way into the server that
//! goes around the team — passwords, keyboard-interactive and personal
//! keys in `authorized_keys` — so a bypass is prevented, not only reported
//! afterwards as `sshd.accepted.bypass`.
//!
//! Two things can go wrong, and both are handled here:
//!
//! - **Lock-out.** If certificate login does not actually work on this
//!   server (no principals for the account people use, a CA the clients do
//!   not have), switching the other ways off locks everybody out. So the
//!   settings are only written once a login with a team certificate has
//!   been seen since the CA keys and principals last changed — or the
//!   administrator vouches for it (`--assume-cert-login-works`). Until
//!   then enforcement is *pending* and the agent says why ([`decide`]).
//! - **Silent non-enforcement.** sshd keeps the **first** value of a
//!   keyword. A `PasswordAuthentication yes` earlier in `sshd_config`, or
//!   in a drop-in that sorts before the team's, wins over the team's `no`.
//!   The agent asks sshd itself (`sshd -T`) what is in effect and, when it
//!   is not the team's value, takes its lines back and reports the file
//!   and line that set it ([`verify`]).
//!
//! Limits, reported as *exceptions* rather than hidden:
//!
//! - `Match` blocks. A `Match User backup` block with
//!   `PasswordAuthentication yes` applies to the connections it matches
//!   whatever the global setting is, and `sshd -T` without a connection
//!   does not show it. The agent reads the configuration files and lists
//!   such lines; it does not override them (they are the administrator's
//!   explicit decision, often the emergency account) and it cannot see
//!   `Match` blocks in files it cannot reach through `Include`.
//! - Other mechanisms the three settings do not cover: GSSAPI, host-based
//!   authentication and `AuthorizedKeysCommand`. When sshd has one of them
//!   on, that is listed as well.

use std::fs;
use std::path::{Path, PathBuf};

use crate::apply::{config_line, glob_match, sshd_args};
use crate::paths::{self, Paths};
use crate::state::State;
use crate::system::System;

/// The settings of the drop-in, as `sshd -T` prints them.
pub const SETTINGS: [(&str, &str); 4] = [
    ("pubkeyauthentication", "yes"),
    ("passwordauthentication", "no"),
    ("kbdinteractiveauthentication", "no"),
    ("authorizedkeysfile", "none"),
];

/// The lines added to the drop-in.
pub const DROPIN_LINES: &str = "\
# Certificates only (asked for by the Team Server): no passwords, no personal keys.
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile none
";

/// What the daemon knows when a bundle is applied.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Context {
    pub now: i64,
    /// Time of the latest accepted login with a certificate of one of the
    /// CAs this server trusts for the team ([`State::user_ca_fingerprints`]).
    pub cert_login_at: Option<i64>,
    /// `--assume-cert-login-works`.
    pub assume_cert_login_works: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Off,
    On,
    /// Wanted, but not safe to switch on yet.
    Pending(String),
}

/// May the certificates-only settings be written now? `state` is the state
/// after the bundle's trust files were written.
pub fn decide(wanted: bool, state: &State, context: &Context) -> Decision {
    if !wanted {
        return Decision::Off;
    }
    // Once on it stays on: the rule guards the moment of switching.
    if state.enforcing || context.assume_cert_login_works {
        return Decision::On;
    }
    let changed = state.trust_changed_at.unwrap_or(i64::MAX);
    match context.cert_login_at {
        Some(at) if at >= changed => Decision::On,
        _ => Decision::Pending(
            "no login with a team certificate has been seen on this server since its CA keys \
             and principals last changed; log in once with a team certificate, or start the \
             agent with --assume-cert-login-works"
                .into(),
        ),
    }
}

/// One keyword line of the sshd configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setting {
    pub keyword: String,
    pub value: String,
    pub file: String,
    pub line: usize,
    pub in_match: bool,
    /// sshd reads it before the team drop-in.
    pub before_dropin: bool,
}

const SCAN_DEPTH: usize = 8;
const SCAN_FILE_MAX: u64 = 1024 * 1024;
const SCAN_SETTINGS_MAX: usize = 20_000;

struct Scan<'a> {
    paths: &'a Paths,
    seen_dropin: bool,
    out: Vec<Setting>,
}

impl Scan<'_> {
    /// Files an `Include` pattern names, in the order sshd reads them.
    fn included(&self, pattern: &str) -> Vec<PathBuf> {
        let pattern = if pattern.starts_with('/') {
            pattern.to_owned()
        } else {
            format!("/etc/ssh/{pattern}")
        };
        // A test root writes real paths into its sshd_config.
        let root = paths::text(self.paths.root());
        let full = if !self.paths.is_system_root() && pattern.starts_with(&root) {
            PathBuf::from(&pattern)
        } else {
            self.paths.at(&pattern)
        };
        let (Some(dir), Some(name)) = (full.parent(), full.file_name().and_then(|n| n.to_str()))
        else {
            return Vec::new();
        };
        if !name.contains(['*', '?']) {
            return vec![full.clone()];
        }
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|e| glob_match(name, &e.file_name().to_string_lossy()))
                    .map(|e| e.path())
                    .collect()
            })
            .unwrap_or_default();
        files.sort();
        files
    }

    fn file(&mut self, file: &Path, depth: usize, outer_match: bool) {
        if file == self.paths.dropin() {
            self.seen_dropin = true;
            return;
        }
        if depth > SCAN_DEPTH || fs::metadata(file).is_ok_and(|m| m.len() > SCAN_FILE_MAX) {
            return;
        }
        let Ok(text) = fs::read_to_string(file) else {
            return;
        };
        // A Match block ends with the file it is in.
        let mut in_match = outer_match;
        for (index, line) in text.lines().enumerate() {
            let Some((keyword, args)) = config_line(line) else {
                continue;
            };
            match keyword.as_str() {
                "match" => {
                    in_match =
                        outer_match || !(args.len() == 1 && args[0].eq_ignore_ascii_case("all"));
                }
                "include" => {
                    for pattern in &args {
                        for included in self.included(pattern) {
                            self.file(&included, depth + 1, in_match);
                        }
                    }
                }
                _ if self.out.len() < SCAN_SETTINGS_MAX => self.out.push(Setting {
                    keyword,
                    value: args.join(" "),
                    file: paths::text(file),
                    line: index + 1,
                    in_match,
                    before_dropin: !self.seen_dropin,
                }),
                _ => {}
            }
        }
    }
}

/// Every keyword line of `sshd_config` and the files it includes, in the
/// order sshd reads them. Best effort: unreadable files are skipped.
pub fn scan(paths: &Paths) -> Vec<Setting> {
    let mut scan = Scan {
        paths,
        seen_dropin: false,
        out: Vec::new(),
    };
    scan.file(&paths.sshd_config(), 0, false);
    scan.out
}

/// Does a line inside a `Match` block open a way in around the team?
fn weakens(keyword: &str, value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    match keyword {
        "passwordauthentication"
        | "kbdinteractiveauthentication"
        | "challengeresponseauthentication"
        | "gssapiauthentication"
        | "hostbasedauthentication" => value == "yes",
        "pubkeyauthentication" => value == "no",
        "authorizedkeysfile" | "authorizedkeyscommand" => value != "none",
        "authenticationmethods" | "trustedusercakeys" | "authorizedprincipalsfile" => true,
        _ => false,
    }
}

const EXCEPTIONS_SHOWN: usize = 4;

fn summary(mut items: Vec<String>) -> Vec<String> {
    if items.len() > EXCEPTIONS_SHOWN {
        let more = items.len() - EXCEPTIONS_SHOWN;
        items.truncate(EXCEPTIONS_SHOWN);
        items.push(format!("and {more} more"));
    }
    items
}

/// Are the certificates-only settings (already written and accepted by
/// `sshd -t`) the ones sshd uses?
///
/// `Err`: no — with the keyword, the value in effect and, when the files
/// show it, where it comes from. `Ok`: yes, with the exceptions that remain
/// (`Match` blocks, other mechanisms; empty when there are none).
pub fn verify(paths: &Paths, sys: &dyn System) -> Result<Vec<String>, String> {
    let settings = scan(paths);
    let earlier = |key: &str| {
        settings
            .iter()
            .find(|s| s.keyword == key && !s.in_match && s.before_dropin)
    };
    let conflict = |key: &str, value: &str| {
        let origin = match earlier(key) {
            Some(s) => format!(
                "{} line {} sets it, and sshd reads that line before the team drop-in; remove \
                 or change it",
                s.file, s.line
            ),
            None => {
                "another line of the sshd configuration sets it first; remove that line".to_owned()
            }
        };
        format!(
            "sshd uses `{key} {value}`, not the team's setting (sshd keeps the first value of a \
             keyword): {origin}"
        )
    };
    let mut exceptions = Vec::new();
    let config = paths::text(&paths.sshd_config());
    match sys.run("sshd", &sshd_args(paths, "-T", &config)) {
        Ok(out) if out.success => {
            let value = |key: &str| {
                out.stdout
                    .lines()
                    .filter_map(|l| l.split_once(' '))
                    .find(|(k, _)| k.eq_ignore_ascii_case(key))
                    .map(|(_, v)| v.trim().to_owned())
            };
            for (key, wanted) in SETTINGS {
                match value(key) {
                    Some(found) if !found.eq_ignore_ascii_case(wanted) => {
                        return Err(conflict(key, &found));
                    }
                    Some(_) => {}
                    None => return Err(format!("`sshd -T` does not show `{key}`")),
                }
            }
            for key in ["gssapiauthentication", "hostbasedauthentication"] {
                if value(key).is_some_and(|v| v.eq_ignore_ascii_case("yes")) {
                    exceptions.push(format!("sshd also has `{key} yes`"));
                }
            }
            if let Some(command) = value("authorizedkeyscommand").filter(|v| v != "none") {
                exceptions.push(format!("sshd also has `authorizedkeyscommand {command}`"));
            }
        }
        // Old versions want a connection (`-C`) for some Match blocks: the
        // files are then the only witness.
        _ => {
            for (key, wanted) in SETTINGS {
                if let Some(s) = earlier(key).filter(|s| !s.value.eq_ignore_ascii_case(wanted)) {
                    return Err(conflict(key, &s.value));
                }
            }
            exceptions.push("`sshd -T` could not confirm the settings".to_owned());
        }
    }
    let matches: Vec<String> = settings
        .iter()
        .filter(|s| s.in_match && weakens(&s.keyword, &s.value))
        .map(|s| {
            format!(
                "{} line {} sets `{} {}` inside a Match block",
                s.file, s.line, s.keyword, s.value
            )
        })
        .collect();
    exceptions.extend(summary(matches));
    Ok(exceptions)
}

/// The effective state in words: `off`, `on`, `on, with exceptions: …`,
/// `pending: …` or `not in effect: …`. This is the `reason` of the
/// `enforcement` event and the text shown by `status`.
pub fn describe(state: &State) -> String {
    match (
        state.enforce_wanted,
        state.enforcing,
        state.enforce_note.as_str(),
    ) {
        (false, _, _) => "off".into(),
        (true, true, "") => "on".into(),
        (true, true, note) => format!("on, with exceptions: {note}"),
        (true, false, note) => note.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::{CmdOutput, ScriptedSystem};

    fn root() -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        fs::create_dir_all(paths.dropin_dir()).unwrap();
        (dir, paths)
    }

    fn sshd_t(output: &'static str) -> ScriptedSystem {
        ScriptedSystem::new(move |_, args| match args.first().copied() {
            Some("-T") if output.is_empty() => Ok(CmdOutput::failed("needs -C")),
            Some("-T") => Ok(CmdOutput::ok(output)),
            _ => Ok(CmdOutput::ok("")),
        })
    }

    const ENFORCED: &str = "port 22\npubkeyauthentication yes\npasswordauthentication no\n\
        kbdinteractiveauthentication no\nauthorizedkeysfile none\ngssapiauthentication no\n\
        hostbasedauthentication no\nauthorizedkeyscommand none\n";

    #[test]
    fn the_safety_rule_wants_a_certificate_login_after_the_last_trust_change() {
        let mut state = State {
            trust_changed_at: Some(1_000),
            ..State::default()
        };
        let ctx = |cert_login_at, assume| Context {
            now: 2_000,
            cert_login_at,
            assume_cert_login_works: assume,
        };
        assert_eq!(
            decide(false, &state, &ctx(Some(1_500), true)),
            Decision::Off
        );
        assert!(matches!(
            decide(true, &state, &ctx(None, false)),
            Decision::Pending(_)
        ));
        // A login from before the CA or principals changed proves nothing.
        assert!(matches!(
            decide(true, &state, &ctx(Some(999), false)),
            Decision::Pending(_)
        ));
        assert_eq!(decide(true, &state, &ctx(Some(1_000), false)), Decision::On);
        assert_eq!(decide(true, &state, &ctx(None, true)), Decision::On);
        // Already on: stays on through later changes.
        state.enforcing = true;
        state.trust_changed_at = Some(1_900);
        assert_eq!(decide(true, &state, &ctx(Some(1_500), false)), Decision::On);
        // Trust never written: nothing can be evidence.
        let fresh = State::default();
        assert!(matches!(
            decide(true, &fresh, &ctx(Some(5), false)),
            Decision::Pending(_)
        ));
    }

    #[test]
    fn effective_settings_are_confirmed_by_sshd() {
        let (_dir, paths) = root();
        fs::write(
            paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\n",
        )
        .unwrap();
        fs::write(paths.dropin(), DROPIN_LINES).unwrap();
        assert_eq!(verify(&paths, &sshd_t(ENFORCED)), Ok(vec![]));
    }

    #[test]
    fn an_earlier_line_that_wins_is_named_with_file_and_line() {
        let (_dir, paths) = root();
        fs::write(
            paths.sshd_config(),
            "# main\nPort 22\nInclude /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n",
        )
        .unwrap();
        // Sorts before 50-jafari-team.conf, like Ubuntu's cloud image file.
        fs::write(
            paths.dropin_dir().join("50-cloud-init.conf"),
            "PasswordAuthentication yes\n",
        )
        .unwrap();
        fs::write(paths.dropin(), DROPIN_LINES).unwrap();
        let sys = sshd_t(
            "pubkeyauthentication yes\npasswordauthentication yes\n\
             kbdinteractiveauthentication no\nauthorizedkeysfile none\n",
        );
        let why = verify(&paths, &sys).unwrap_err();
        assert!(why.contains("`passwordauthentication yes`"), "{why}");
        assert!(why.contains("50-cloud-init.conf line 1"), "{why}");
        assert!(!why.contains("sshd_config line 4"), "{why}");

        // The same without a usable `sshd -T`: the files alone show it.
        let why = verify(&paths, &sshd_t("")).unwrap_err();
        assert!(why.contains("50-cloud-init.conf line 1"), "{why}");

        // A value sshd reports but no file explains (a default, an
        // unreadable include) is still a conflict.
        fs::remove_file(paths.dropin_dir().join("50-cloud-init.conf")).unwrap();
        let sys = sshd_t(
            "pubkeyauthentication yes\npasswordauthentication no\n\
             kbdinteractiveauthentication no\nauthorizedkeysfile .ssh/authorized_keys\n",
        );
        let why = verify(&paths, &sys).unwrap_err();
        assert!(
            why.contains("`authorizedkeysfile .ssh/authorized_keys`"),
            "{why}"
        );
        assert!(why.contains("another line"), "{why}");
        // A line after the drop-in loses and is no conflict.
        assert_eq!(verify(&paths, &sshd_t(ENFORCED)), Ok(vec![]));
    }

    #[test]
    fn match_blocks_and_other_mechanisms_are_listed_as_exceptions() {
        let (_dir, paths) = root();
        fs::write(
            paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\nX11Forwarding no\n\
             Match User backup\n  PasswordAuthentication yes\n  X11Forwarding yes\n\
             Match all\nAuthorizedKeysFile none\n\
             Match Address 10.0.0.0/8\n\tAuthorizedKeysFile .ssh/authorized_keys\n\
             Include /etc/ssh/extra.conf\n",
        )
        .unwrap();
        fs::write(paths.at("/etc/ssh/extra.conf"), "PubkeyAuthentication no\n").unwrap();
        fs::write(paths.dropin(), DROPIN_LINES).unwrap();
        let sys = sshd_t(
            "pubkeyauthentication yes\npasswordauthentication no\n\
             kbdinteractiveauthentication no\nauthorizedkeysfile none\n\
             gssapiauthentication yes\nauthorizedkeyscommand /usr/bin/sss_ssh_authorizedkeys\n",
        );
        let exceptions = verify(&paths, &sys).unwrap();
        assert_eq!(exceptions.len(), 5, "{exceptions:?}");
        assert_eq!(exceptions[0], "sshd also has `gssapiauthentication yes`");
        assert!(exceptions[1].contains("authorizedkeyscommand /usr/bin/sss"));
        assert!(exceptions[2].contains("sshd_config line 4 sets `passwordauthentication yes`"));
        assert!(exceptions[3].contains("line 9 sets `authorizedkeysfile .ssh/authorized_keys`"));
        // An Include inside a Match block is conditional as a whole.
        assert!(exceptions[4].contains("extra.conf line 1 sets `pubkeyauthentication no`"));
    }

    #[test]
    fn scan_reads_includes_in_sshd_order_and_knows_what_precedes_the_drop_in() {
        let (_dir, paths) = root();
        fs::write(
            paths.sshd_config(),
            "Port 22\nInclude sshd_config.d/*.conf\nPermitRootLogin no\n",
        )
        .unwrap();
        fs::write(paths.dropin_dir().join("10-a.conf"), "LogLevel VERBOSE\n").unwrap();
        fs::write(paths.dropin_dir().join("60-z.conf"), "UsePAM yes\n").unwrap();
        fs::write(paths.dropin_dir().join("ignored.txt"), "Banner x\n").unwrap();
        fs::write(paths.dropin(), DROPIN_LINES).unwrap();
        let seen: Vec<(String, bool)> = scan(&paths)
            .into_iter()
            .map(|s| (s.keyword, s.before_dropin))
            .collect();
        assert_eq!(
            seen,
            [
                ("port".to_owned(), true),
                ("loglevel".to_owned(), true),
                ("usepam".to_owned(), false),
                ("permitrootlogin".to_owned(), false),
            ]
        );
    }

    #[test]
    fn the_state_in_words() {
        let mut s = State::default();
        assert_eq!(describe(&s), "off");
        s.enforce_wanted = true;
        s.enforce_note = "pending: no login".into();
        assert_eq!(describe(&s), "pending: no login");
        s.enforcing = true;
        s.enforce_note.clear();
        assert_eq!(describe(&s), "on");
        s.enforce_note = "sshd also has `gssapiauthentication yes`".into();
        assert!(describe(&s).starts_with("on, with exceptions: sshd also"));
    }
}
