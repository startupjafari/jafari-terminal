//! Applying a bundle to sshd, and taking it away again.
//!
//! Order and failure domains (docs/teams/THREAT_MODEL.md T10, T4):
//!
//! 1. **Revocation list first.** It is validated and written on its own, so
//!    nothing else in a bundle — a bad OS user name, a broken sshd
//!    configuration — can hold a revocation back. It is also written before
//!    the drop-in ever mentions it: sshd refuses every public-key login
//!    when `RevokedKeys` names a missing file.
//! 2. **Trust files** (CA keys, principals). sshd reads these, like the
//!    KRL, at every login; no reload is needed.
//! 3. **sshd configuration** (the drop-in and the host certificate). Checked
//!    with `sshd -t` before the change (so a configuration somebody else
//!    broke is not blamed on the agent) and after it; when the check fails
//!    the previous files are restored. sshd is reloaded only for this step.
//!    The certificates-only settings ([`crate::enforce`]) are part of it,
//!    with a fallback of their own: when sshd rejects them or does not use
//!    them, the drop-in is written without them and the rest of the bundle
//!    still takes effect.

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;

use jafari_team_proto::AgentBundle;

use crate::bundle;
use crate::enforce::{self, Decision};
use crate::fsutil::{self, MODE_PUBLIC_DIR, MODE_PUBLIC_FILE};
use crate::paths::{self, Paths};
use crate::state::State;
use crate::system::System;

#[derive(Debug, thiserror::Error)]
pub enum ApplyError {
    #[error("ignored an older bundle: {0}")]
    Stale(String),
    #[error("invalid bundle: {0}")]
    Invalid(String),
    #[error("{0}")]
    NotIncluded(String),
    #[error(
        "sshd configuration was already invalid before the agent's change; sshd settings left as they were: {0}"
    )]
    SshdBroken(String),
    #[error("sshd rejected the new configuration; the previous files were restored: {0}")]
    Rejected(String),
    #[error("sshd configuration is valid but sshd could not be reloaded: {0}")]
    Reload(String),
    #[error("{context}: {source}")]
    Io {
        context: String,
        #[source]
        source: io::Error,
    },
}

fn io_at<'a>(context: &'a str, path: &'a Path) -> impl FnOnce(io::Error) -> ApplyError + 'a {
    move |source| ApplyError::Io {
        context: format!("{context} {}", path.display()),
        source,
    }
}

/// What one successful [`apply_bundle`] did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Applied {
    pub krl_written: bool,
    pub trust_changed: bool,
    pub config_changed: bool,
    pub reloaded: bool,
    /// The files are in place but something is still wrong (`sshd -t` fails
    /// for a reason outside the agent's files).
    pub warning: Option<String>,
}

impl Applied {
    pub fn changed(&self) -> bool {
        self.krl_written || self.trust_changed || self.config_changed
    }
}

// ───────────────────────── sshd configuration ─────────────────────────

/// Content of the drop-in. `certificates_only` adds the settings of
/// [`crate::enforce`].
pub fn render_dropin(paths: &Paths, host_certificate: bool, certificates_only: bool) -> String {
    let mut text = String::from(
        "# Managed by jafari-team-agent (Jafari Terminal Teams). Do not edit:\n\
         # the agent rewrites this file. `jafari-team-agent unenroll` removes it.\n",
    );
    text.push_str(&format!(
        "TrustedUserCAKeys {}\n",
        paths::text(&paths.user_ca())
    ));
    text.push_str(&format!(
        "AuthorizedPrincipalsFile {}/%u\n",
        paths::text(&paths.principals_dir())
    ));
    text.push_str(&format!("RevokedKeys {}\n", paths::text(&paths.krl())));
    if host_certificate {
        text.push_str(&format!(
            "HostCertificate {}\n",
            paths::text(&paths.host_cert())
        ));
    }
    if certificates_only {
        text.push_str(enforce::DROPIN_LINES);
    }
    text
}

/// Shell-style match with `*` and `?`, neither crossing a `/`.
pub(crate) fn glob_match(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == t[ti] || (p[pi] == '?' && t[ti] != '/')) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((sp, st)) = star.filter(|(_, st)| t[*st] != '/') {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, st + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|c| *c == '*')
}

/// Keyword and arguments of one sshd_config line (`Keyword value` or
/// `Keyword=value`, optional quotes, `#` comments).
pub(crate) fn config_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let split = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let keyword = line[..split].to_ascii_lowercase();
    let rest = line[split..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in rest.chars() {
        match c {
            '"' => quoted = !quoted,
            '#' if !quoted && current.is_empty() => break,
            c if c.is_whitespace() && !quoted => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    Some((keyword, args))
}

/// Does the main sshd_config read the drop-in, for every connection?
///
/// The agent does not edit the main file: when the `Include` is missing (or
/// sits inside a `Match` block, where it would apply to some connections
/// only) this returns the instruction for the administrator.
pub fn check_include(paths: &Paths) -> Result<(), String> {
    let main = paths.sshd_config();
    let wanted = "/etc/ssh/sshd_config.d/*.conf";
    let text =
        fs::read_to_string(&main).map_err(|e| format!("cannot read {}: {e}", main.display()))?;
    let dropin = paths::text(&paths.dropin());
    let unrooted = format!("/etc/ssh/sshd_config.d/{}", paths::DROPIN_NAME);
    for line in text.lines() {
        let Some((keyword, args)) = config_line(line) else {
            continue;
        };
        if keyword == "match" {
            break;
        }
        if keyword != "include" {
            continue;
        }
        for pattern in args {
            // sshd resolves a relative pattern against /etc/ssh.
            let pattern = if pattern.starts_with('/') {
                pattern
            } else {
                format!("/etc/ssh/{pattern}")
            };
            if glob_match(&pattern, &dropin) || glob_match(&pattern, &unrooted) {
                return Ok(());
            }
        }
    }
    Err(format!(
        "{main} does not include {wanted} before its first Match block, so sshd would never \
         read the team settings. Add the line `Include {wanted}` at the top of {main} \
         (needs OpenSSH 8.2 or newer); the agent continues on its next poll",
        main = paths::text(&main),
    ))
}

pub(crate) fn sshd_args<'a>(paths: &Paths, flag: &'a str, config: &'a str) -> Vec<&'a str> {
    if paths.is_system_root() {
        vec![flag]
    } else {
        vec![flag, "-f", config]
    }
}

/// `sshd -t`: is the configuration on disk one sshd would start with?
pub fn sshd_test(paths: &Paths, sys: &dyn System) -> Result<(), String> {
    let config = paths::text(&paths.sshd_config());
    match sys.run("sshd", &sshd_args(paths, "-t", &config)) {
        Ok(out) if out.success => Ok(()),
        Ok(out) => Err(format!("sshd -t: {}", out.message())),
        Err(e) => Err(format!("cannot run sshd -t: {e}")),
    }
}

/// `sshd -T`: are the team settings the ones in effect? sshd keeps the first
/// value of a keyword, so the same keyword earlier in the main file would
/// silently win over the drop-in. A failing `sshd -T` (old versions want
/// `-C` with some Match blocks) proves nothing and is not an error.
fn effective_settings(
    paths: &Paths,
    sys: &dyn System,
    host_certificate: bool,
) -> Result<(), String> {
    let config = paths::text(&paths.sshd_config());
    let Ok(out) = sys.run("sshd", &sshd_args(paths, "-T", &config)) else {
        return Ok(());
    };
    if !out.success {
        return Ok(());
    }
    let values = |key: &str| -> Vec<&str> {
        out.stdout
            .lines()
            .filter_map(|l| l.split_once(' '))
            .filter(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.trim())
            .collect()
    };
    let mut wanted = vec![
        ("trustedusercakeys", paths::text(&paths.user_ca())),
        (
            "authorizedprincipalsfile",
            format!("{}/%u", paths::text(&paths.principals_dir())),
        ),
        ("revokedkeys", paths::text(&paths.krl())),
    ];
    if host_certificate {
        wanted.push(("hostcertificate", paths::text(&paths.host_cert())));
    }
    for (key, value) in wanted {
        let found = values(key);
        if !found.is_empty() && !found.contains(&value.as_str()) {
            return Err(format!(
                "sshd uses `{key} {}` instead of the team setting `{value}`: another line of \
                 the sshd configuration sets it first; remove that line",
                found.join(" ")
            ));
        }
    }
    Ok(())
}

fn pid_of_running_sshd(paths: &Paths) -> Option<String> {
    paths.sshd_pid_files().iter().find_map(|file| {
        let pid = fs::read_to_string(file).ok()?.trim().to_owned();
        if pid.is_empty() || pid == "0" || !pid.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // A stale pid file may name an unrelated process by now.
        match fs::read_to_string(paths.at(&format!("/proc/{pid}/comm"))) {
            Ok(comm) if comm.trim() != "sshd" => None,
            Ok(_) => Some(pid),
            Err(_) if paths.is_system_root() => None,
            Err(_) => Some(pid),
        }
    })
}

/// Makes the running sshd read its configuration again: `systemctl reload`
/// of the active unit, else SIGHUP to the pid file's process. A
/// socket-activated sshd that is not running has nothing to reload.
pub fn reload_sshd(paths: &Paths, sys: &dyn System) -> Result<(), String> {
    let active = |unit: &str| {
        sys.run("systemctl", &["is-active", "--quiet", unit])
            .is_ok_and(|o| o.success)
    };
    for unit in ["ssh.service", "sshd.service"] {
        if active(unit) {
            return match sys.run("systemctl", &["reload", unit]) {
                Ok(out) if out.success => Ok(()),
                Ok(out) => Err(format!("systemctl reload {unit}: {}", out.message())),
                Err(e) => Err(format!("systemctl reload {unit}: {e}")),
            };
        }
    }
    if let Some(pid) = pid_of_running_sshd(paths) {
        return match sys.run("kill", &["-HUP", &pid]) {
            Ok(out) if out.success => Ok(()),
            Ok(out) => Err(format!("kill -HUP {pid}: {}", out.message())),
            Err(e) => Err(format!("kill -HUP {pid}: {e}")),
        };
    }
    if ["ssh.socket", "sshd.socket"].into_iter().any(active) {
        return Ok(());
    }
    Err("no running sshd found (no active ssh.service or sshd.service, no sshd pid file)".into())
}

// ───────────────────────── apply ─────────────────────────

fn write_trust(paths: &Paths, trust: &bundle::Trust) -> Result<bool, ApplyError> {
    let mut changed = false;
    let ca = paths.user_ca();
    changed |= fsutil::write_if_changed(&ca, &trust.user_ca, MODE_PUBLIC_FILE)
        .map_err(io_at("cannot write", &ca))?;
    let dir = paths.principals_dir();
    for (user, content) in &trust.principals {
        let file = dir.join(user);
        changed |= fsutil::write_if_changed(&file, content, MODE_PUBLIC_FILE)
            .map_err(io_at("cannot write", &file))?;
    }
    // Users no longer listed lose their file: without it no certificate
    // logs in as them. Leftover temporary files go the same way.
    let keep: BTreeSet<&str> = trust.principals.keys().map(String::as_str).collect();
    for entry in fs::read_dir(&dir).map_err(io_at("cannot list", &dir))? {
        let entry = entry.map_err(io_at("cannot list", &dir))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if keep.contains(name.as_str()) || !entry.path().is_file() {
            continue;
        }
        let stale = entry.path();
        fsutil::remove_opt(&stale).map_err(io_at("cannot remove", &stale))?;
        changed |= !fsutil::is_tmp_name(&name);
    }
    Ok(changed)
}

/// Brings this server in line with `bundle`, without the evidence that
/// certificates-only enforcement needs: enforcement that is not on yet
/// stays pending. See [`apply_bundle_with`].
pub fn apply_bundle(
    paths: &Paths,
    sys: &dyn System,
    state: &mut State,
    bundle: &AgentBundle,
) -> Result<Applied, ApplyError> {
    let context = enforce::Context {
        now: crate::timeutil::now(),
        ..Default::default()
    };
    apply_bundle_with(paths, sys, state, bundle, &context)
}

/// The sshd configuration files of one apply, before and after.
struct ConfigFiles {
    dropin_path: std::path::PathBuf,
    cert_path: std::path::PathBuf,
    dropin_old: Option<Vec<u8>>,
    cert_old: Option<Vec<u8>>,
    cert_new: Option<Vec<u8>>,
}

impl ConfigFiles {
    fn differs(&self, dropin_new: &[u8]) -> bool {
        self.dropin_old.as_deref() != Some(dropin_new) || self.cert_old != self.cert_new
    }

    /// Writes the new files and has sshd check them. `Ok` carries the
    /// exceptions of certificates-only enforcement (empty without it).
    fn install(
        &self,
        paths: &Paths,
        sys: &dyn System,
        certificates_only: bool,
    ) -> Result<Vec<String>, String> {
        let dropin = render_dropin(paths, self.cert_new.is_some(), certificates_only);
        fsutil::restore(&self.cert_path, self.cert_new.as_deref(), MODE_PUBLIC_FILE)
            .and_then(|()| {
                fsutil::write_atomic(&self.dropin_path, dropin.as_bytes(), MODE_PUBLIC_FILE)
            })
            .map_err(|e| format!("cannot write the sshd configuration: {e}"))?;
        sshd_test(paths, sys)?;
        effective_settings(paths, sys, self.cert_new.is_some())?;
        if certificates_only {
            enforce::verify(paths, sys)
        } else {
            Ok(Vec::new())
        }
    }

    fn roll_back(&self) -> Result<(), ApplyError> {
        fsutil::restore(
            &self.dropin_path,
            self.dropin_old.as_deref(),
            MODE_PUBLIC_FILE,
        )
        .map_err(io_at("ROLLBACK FAILED for", &self.dropin_path))?;
        fsutil::restore(&self.cert_path, self.cert_old.as_deref(), MODE_PUBLIC_FILE)
            .map_err(io_at("ROLLBACK FAILED for", &self.cert_path))
    }
}

/// A conflicting sshd configuration is tried again this often.
const ENFORCE_RETRY_SECS: i64 = 300;

/// Brings this server in line with `bundle`. Updates `state` (versions,
/// `sshd_ok`, `reload_pending`, enforcement) to what is true afterwards —
/// on error too, so the caller saves `state` either way.
pub fn apply_bundle_with(
    paths: &Paths,
    sys: &dyn System,
    state: &mut State,
    bundle: &AgentBundle,
    context: &enforce::Context,
) -> Result<Applied, ApplyError> {
    if bundle.krl_version < state.krl_version {
        return Err(ApplyError::Stale(format!(
            "revocation list version {} is older than the applied version {}",
            bundle.krl_version, state.krl_version
        )));
    }
    check_include(paths).map_err(ApplyError::NotIncluded)?;
    let mut applied = Applied::default();

    // 1. Revocation list.
    let krl = bundle::decode_krl(bundle).map_err(ApplyError::Invalid)?;
    for dir in [paths.team_dir(), paths.principals_dir()] {
        fsutil::ensure_dir(&dir, MODE_PUBLIC_DIR).map_err(io_at("cannot create", &dir))?;
    }
    let krl_path = paths.krl();
    let dropin_path = paths.dropin();
    let dropin_old = fsutil::read_opt(&dropin_path).map_err(io_at("cannot read", &dropin_path))?;
    // sshd already reads the team files: the new list is in effect at once.
    let in_effect = dropin_old.is_some() && !state.reload_pending;
    applied.krl_written = fsutil::write_if_changed(&krl_path, &krl, MODE_PUBLIC_FILE)
        .map_err(io_at("cannot write", &krl_path))?;
    if in_effect {
        if applied.krl_written || state.krl_version != bundle.krl_version {
            state.krl_applied_at = Some(context.now);
        }
        state.krl_version = bundle.krl_version;
    }

    // 2. Trust files.
    if bundle.config_version < state.config_version {
        return Err(ApplyError::Stale(format!(
            "configuration version {} is older than the applied version {} (its revocation \
             list was applied)",
            bundle.config_version, state.config_version
        )));
    }
    let host_key_path = paths.host_key_pub();
    let host_key = fsutil::read_opt(&host_key_path)
        .map_err(io_at("cannot read", &host_key_path))?
        .map(|b| String::from_utf8_lossy(&b).into_owned());
    let trust = bundle::validate_trust(bundle, host_key.as_deref()).map_err(ApplyError::Invalid)?;
    applied.trust_changed = write_trust(paths, &trust)?;
    if applied.trust_changed || state.trust_changed_at.is_none() {
        // From here on only a newer certificate login proves that
        // certificate login works (crate::enforce).
        state.trust_changed_at = Some(context.now);
    }
    state.user_ca_fingerprints = trust.user_ca_fingerprints.clone();

    // 3. sshd configuration.
    let cert_path = paths.host_cert();
    let cert_old = fsutil::read_opt(&cert_path).map_err(io_at("cannot read", &cert_path))?;
    // No certificate in the bundle: one the agent wrote goes away, one that
    // was there before the agent stays.
    let cert_new = match &trust.host_cert {
        Some(cert) => Some(cert.clone()),
        None if state.host_cert_managed => None,
        None => cert_old.clone(),
    };
    let files = ConfigFiles {
        dropin_path,
        cert_path,
        dropin_old,
        cert_old,
        cert_new,
    };
    state.enforce_wanted = bundle.enforce_certificates_only;
    let was_enforcing = state.enforcing;
    // Certificates only: wanted, safe to switch on, and not just refused by
    // this server's sshd configuration.
    let mut enforce_now = match enforce::decide(bundle.enforce_certificates_only, state, context) {
        Decision::Off => {
            state.enforce_note.clear();
            state.enforce_retry_at = None;
            false
        }
        Decision::Pending(why) => {
            state.enforce_note = format!("pending: {why}");
            false
        }
        Decision::On => was_enforcing || state.enforce_retry_at.is_none_or(|at| context.now >= at),
    };
    state.enforcing = false;
    let rendered = |certificates_only| {
        render_dropin(paths, files.cert_new.is_some(), certificates_only).into_bytes()
    };
    applied.config_changed = files.differs(&rendered(enforce_now));
    let dropin_dir = paths.dropin_dir();
    if !dropin_dir.is_dir() {
        fsutil::ensure_dir(&dropin_dir, MODE_PUBLIC_DIR)
            .map_err(io_at("cannot create", &dropin_dir))?;
    }

    let mut installed = false;
    if enforce_now {
        if !applied.config_changed {
            // Already written: is it still what sshd uses? Somebody may
            // have put a conflicting line in front of the drop-in since.
            match enforce::verify(paths, sys) {
                Ok(exceptions) => {
                    state.enforcing = true;
                    state.enforce_note = exceptions.join("; ");
                    state.enforce_retry_at = None;
                }
                Err(why) => {
                    state.enforce_note = format!("not in effect: {why}");
                    state.enforce_retry_at = Some(context.now + ENFORCE_RETRY_SECS);
                    enforce_now = false;
                    applied.config_changed = files.differs(&rendered(false));
                }
            }
        } else {
            if let Err(why) = sshd_test(paths, sys) {
                state.sshd_ok = false;
                state.enforcing = was_enforcing;
                return Err(ApplyError::SshdBroken(why));
            }
            match files.install(paths, sys, true) {
                Ok(exceptions) => {
                    installed = true;
                    state.enforcing = true;
                    state.enforce_note = exceptions.join("; ");
                    state.enforce_retry_at = None;
                }
                Err(why) => {
                    // Not with these settings: the bundle goes on without
                    // them, from the files as they were.
                    files.roll_back()?;
                    state.enforce_note = format!("not in effect: {why}");
                    state.enforce_retry_at = Some(context.now + ENFORCE_RETRY_SECS);
                    enforce_now = false;
                    applied.config_changed = files.differs(&rendered(false));
                }
            }
        }
    }

    if applied.config_changed && !installed {
        if let Err(why) = sshd_test(paths, sys) {
            state.sshd_ok = false;
            state.enforcing = was_enforcing;
            return Err(ApplyError::SshdBroken(why));
        }
        if let Err(why) = files.install(paths, sys, enforce_now) {
            files.roll_back()?;
            state.sshd_ok = sshd_test(paths, sys).is_ok();
            // The previous drop-in is back, with whatever it enforced.
            state.enforcing = was_enforcing;
            return Err(ApplyError::Rejected(why));
        }
        installed = true;
    }
    if installed {
        state.sshd_ok = true;
        state.host_cert_managed =
            trust.host_cert.is_some() || (state.host_cert_managed && files.cert_new.is_some());
        // Survives a crash between here and the reload.
        state.reload_pending = true;
        state
            .save(paths)
            .map_err(io_at("cannot save", &paths.state_file()))?;
    }
    if state.reload_pending {
        reload_sshd(paths, sys).map_err(ApplyError::Reload)?;
        state.reload_pending = false;
        applied.reloaded = true;
    }
    if !applied.config_changed && (applied.krl_written || applied.trust_changed) {
        match sshd_test(paths, sys) {
            Ok(()) => state.sshd_ok = true,
            Err(why) => {
                state.sshd_ok = false;
                applied.warning = Some(format!(
                    "team files are up to date, but the sshd configuration is invalid: {why}"
                ));
            }
        }
    }
    if state.krl_version != bundle.krl_version || state.krl_applied_at.is_none() {
        state.krl_applied_at = Some(context.now);
    }
    state.config_version = bundle.config_version;
    state.krl_version = bundle.krl_version;
    Ok(applied)
}

/// True when sshd is pointed at team files that are not there — the state
/// in which it refuses logins. The daemon then asks for the full bundle
/// again whatever versions it holds.
pub fn needs_repair(paths: &Paths) -> bool {
    paths.dropin().exists() && !(paths.krl().is_file() && paths.user_ca().is_file())
}

// ───────────────────────── unenroll ─────────────────────────

/// Removes the drop-in and the team files, leaving a working sshd.
///
/// The drop-in goes first and sshd is reloaded before any file it names is
/// deleted: a running sshd whose `RevokedKeys` file vanishes refuses every
/// login. When sshd cannot be validated or reloaded the team files stay and
/// the error says what to do; `force` deletes them regardless.
pub fn remove_team_config(
    paths: &Paths,
    sys: &dyn System,
    host_cert_managed: bool,
    force: bool,
) -> Result<(), ApplyError> {
    let dropin_path = paths.dropin();
    let dropin_old = fsutil::read_opt(&dropin_path).map_err(io_at("cannot read", &dropin_path))?;
    let valid_before = sshd_test(paths, sys);
    if dropin_old.is_some() {
        fsutil::remove_opt(&dropin_path).map_err(io_at("cannot remove", &dropin_path))?;
    }
    let unsafe_to_delete = match (sshd_test(paths, sys), valid_before) {
        (Ok(()), _) => reload_sshd(paths, sys).err().map(|why| {
            ApplyError::Reload(format!(
                "{why}. The drop-in is removed and the configuration is valid, but the running \
                 sshd still uses the team files, so they were kept: reload sshd and run \
                 `jafari-team-agent unenroll` again"
            ))
        }),
        (Err(why), Ok(())) => {
            // Only the removal can have broken it: put the drop-in back.
            fsutil::restore(&dropin_path, dropin_old.as_deref(), MODE_PUBLIC_FILE)
                .map_err(io_at("ROLLBACK FAILED for", &dropin_path))?;
            return Err(ApplyError::Rejected(format!(
                "without the team drop-in: {why}"
            )));
        }
        (Err(why), Err(_)) => Some(ApplyError::SshdBroken(format!(
            "{why}. The drop-in is removed; the team files were kept because the running sshd \
             may still use them: fix the configuration, reload sshd and run \
             `jafari-team-agent unenroll` again"
        ))),
    };
    if let Some(error) = unsafe_to_delete
        && !force
    {
        return Err(error);
    }

    let principals = paths.principals_dir();
    if let Ok(entries) = fs::read_dir(&principals) {
        for entry in entries.flatten() {
            let file = entry.path();
            fsutil::remove_opt(&file).map_err(io_at("cannot remove", &file))?;
        }
    }
    let mut files = vec![paths.user_ca(), paths.krl()];
    if host_cert_managed {
        files.push(paths.host_cert());
    }
    for file in files {
        fsutil::remove_opt(&file).map_err(io_at("cannot remove", &file))?;
    }
    // Only empty directories go; anything an administrator put there stays.
    let _ = fs::remove_dir(&principals);
    let _ = fs::remove_dir(paths.team_dir());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::tests::Fixture;
    use crate::system::{CmdOutput, ScriptedSystem};
    use jafari_team_proto::OsUser;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Env {
        _dir: tempfile::TempDir,
        paths: Paths,
        fixture: Fixture,
        state: State,
    }

    fn env() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        let fixture = Fixture::new();
        fs::create_dir_all(paths.ssh_dir()).unwrap();
        fs::write(
            paths.sshd_config(),
            "# test\nInclude /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication no\n",
        )
        .unwrap();
        fs::write(paths.host_key_pub(), &fixture.host_key_pub).unwrap();
        fs::create_dir_all(paths.at("/run")).unwrap();
        fs::write(paths.at("/run/sshd.pid"), "4242\n").unwrap();
        Env {
            _dir: dir,
            paths,
            fixture,
            state: State::default(),
        }
    }

    /// sshd that accepts everything; no systemd, so reload is a SIGHUP.
    fn healthy() -> ScriptedSystem {
        ScriptedSystem::new(|program, args| match (program, args.first().copied()) {
            ("sshd", Some("-t")) => Ok(CmdOutput::ok("")),
            ("sshd", _) => Ok(CmdOutput::failed("not scripted")),
            ("kill", _) => Ok(CmdOutput::ok("")),
            _ => Err(io::Error::new(io::ErrorKind::NotFound, "not installed")),
        })
    }

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn first_apply_writes_everything_with_modes_and_reloads_once() {
        let mut e = env();
        let sys = healthy();
        let mut bundle = e.fixture.bundle(3, 5);
        bundle.host_certificate = Some(e.fixture.host_cert());
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap();
        assert!(applied.krl_written && applied.trust_changed && applied.config_changed);
        assert!(applied.reloaded);
        assert_eq!(applied.warning, None);

        let root = paths::text(e.paths.root());
        let dropin = read(&e.paths.dropin());
        assert!(dropin.contains(&format!(
            "TrustedUserCAKeys {root}/etc/ssh/jafari-team/user_ca.pub\n"
        )));
        assert!(dropin.contains(&format!(
            "AuthorizedPrincipalsFile {root}/etc/ssh/jafari-team/principals/%u\n"
        )));
        assert!(dropin.contains(&format!(
            "RevokedKeys {root}/etc/ssh/jafari-team/revoked.krl\n"
        )));
        assert!(dropin.contains(&format!(
            "HostCertificate {root}/etc/ssh/ssh_host_ed25519_key-cert.pub\n"
        )));
        assert!(read(&e.paths.user_ca()).contains("ssh-ed25519 "));
        assert!(
            read(&e.paths.principals_dir().join("deploy")).ends_with("env-prod\ngrp-billing\n")
        );
        assert!(read(&e.paths.principals_dir().join("intern")).ends_with("env-dev\n"));
        assert!(read(&e.paths.host_cert()).starts_with("ssh-ed25519-cert-v01@openssh.com "));
        assert_eq!(
            crate::krl::check(&fs::read(e.paths.krl()).unwrap())
                .unwrap()
                .version,
            5
        );
        for file in [
            e.paths.dropin(),
            e.paths.user_ca(),
            e.paths.krl(),
            e.paths.host_cert(),
            e.paths.principals_dir().join("deploy"),
        ] {
            assert_eq!(mode(&file), 0o644, "{}", file.display());
        }
        assert_eq!(mode(&e.paths.team_dir()), 0o755);
        assert_eq!(mode(&e.paths.principals_dir()), 0o755);

        assert_eq!((e.state.config_version, e.state.krl_version), (3, 5));
        assert!(e.state.sshd_ok && !e.state.reload_pending && e.state.host_cert_managed);
        // Checked before and after the change, with the test root's config.
        let config = paths::text(&e.paths.sshd_config());
        assert_eq!(sys.count(&format!("sshd -t -f {config}")), 2);
        assert_eq!(sys.count("kill -HUP 4242"), 1);
    }

    #[test]
    fn the_revocation_list_exists_before_the_drop_in_names_it() {
        let mut e = env();
        let paths = e.paths.clone();
        let seen_missing = Arc::new(AtomicBool::new(false));
        let flag = seen_missing.clone();
        let sys = ScriptedSystem::new(move |program, _| {
            if paths.dropin().exists() && !paths.krl().is_file() {
                flag.store(true, Ordering::SeqCst);
            }
            match program {
                "sshd" | "kill" => Ok(CmdOutput::ok("")),
                _ => Err(io::Error::other("not installed")),
            }
        });
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        assert!(!seen_missing.load(Ordering::SeqCst));
        assert!(!needs_repair(&e.paths));
        fs::remove_file(e.paths.krl()).unwrap();
        assert!(needs_repair(&e.paths));
    }

    #[test]
    fn identical_bundle_changes_nothing_and_does_not_reload() {
        let mut e = env();
        let sys = healthy();
        let bundle = e.fixture.bundle(1, 1);
        apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap();
        let before = sys.calls().len();
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap();
        assert!(!applied.changed() && !applied.reloaded);
        assert_eq!(sys.calls().len(), before);
    }

    #[test]
    fn krl_and_principals_change_without_reload_and_stale_users_are_removed() {
        let mut e = env();
        let sys = healthy();
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        fs::write(e.paths.principals_dir().join(".x.jta-tmp.1.1"), "left over").unwrap();

        let mut next = e.fixture.bundle(2, 2);
        next.krl = e.fixture.krl(2, &[1001]);
        next.os_users = vec![OsUser {
            user: "deploy".into(),
            principals: vec!["env-staging".into()],
        }];
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &next).unwrap();
        assert!(applied.krl_written && applied.trust_changed);
        assert!(!applied.config_changed && !applied.reloaded);
        assert_eq!(sys.count("kill"), 1, "only the first apply reloads");
        assert!(read(&e.paths.principals_dir().join("deploy")).ends_with("env-staging\n"));
        let left: Vec<_> = fs::read_dir(e.paths.principals_dir())
            .unwrap()
            .map(|d| d.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(left, ["deploy"]);
        assert_eq!((e.state.config_version, e.state.krl_version), (2, 2));
    }

    #[test]
    fn rejected_configuration_is_rolled_back() {
        let mut e = env();
        // sshd dislikes the host certificate directive.
        let dropin = e.paths.dropin();
        let sys = ScriptedSystem::new(move |program, args| {
            match (program, args.first().copied()) {
                ("sshd", Some("-t")) => {
                    if fs::read_to_string(&dropin).is_ok_and(|t| t.contains("HostCertificate")) {
                        Ok(CmdOutput::failed(
                            "/etc/ssh/sshd_config.d/50-jafari-team.conf line 6: bad host certificate",
                        ))
                    } else {
                        Ok(CmdOutput::ok(""))
                    }
                }
                ("kill", _) => Ok(CmdOutput::ok("")),
                _ => Err(io::Error::other("not installed")),
            }
        });
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        let dropin_before = read(&e.paths.dropin());

        let mut next = e.fixture.bundle(2, 2);
        next.krl = e.fixture.krl(2, &[7]);
        next.host_certificate = Some(e.fixture.host_cert());
        let error = apply_bundle(&e.paths, &sys, &mut e.state, &next).unwrap_err();
        assert!(matches!(error, ApplyError::Rejected(_)), "{error}");
        assert!(error.to_string().contains("bad host certificate"));
        assert_eq!(read(&e.paths.dropin()), dropin_before);
        assert!(!e.paths.host_cert().exists());
        assert!(e.state.sshd_ok, "the restored configuration is valid");
        assert!(!e.state.reload_pending && !e.state.host_cert_managed);
        assert_eq!(sys.count("kill"), 1, "no reload after a rollback");
        // The configuration version stays; the revocation was not held back.
        assert_eq!((e.state.config_version, e.state.krl_version), (1, 2));
        assert_eq!(
            crate::krl::check(&fs::read(e.paths.krl()).unwrap())
                .unwrap()
                .version,
            2
        );
    }

    #[test]
    fn first_setup_rejected_leaves_no_drop_in() {
        let mut e = env();
        let dropin = e.paths.dropin();
        let sys = ScriptedSystem::new(move |program, _| match program {
            "sshd" if dropin.exists() => Ok(CmdOutput::failed("Unsupported option RevokedKeys")),
            "sshd" => Ok(CmdOutput::ok("")),
            _ => Err(io::Error::other("not installed")),
        });
        let error =
            apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap_err();
        assert!(matches!(error, ApplyError::Rejected(_)));
        assert!(!e.paths.dropin().exists());
        assert_eq!((e.state.config_version, e.state.krl_version), (0, 0));
        assert!(e.state.sshd_ok);
    }

    #[test]
    fn a_configuration_broken_by_someone_else_is_not_touched() {
        let mut e = env();
        let sys = ScriptedSystem::new(|program, _| match program {
            "sshd" => Ok(CmdOutput::failed("/etc/ssh/sshd_config line 3: Bad option")),
            _ => Err(io::Error::other("not installed")),
        });
        let error =
            apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap_err();
        assert!(matches!(error, ApplyError::SshdBroken(_)), "{error}");
        assert!(!e.paths.dropin().exists());
        assert!(!e.state.sshd_ok);
        assert_eq!(sys.count("sshd -t"), 1);
    }

    #[test]
    fn a_broken_sshd_config_does_not_hold_back_a_revocation() {
        let mut e = env();
        let broken = Arc::new(AtomicBool::new(false));
        let flag = broken.clone();
        let sys = ScriptedSystem::new(move |program, _| match program {
            "sshd" if flag.load(Ordering::SeqCst) => Ok(CmdOutput::failed("line 9: Bad option")),
            "sshd" | "kill" => Ok(CmdOutput::ok("")),
            _ => Err(io::Error::other("not installed")),
        });
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        broken.store(true, Ordering::SeqCst);
        let mut next = e.fixture.bundle(1, 2);
        next.krl = e.fixture.krl(2, &[1001]);
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &next).unwrap();
        assert!(applied.krl_written);
        assert!(applied.warning.unwrap().contains("Bad option"));
        assert_eq!(e.state.krl_version, 2);
        assert!(!e.state.sshd_ok);
    }

    #[test]
    fn never_lowers_the_revocation_list() {
        let mut e = env();
        let sys = healthy();
        let mut current = e.fixture.bundle(2, 9);
        current.krl = e.fixture.krl(9, &[1001, 1002]);
        apply_bundle(&e.paths, &sys, &mut e.state, &current).unwrap();
        let on_disk = fs::read(e.paths.krl()).unwrap();

        let older = e.fixture.bundle(3, 8);
        let error = apply_bundle(&e.paths, &sys, &mut e.state, &older).unwrap_err();
        assert!(matches!(error, ApplyError::Stale(_)), "{error}");
        assert_eq!(fs::read(e.paths.krl()).unwrap(), on_disk);
        assert_eq!((e.state.config_version, e.state.krl_version), (2, 9));

        // An older configuration is refused too, but its newer KRL is taken.
        let mut mixed = e.fixture.bundle(1, 10);
        mixed.krl = e.fixture.krl(10, &[1001, 1002, 1003]);
        mixed.os_users.clear();
        let error = apply_bundle(&e.paths, &sys, &mut e.state, &mixed).unwrap_err();
        assert!(matches!(error, ApplyError::Stale(_)));
        assert_eq!((e.state.config_version, e.state.krl_version), (2, 10));
        assert!(e.paths.principals_dir().join("deploy").exists());
    }

    #[test]
    fn an_invalid_bundle_still_delivers_its_revocation_list() {
        let mut e = env();
        let sys = healthy();
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        let mut bad = e.fixture.bundle(2, 2);
        bad.krl = e.fixture.krl(2, &[5]);
        bad.os_users[0].user = "../../x".into();
        let error = apply_bundle(&e.paths, &sys, &mut e.state, &bad).unwrap_err();
        assert!(matches!(error, ApplyError::Invalid(_)));
        assert_eq!((e.state.config_version, e.state.krl_version), (1, 2));
        // A broken KRL changes nothing at all.
        let mut worse = e.fixture.bundle(3, 3);
        worse.krl = "AAAA".into();
        let before = fs::read(e.paths.krl()).unwrap();
        assert!(apply_bundle(&e.paths, &sys, &mut e.state, &worse).is_err());
        assert_eq!(fs::read(e.paths.krl()).unwrap(), before);
        assert_eq!(e.state.krl_version, 2);
    }

    #[test]
    fn missing_include_is_reported_and_nothing_is_written() {
        let mut e = env();
        let sys = healthy();
        for config in [
            "PasswordAuthentication no\n",
            "#Include /etc/ssh/sshd_config.d/*.conf\n",
            "Match User git\n  Include /etc/ssh/sshd_config.d/*.conf\n",
            "Include /etc/ssh/other.d/*.conf\n",
        ] {
            fs::write(e.paths.sshd_config(), config).unwrap();
            let error =
                apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap_err();
            assert!(matches!(error, ApplyError::NotIncluded(_)), "{config}");
            assert!(
                error
                    .to_string()
                    .contains("Include /etc/ssh/sshd_config.d/*.conf")
            );
            assert!(!e.paths.team_dir().exists());
        }
        assert!(sys.calls().is_empty());
        for config in [
            "include sshd_config.d/*.conf\n",
            "Include=\"/etc/ssh/sshd_config.d/*.conf\"\n",
            "Include /etc/ssh/a.conf /etc/ssh/sshd_config.d/50-*.conf # team\n",
            &format!("Include {}/*.conf\n", e.paths.dropin_dir().display()),
        ] {
            fs::write(e.paths.sshd_config(), config).unwrap();
            assert_eq!(check_include(&e.paths), Ok(()), "{config}");
        }
    }

    #[test]
    fn glob_matching() {
        assert!(glob_match(
            "/etc/ssh/sshd_config.d/*.conf",
            "/etc/ssh/sshd_config.d/50-x.conf"
        ));
        assert!(!glob_match(
            "/etc/ssh/*.conf",
            "/etc/ssh/sshd_config.d/50-x.conf"
        ));
        assert!(glob_match("/a/5?-*.conf", "/a/50-x.conf"));
        assert!(!glob_match("/a/*.conf", "/a/x.conf.bak"));
        assert!(glob_match("/a/x", "/a/x"));
    }

    #[test]
    fn a_setting_overridden_elsewhere_is_rejected_and_rolled_back() {
        let mut e = env();
        let sys = ScriptedSystem::new(|program, args| match (program, args.first().copied()) {
            ("sshd", Some("-T")) => Ok(CmdOutput::ok(
                "port 22\nrevokedkeys /etc/ssh/old-revoked\npermitrootlogin no\n",
            )),
            ("sshd", _) => Ok(CmdOutput::ok("")),
            _ => Err(io::Error::other("not installed")),
        });
        let error =
            apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("revokedkeys /etc/ssh/old-revoked"),
            "{error}"
        );
        assert!(!e.paths.dropin().exists());
    }

    #[test]
    fn a_failed_reload_is_retried_on_the_next_apply() {
        let mut e = env();
        let reload_works = Arc::new(AtomicBool::new(false));
        let flag = reload_works.clone();
        let sys = ScriptedSystem::new(move |program, args| match (program, args) {
            ("sshd", _) => Ok(CmdOutput::ok("")),
            ("systemctl", ["is-active", "--quiet", "ssh.service"]) => Ok(CmdOutput::ok("")),
            ("systemctl", ["reload", "ssh.service"]) if flag.load(Ordering::SeqCst) => {
                Ok(CmdOutput::ok(""))
            }
            ("systemctl", _) => Ok(CmdOutput::failed("Job for ssh.service failed")),
            _ => Err(io::Error::other("not installed")),
        });
        let bundle = e.fixture.bundle(1, 1);
        let error = apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap_err();
        assert!(matches!(error, ApplyError::Reload(_)), "{error}");
        assert!(e.state.reload_pending);
        assert_eq!((e.state.config_version, e.state.krl_version), (0, 0));
        assert!(State::load(&e.paths).unwrap().unwrap().reload_pending);

        reload_works.store(true, Ordering::SeqCst);
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap();
        assert!(applied.reloaded && !applied.config_changed);
        assert!(!e.state.reload_pending);
        assert_eq!((e.state.config_version, e.state.krl_version), (1, 1));
        assert_eq!(
            sys.count("kill"),
            0,
            "systemd is used when the unit is active"
        );
    }

    #[test]
    fn reload_picks_the_unit_then_the_pid_file_then_socket_activation() {
        let e = env();
        let rhel = ScriptedSystem::new(|_, args| match args {
            ["is-active", "--quiet", "sshd.service"] | ["reload", "sshd.service"] => {
                Ok(CmdOutput::ok(""))
            }
            _ => Ok(CmdOutput::failed("inactive")),
        });
        reload_sshd(&e.paths, &rhel).unwrap();
        assert_eq!(rhel.count("systemctl reload sshd.service"), 1);

        fs::remove_file(e.paths.at("/run/sshd.pid")).unwrap();
        let socket = ScriptedSystem::new(|_, args| match args {
            ["is-active", "--quiet", "ssh.socket"] => Ok(CmdOutput::ok("")),
            _ => Ok(CmdOutput::failed("inactive")),
        });
        reload_sshd(&e.paths, &socket).unwrap();
        assert_eq!(socket.count("systemctl reload"), 0);

        let nothing = ScriptedSystem::new(|_, _| Ok(CmdOutput::failed("inactive")));
        assert!(reload_sshd(&e.paths, &nothing).is_err());

        // A pid file naming a process that is not sshd is ignored.
        fs::write(e.paths.at("/run/sshd.pid"), "77\n").unwrap();
        fs::create_dir_all(e.paths.at("/proc/77")).unwrap();
        fs::write(e.paths.at("/proc/77/comm"), "nginx\n").unwrap();
        assert!(reload_sshd(&e.paths, &nothing).is_err());
        assert_eq!(nothing.count("kill"), 0);
    }

    #[test]
    fn a_host_certificate_the_agent_wrote_is_removed_when_the_bundle_drops_it() {
        let mut e = env();
        let sys = healthy();
        let mut with_cert = e.fixture.bundle(1, 1);
        with_cert.host_certificate = Some(e.fixture.host_cert());
        apply_bundle(&e.paths, &sys, &mut e.state, &with_cert).unwrap();
        let applied = apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(2, 1)).unwrap();
        assert!(applied.config_changed && applied.reloaded);
        assert!(!e.paths.host_cert().exists());
        assert!(!read(&e.paths.dropin()).contains("HostCertificate"));
        assert!(!e.state.host_cert_managed);
    }

    #[test]
    fn a_host_certificate_that_was_there_before_is_kept() {
        let mut e = env();
        let sys = healthy();
        fs::write(
            e.paths.host_cert(),
            "ssh-ed25519-cert-v01@openssh.com AAAA admin\n",
        )
        .unwrap();
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        assert!(e.paths.host_cert().exists());
        assert!(read(&e.paths.dropin()).contains("HostCertificate"));
        assert!(!e.state.host_cert_managed);
        remove_team_config(&e.paths, &sys, e.state.host_cert_managed, false).unwrap();
        assert!(e.paths.host_cert().exists());
    }

    #[test]
    fn unenroll_removes_the_drop_in_reloads_and_then_deletes_the_files() {
        let mut e = env();
        let paths = e.paths.clone();
        let krl_gone_before_reload = Arc::new(AtomicBool::new(false));
        let flag = krl_gone_before_reload.clone();
        let sys = ScriptedSystem::new(move |program, _| match program {
            "sshd" => Ok(CmdOutput::ok("")),
            "kill" => {
                if !paths.krl().exists() {
                    flag.store(true, Ordering::SeqCst);
                }
                Ok(CmdOutput::ok(""))
            }
            _ => Err(io::Error::other("not installed")),
        });
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.host_certificate = Some(e.fixture.host_cert());
        apply_bundle(&e.paths, &sys, &mut e.state, &bundle).unwrap();
        fs::write(e.paths.ssh_dir().join("ssh_config"), "untouched").unwrap();

        remove_team_config(&e.paths, &sys, e.state.host_cert_managed, false).unwrap();
        assert!(!krl_gone_before_reload.load(Ordering::SeqCst));
        assert!(!e.paths.dropin().exists());
        assert!(!e.paths.team_dir().exists());
        assert!(!e.paths.host_cert().exists());
        assert!(e.paths.sshd_config().exists() && e.paths.host_key_pub().exists());
        assert_eq!(read(&e.paths.ssh_dir().join("ssh_config")), "untouched");
        assert_eq!(sys.count("kill"), 2);
    }

    #[test]
    fn unenroll_keeps_the_team_files_while_sshd_cannot_be_reloaded() {
        let mut e = env();
        let sys = healthy();
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        let no_reload = ScriptedSystem::new(|program, _| match program {
            "sshd" => Ok(CmdOutput::ok("")),
            _ => Ok(CmdOutput::failed("nope")),
        });
        let error = remove_team_config(&e.paths, &no_reload, false, false).unwrap_err();
        assert!(matches!(error, ApplyError::Reload(_)), "{error}");
        assert!(!e.paths.dropin().exists());
        assert!(e.paths.krl().is_file() && e.paths.user_ca().is_file());
        // Forced: the files go anyway.
        remove_team_config(&e.paths, &no_reload, false, true).unwrap();
        assert!(!e.paths.team_dir().exists());
    }

    #[test]
    fn unenroll_restores_the_drop_in_when_its_removal_breaks_sshd() {
        let mut e = env();
        let sys = healthy();
        apply_bundle(&e.paths, &sys, &mut e.state, &e.fixture.bundle(1, 1)).unwrap();
        let dropin = e.paths.dropin();
        let fragile = ScriptedSystem::new(move |program, _| match program {
            "sshd" if dropin.exists() => Ok(CmdOutput::ok("")),
            "sshd" => Ok(CmdOutput::failed("no hostkeys available")),
            _ => Ok(CmdOutput::ok("")),
        });
        let error = remove_team_config(&e.paths, &fragile, false, false).unwrap_err();
        assert!(matches!(error, ApplyError::Rejected(_)), "{error}");
        assert!(e.paths.dropin().exists() && e.paths.krl().is_file());
    }

    // ── certificates-only enforcement ──

    /// An sshd that answers `-T` from the files, keeping the first value of
    /// a keyword like the real one, and fails `-t` while the drop-in holds
    /// `reject` (when given).
    fn emulated(paths: &Paths, reject: Option<&'static str>) -> ScriptedSystem {
        let paths = paths.clone();
        ScriptedSystem::new(move |program, args| {
            let mut lines = Vec::new();
            for line in fs::read_to_string(paths.sshd_config()).unwrap().lines() {
                if line.starts_with("Include") {
                    let mut files: Vec<_> = fs::read_dir(paths.dropin_dir())
                        .map(|d| d.flatten().map(|e| e.path()).collect())
                        .unwrap_or_default();
                    files.sort();
                    for file in files
                        .iter()
                        .filter(|f| f.extension().is_some_and(|x| x == "conf"))
                    {
                        lines.extend(fs::read_to_string(file).unwrap().lines().map(str::to_owned));
                    }
                } else {
                    lines.push(line.to_owned());
                }
            }
            match (program, args.first().copied()) {
                ("sshd", Some("-t")) => match reject {
                    Some(bad) if lines.iter().any(|l| l.contains(bad)) => Ok(CmdOutput::failed(
                        &format!("line 9: Bad configuration option: {bad}"),
                    )),
                    _ => Ok(CmdOutput::ok("")),
                },
                ("sshd", Some("-T")) => {
                    let mut seen = BTreeSet::new();
                    let mut out = String::new();
                    let defaults = [
                        "pubkeyauthentication yes",
                        "passwordauthentication yes",
                        "kbdinteractiveauthentication no",
                        "authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2",
                    ];
                    for line in lines.iter().map(String::as_str).chain(defaults) {
                        if let Some((keyword, args)) = config_line(line)
                            && seen.insert(keyword.clone())
                        {
                            out.push_str(&format!("{keyword} {}\n", args.join(" ")));
                        }
                    }
                    Ok(CmdOutput::ok(&out))
                }
                ("kill", _) => Ok(CmdOutput::ok("")),
                _ => Err(io::Error::other("not installed")),
            }
        })
    }

    fn enforced(e: &Env) -> bool {
        read(&e.paths.dropin()).contains("AuthorizedKeysFile none\n")
    }

    fn context(now: i64, cert_login_at: Option<i64>) -> enforce::Context {
        enforce::Context {
            now,
            cert_login_at,
            assume_cert_login_works: false,
        }
    }

    /// The environment's sshd_config without its own PasswordAuthentication.
    fn plain_config(e: &Env) {
        fs::write(
            e.paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\n",
        )
        .unwrap();
    }

    #[test]
    fn enforcement_waits_for_a_certificate_login_then_switches_on_and_off() {
        let mut e = env();
        plain_config(&e);
        let sys = emulated(&e.paths, None);
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.enforce_certificates_only = true;

        // First apply: trust is new, nothing proves certificate login works.
        let applied =
            apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context(1_000, None))
                .unwrap();
        assert!(applied.config_changed && applied.reloaded);
        assert!(!enforced(&e));
        assert!(e.state.enforce_wanted && !e.state.enforcing);
        assert!(
            e.state
                .enforce_note
                .starts_with("pending: no login with a team certificate")
        );
        assert_eq!(e.state.trust_changed_at, Some(1_000));
        assert!(enforce::describe(&e.state).starts_with("pending: "));
        // A login from before the trust files changed does not count.
        apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &bundle,
            &context(1_010, Some(999)),
        )
        .unwrap();
        assert!(!enforced(&e) && !e.state.enforcing);
        assert_eq!(sys.count("kill -HUP"), 1, "nothing changed, no reload");

        // A certificate login was seen: on, checked by sshd, reloaded.
        let applied = apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &bundle,
            &context(1_020, Some(1_015)),
        )
        .unwrap();
        assert!(applied.config_changed && applied.reloaded);
        let dropin = read(&e.paths.dropin());
        for line in [
            "PubkeyAuthentication yes\n",
            "PasswordAuthentication no\n",
            "KbdInteractiveAuthentication no\n",
            "AuthorizedKeysFile none\n",
            "TrustedUserCAKeys ",
        ] {
            assert!(dropin.contains(line), "{line}");
        }
        assert!(e.state.enforcing && e.state.sshd_ok);
        assert_eq!(e.state.enforce_note, "");
        assert_eq!(enforce::describe(&e.state), "on");

        // It stays on without new evidence, even when principals change.
        let mut next = bundle.clone();
        next.config_version = 2;
        next.os_users.push(OsUser {
            user: "ops".into(),
            principals: vec!["env-prod".into()],
        });
        let applied =
            apply_bundle_with(&e.paths, &sys, &mut e.state, &next, &context(1_100, None)).unwrap();
        assert!(applied.trust_changed && !applied.config_changed);
        assert!(enforced(&e) && e.state.enforcing);
        assert_eq!(e.state.trust_changed_at, Some(1_100));

        // Switched off by the Team Server: the previous behaviour is back.
        next.config_version = 3;
        next.enforce_certificates_only = false;
        let applied =
            apply_bundle_with(&e.paths, &sys, &mut e.state, &next, &context(1_200, None)).unwrap();
        assert!(applied.config_changed && applied.reloaded);
        assert!(!enforced(&e));
        assert!(!read(&e.paths.dropin()).contains("PasswordAuthentication"));
        assert!(!e.state.enforce_wanted && !e.state.enforcing);
        assert_eq!(enforce::describe(&e.state), "off");
        // And on again needs evidence newer than the last trust change.
        next.config_version = 4;
        next.enforce_certificates_only = true;
        apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &next,
            &context(1_300, Some(1_015)),
        )
        .unwrap();
        assert!(!enforced(&e));
    }

    #[test]
    fn the_administrator_can_vouch_for_certificate_login() {
        let mut e = env();
        plain_config(&e);
        let sys = emulated(&e.paths, None);
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.enforce_certificates_only = true;
        let context = enforce::Context {
            now: 1_000,
            cert_login_at: None,
            assume_cert_login_works: true,
        };
        apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context).unwrap();
        assert!(enforced(&e) && e.state.enforcing);
        // The plain entry point never vouches and never has evidence.
        let mut other = env();
        plain_config(&other);
        let sys = emulated(&other.paths, None);
        apply_bundle(&other.paths, &sys, &mut other.state, &bundle).unwrap();
        assert!(!enforced(&other) && !other.state.enforcing);
    }

    #[test]
    fn a_conflicting_earlier_setting_is_reported_and_enforcement_is_not_claimed() {
        let mut e = env();
        // The main file sets PasswordAuthentication after the Include: no
        // conflict. A drop-in that sorts first is one.
        fs::write(
            e.paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n",
        )
        .unwrap();
        fs::create_dir_all(e.paths.dropin_dir()).unwrap();
        let cloud = e.paths.dropin_dir().join("50-cloud-init.conf");
        fs::write(&cloud, "PasswordAuthentication yes\n").unwrap();
        let sys = emulated(&e.paths, None);
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.enforce_certificates_only = true;
        let applied =
            apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context(1_000, None))
                .unwrap();
        assert!(applied.reloaded);

        let applied = apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &bundle,
            &context(1_020, Some(1_010)),
        )
        .unwrap();
        // The rest of the bundle is in effect, without the enforcement lines.
        assert!(!enforced(&e));
        assert!(!applied.config_changed && !applied.reloaded);
        assert!(e.state.enforce_wanted && !e.state.enforcing && e.state.sshd_ok);
        let note = e.state.enforce_note.clone();
        assert!(
            note.starts_with("not in effect: sshd uses `passwordauthentication yes`"),
            "{note}"
        );
        assert!(note.contains("50-cloud-init.conf line 1"), "{note}");
        assert_eq!(e.state.enforce_retry_at, Some(1_320));
        let tests_before = sys.count("sshd -T");

        // Not tried again before the retry time …
        apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &bundle,
            &context(1_100, Some(1_010)),
        )
        .unwrap();
        assert_eq!(sys.count("sshd -T"), tests_before);
        assert_eq!(e.state.enforce_note, note);
        // … and after it, once the administrator removed the line, it works.
        fs::remove_file(&cloud).unwrap();
        apply_bundle_with(
            &e.paths,
            &sys,
            &mut e.state,
            &bundle,
            &context(1_400, Some(1_010)),
        )
        .unwrap();
        assert!(enforced(&e) && e.state.enforcing);
        assert_eq!(e.state.enforce_note, "");
        assert_eq!(e.state.enforce_retry_at, None);

        // The line comes back later: enforcement is no longer claimed, and
        // the lines that would only pretend are taken out again.
        fs::write(&cloud, "AuthorizedKeysFile .ssh/authorized_keys\n").unwrap();
        apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context(1_500, None)).unwrap();
        assert!(!enforced(&e) && !e.state.enforcing);
        assert!(
            e.state
                .enforce_note
                .contains("`authorizedkeysfile .ssh/authorized_keys`")
        );
    }

    #[test]
    fn settings_sshd_rejects_are_rolled_back_and_the_bundle_still_applies() {
        let mut e = env();
        plain_config(&e);
        // An sshd that does not know one of the keywords.
        let sys = emulated(&e.paths, Some("KbdInteractiveAuthentication"));
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.enforce_certificates_only = true;
        bundle.host_certificate = Some(e.fixture.host_cert());
        let context = enforce::Context {
            now: 1_000,
            cert_login_at: None,
            assume_cert_login_works: true,
        };
        let applied = apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context).unwrap();
        // Trust, revocation list and host certificate are in effect.
        assert!(applied.config_changed && applied.reloaded && e.state.sshd_ok);
        assert!(read(&e.paths.dropin()).contains("HostCertificate "));
        assert!(e.paths.host_cert().exists() && e.state.host_cert_managed);
        assert!(!enforced(&e) && !e.state.enforcing);
        assert!(
            e.state
                .enforce_note
                .starts_with("not in effect: sshd -t: line 9: Bad configuration"),
            "{}",
            e.state.enforce_note
        );
        assert_eq!((e.state.config_version, e.state.krl_version), (1, 1));
        assert_eq!(sys.count("kill -HUP"), 1);
    }

    #[test]
    fn match_blocks_are_reported_as_exceptions_of_enforcement_that_is_on() {
        let mut e = env();
        fs::write(
            e.paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\nMatch User breakglass\n  PasswordAuthentication yes\n",
        )
        .unwrap();
        let sys = emulated(&e.paths, None);
        let mut bundle = e.fixture.bundle(1, 1);
        bundle.enforce_certificates_only = true;
        let context = enforce::Context {
            now: 1_000,
            cert_login_at: None,
            assume_cert_login_works: true,
        };
        apply_bundle_with(&e.paths, &sys, &mut e.state, &bundle, &context).unwrap();
        assert!(enforced(&e) && e.state.enforcing);
        assert!(
            e.state
                .enforce_note
                .contains("line 3 sets `passwordauthentication yes` inside a Match block"),
            "{}",
            e.state.enforce_note
        );
        assert!(enforce::describe(&e.state).starts_with("on, with exceptions: "));
    }
}
