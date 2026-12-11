//! «Подготовить сервер» (phase 3, D-20): an owner or administrator makes a
//! server **without the agent** accept team certificates, over an SSH
//! session they already have to it (a personal profile).
//!
//! Two steps, like every dangerous server tool:
//!
//! 1. [`Core::team_prepare_plan`] looks at the server (OpenSSH version, the
//!    `Include` of `sshd_config.d`, the ed25519 host key, what is already
//!    there), asks the Team Server for the public material (user CAs, the
//!    principals files, the KRL) and returns the exact files and steps, with
//!    everything that stands in the way (`blockers`). Nothing changes.
//! 2. [`Core::team_prepare_apply`] has the host key signed, then makes a
//!    **safe change** exactly like the firewall manager
//!    ([`crate::remote::firewall`]): in one root script the current files are
//!    saved, a watchdog is armed (a systemd timer, else a detached `sleep`),
//!    the new files are installed, `sshd -t` validates them and sshd is
//!    reloaded; a failure restores the saved files at once. Then a **second
//!    connection** logs in with the team certificate (the host certificate
//!    checked against the space's host CA, no trust on first use). Only when
//!    that login works is the change confirmed; otherwise it is rolled back —
//!    by this program, or by the watchdog when the connection is gone.
//!
//! Only public material travels: CA public keys, principals, the KRL, the
//! host certificate. It goes on stdin (never in the command line); the sudo
//! password, if any, goes the usual way ([`crate::remote::stdin`]).

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde::Serialize;
use ts_rs::TS;

use super::proto::gateway::ServerAccess;
use super::proto::phase3_client::ServerPreparation;
use crate::events::CoreEvent;
use crate::remote::firewall::{check_token, new_token};
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script};
use crate::remote::sudo_choice::SudoChoice;
use crate::remote::{RunOptions, StdinInput};
use crate::session::SessionKind;
use crate::{Core, CoreError, CoreResult};

pub static TEAM_PREPARE_PROBE: CommandDef =
    CommandDef::read("team.prepare.probe", "Проверка сервера перед подготовкой")
        .with_timeout(Duration::from_secs(20))
        .with_limit(64 * 1024);
pub static TEAM_PREPARE_APPLY: CommandDef = CommandDef::action(
    "team.prepare.apply",
    "Подготовка сервера к доступу команды (с автоматическим откатом)",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(90))
.with_limit(256 * 1024);
pub static TEAM_PREPARE_CONFIRM: CommandDef = CommandDef::action(
    "team.prepare.confirm",
    "Подтверждение подготовки сервера",
    Danger::Safe,
)
.with_timeout(Duration::from_secs(60))
.with_limit(64 * 1024);
pub static TEAM_PREPARE_ROLLBACK: CommandDef = CommandDef::action(
    "team.prepare.rollback",
    "Откат подготовки сервера",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(60))
.with_limit(64 * 1024);

/// Where the team files live on a server (the same paths the agent uses).
pub const TEAM_DIR: &str = "/etc/ssh/jafari-team";
pub const DROPIN_PATH: &str = "/etc/ssh/sshd_config.d/50-jafari-team.conf";
pub const HOST_CERT_PATH: &str = "/etc/ssh/ssh_host_ed25519_key-cert.pub";
/// Where a safe change keeps its saved files on the server (root only).
pub const STATE_DIR: &str = "/var/tmp/jafari-team-prep";
/// Seconds until the watchdog restores the saved files unless the test
/// login worked and the change was confirmed.
pub const ROLLBACK_SECS: u32 = 180;
/// The oldest OpenSSH with `Include` in `sshd_config` (8.2).
const MIN_OPENSSH: (u32, u32) = (8, 2);

const DROPIN: &str = "# Managed by Jafari Terminal (team access without the agent).\n\
# Written by \"Prepare server\"; run it again to renew the host certificate.\n\
TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub\n\
AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u\n\
RevokedKeys /etc/ssh/jafari-team/revoked.krl\n\
HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub\n";

// ---- types for the UI -----------------------------------------------------------

/// One file «Подготовить сервер» writes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamPrepareFile {
    pub path: String,
    /// Octal, e.g. `0644`.
    pub mode: String,
    /// The text of the file; for a binary file or one made at apply time
    /// (the KRL, the host certificate) a one-line description.
    pub content: String,
    /// `content` is a description, not the file's text.
    pub described: bool,
}

/// Something in the way (`blockers`) or worth knowing (`warnings`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamPrepareIssue {
    /// `openssh_too_old`, `openssh_unknown`, `no_sshd`, `no_include`,
    /// `no_dropin_dir`, `no_host_key`, `agent_present`, `missing_tool`,
    /// `no_access`, `no_principals`; warnings: `address_differs`,
    /// `already_prepared`, `gateway_only`.
    pub code: String,
    pub message: String,
}

/// What `team_prepare_plan` found and what `team_prepare_apply` will do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamPreparePlan {
    pub session_id: String,
    pub server_id: String,
    pub server_name: String,
    /// The catalog address (`host:port`): what the host certificate is
    /// issued for and where the test login goes.
    pub address: String,
    pub access: ServerAccess,
    /// E.g. `OpenSSH_9.6`; empty when it could not be read.
    pub openssh_version: String,
    /// `SHA256:…` of the server's ed25519 host key; empty when missing.
    pub host_key_fingerprint: String,
    /// The team files are already there: this run renews them.
    pub already_prepared: bool,
    pub files: Vec<TeamPrepareFile>,
    /// The steps, in order, as shell-like lines.
    pub commands: Vec<String>,
    /// The OS user of the test login; `null` when there is none (a blocker).
    pub verify_os_user: Option<String>,
    /// The saved files come back by themselves after this many seconds
    /// unless the test login worked.
    pub rollback_secs: u32,
    pub warnings: Vec<TeamPrepareIssue>,
    /// Not empty: `team_prepare_apply` refuses (`team.prepare_blocked`).
    pub blockers: Vec<TeamPrepareIssue>,
}

/// A prepared server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamPrepareOutcome {
    pub server_id: String,
    pub server_name: String,
    /// The OS user the test login used.
    pub verified_as: String,
    /// The gateway the test login went through; absent for a direct login.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verified_via_gateway: Option<String>,
    #[ts(type = "number")]
    pub host_certificate_serial: u64,
    /// Unix seconds: prepare the server again before this (30 days).
    #[ts(type = "number")]
    pub host_certificate_valid_before: i64,
    #[ts(type = "number")]
    pub krl_version: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamPrepareStep {
    /// Looking at the server and asking the Team Server.
    Check,
    /// Having the host key signed.
    Certificate,
    /// Saving the current files, writing the new ones, `sshd -t`, reload.
    Apply,
    /// The test login on a second connection.
    Verify,
    /// Keeping the change.
    Confirm,
    /// Restoring the saved files.
    Rollback,
    Done,
    Failed,
}

/// Payload of the `teamPrepareProgress` event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamPrepareProgress {
    pub session_id: String,
    pub server_id: String,
    pub step: TeamPrepareStep,
}

// ---- the probe ------------------------------------------------------------------

const PATH: &str = "PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH; export PATH;";

pub fn probe_script() -> Script {
    Script::new().raw(PATH).raw(
        r#"echo @version; V=$(sshd -V 2>&1 | grep -o "OpenSSH_[0-9][0-9.]*" | head -n 1); [ -n "$V" ] || V=$(ssh -V 2>&1 | grep -o "OpenSSH_[0-9][0-9.]*" | head -n 1); echo "$V"; echo @sshd; if command -v sshd >/dev/null 2>&1; then echo yes; else echo no; fi; echo @include; if grep -Eiq "^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?sshd_config\.d/\*\.conf" /etc/ssh/sshd_config 2>/dev/null; then echo yes; else echo no; fi; echo @dropindir; if [ -d /etc/ssh/sshd_config.d ]; then echo yes; else echo no; fi; echo @hostkey; head -n 1 /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null; echo @state; if [ -d /etc/ssh/jafari-team ]; then echo dir; fi; if [ -e /etc/ssh/sshd_config.d/50-jafari-team.conf ]; then echo conf; fi; if [ -e /etc/ssh/ssh_host_ed25519_key-cert.pub ]; then echo cert; fi; if [ -d /var/lib/jafari-team-agent ]; then echo agent; fi; echo @tools; for t in base64 install cp grep date; do command -v "$t" >/dev/null 2>&1 || echo "$t"; done; echo @end"#,
    )
}

/// What the probe saw.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Probe {
    pub version: String,
    pub sshd: bool,
    pub include: bool,
    pub dropin_dir: bool,
    /// `ssh-ed25519 AAAA…` (type and key only), or empty.
    pub host_key: String,
    pub has_dir: bool,
    pub has_conf: bool,
    pub has_cert: bool,
    pub agent: bool,
    pub missing_tools: Vec<String>,
    /// The output ended with `@end`.
    pub complete: bool,
}

fn sections(output: &str) -> std::collections::HashMap<&str, Vec<&str>> {
    let mut map: std::collections::HashMap<&str, Vec<&str>> = std::collections::HashMap::new();
    let mut current: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(name) = line.strip_prefix('@') {
            current = Some(name);
            map.entry(name).or_default();
        } else if let Some(name) = current {
            map.entry(name).or_default().push(line);
        }
    }
    map
}

pub fn parse_probe(stdout: &str) -> Probe {
    let s = sections(stdout);
    let first = |k: &str| {
        s.get(k)
            .and_then(|l| l.first())
            .map(|l| l.trim())
            .unwrap_or("")
    };
    let has = |v: &str| {
        s.get("state")
            .is_some_and(|l| l.iter().any(|x| x.trim() == v))
    };
    // Only the key type and the key: the comment is not ours to pass on.
    let host_key = {
        let mut words = first("hostkey").split_whitespace();
        match (words.next(), words.next()) {
            (Some("ssh-ed25519"), Some(key))
                if key.len() <= 200
                    && key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')) =>
            {
                format!("ssh-ed25519 {key}")
            }
            _ => String::new(),
        }
    };
    let version = first("version");
    Probe {
        version: if version.len() <= 40
            && version
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
        {
            version.to_owned()
        } else {
            String::new()
        },
        sshd: first("sshd") == "yes",
        include: first("include") == "yes",
        dropin_dir: first("dropindir") == "yes",
        host_key,
        has_dir: has("dir"),
        has_conf: has("conf"),
        has_cert: has("cert"),
        agent: has("agent"),
        missing_tools: s
            .get("tools")
            .map(|l| {
                l.iter()
                    .map(|t| t.trim())
                    .filter(|t| !t.is_empty() && t.len() <= 20)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        complete: s.contains_key("end"),
    }
}

/// `OpenSSH_9.6` → `(9, 6)`.
pub fn openssh_version(text: &str) -> Option<(u32, u32)> {
    let rest = text.strip_prefix("OpenSSH_")?;
    let mut parts = rest.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts
        .next()
        .map(|m| {
            m.chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>()
        })
        .and_then(|m| m.parse().ok())
        .unwrap_or(0);
    Some((major, minor))
}

// ---- the files ------------------------------------------------------------------

fn bad_material(what: &str) -> CoreError {
    CoreError::domain(
        "team.prepare_bad_material",
        format!("the Team Server sent {what} this program will not write to a server"),
    )
}

/// An OS user name that is safe as a file name.
fn check_os_user(user: &str) -> CoreResult<()> {
    let ok = !user.is_empty()
        && user.len() <= 32
        && !user.starts_with(['.', '-'])
        && user
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if ok {
        Ok(())
    } else {
        Err(bad_material("an OS user name"))
    }
}

/// One line of an OpenSSH file: printable ASCII, no line break.
fn check_line(line: &str, what: &str) -> CoreResult<()> {
    if line.is_empty() || line.len() > 4096 || !line.chars().all(|c| (' '..='~').contains(&c)) {
        return Err(bad_material(what));
    }
    Ok(())
}

/// The files of one preparation, checked. `host_certificate` is known only
/// at apply time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Material {
    user_cas: String,
    /// `(os user, file text)`, users with principals only.
    principals: Vec<(String, String)>,
    krl: Vec<u8>,
    dropin: String,
}

impl Material {
    pub fn of(prep: &ServerPreparation) -> CoreResult<Self> {
        if prep.user_cas.is_empty() {
            return Err(bad_material("no user CA"));
        }
        let mut user_cas = String::new();
        for ca in &prep.user_cas {
            let ca = ca.trim();
            check_line(ca, "a user CA key")?;
            if !ca.starts_with("ssh-") && !ca.starts_with("ecdsa-") && !ca.starts_with("sk-") {
                return Err(bad_material("a user CA key"));
            }
            user_cas.push_str(ca);
            user_cas.push('\n');
        }
        let mut principals = Vec::new();
        for u in &prep.principals {
            check_os_user(&u.user)?;
            if u.principals.is_empty() {
                continue;
            }
            let mut text = String::new();
            for p in &u.principals {
                check_line(p, "a principal")?;
                if p.contains(char::is_whitespace) || p.starts_with('#') {
                    return Err(bad_material("a principal"));
                }
                text.push_str(p);
                text.push('\n');
            }
            if principals.iter().any(|(user, _)| user == &u.user) {
                return Err(bad_material("an OS user twice"));
            }
            principals.push((u.user.clone(), text));
        }
        let krl = B64
            .decode(prep.krl.trim())
            .map_err(|_| bad_material("a revocation list"))?;
        if krl.is_empty() {
            // sshd refuses every key login when `RevokedKeys` is unreadable,
            // and an empty file is not a KRL the server ever sends.
            return Err(bad_material("an empty revocation list"));
        }
        Ok(Self {
            user_cas,
            principals,
            krl,
            dropin: DROPIN.to_owned(),
        })
    }

    /// The files as the plan shows them.
    pub fn files(&self, prep: &ServerPreparation) -> Vec<TeamPrepareFile> {
        let text = |path: String, content: &str| TeamPrepareFile {
            path,
            mode: "0644".into(),
            content: content.to_owned(),
            described: false,
        };
        let mut files = vec![text(format!("{TEAM_DIR}/user_ca.pub"), &self.user_cas)];
        for (user, body) in &self.principals {
            files.push(text(format!("{TEAM_DIR}/principals/{user}"), body));
        }
        files.push(TeamPrepareFile {
            path: format!("{TEAM_DIR}/revoked.krl"),
            mode: "0644".into(),
            content: format!(
                "OpenSSH KRL, version {}, {} bytes",
                prep.krl_version,
                self.krl.len()
            ),
            described: true,
        });
        files.push(TeamPrepareFile {
            path: HOST_CERT_PATH.into(),
            mode: "0644".into(),
            content: format!(
                "host certificate for {}, signed by the space's host CA when applying (30 days)",
                prep.host
            ),
            described: true,
        });
        files.push(text(DROPIN_PATH.into(), &self.dropin));
        files
    }

    /// The stdin of the apply script: `<kind> <name> <base64>` lines, `end`.
    pub fn payload(&self, host_certificate: &str) -> CoreResult<String> {
        let host_certificate = host_certificate.trim();
        check_line(host_certificate, "a host certificate")?;
        if !host_certificate.starts_with("ssh-ed25519-cert-v01@openssh.com ") {
            return Err(bad_material("a host certificate"));
        }
        let mut out = String::new();
        let mut line = |kind: &str, name: &str, bytes: &[u8]| {
            out.push_str(kind);
            out.push(' ');
            out.push_str(name);
            out.push(' ');
            out.push_str(&B64.encode(bytes));
            out.push('\n');
        };
        line("ca", "-", self.user_cas.as_bytes());
        line("krl", "-", &self.krl);
        line("cert", "-", format!("{host_certificate}\n").as_bytes());
        line("conf", "-", self.dropin.as_bytes());
        for (user, body) in &self.principals {
            line("pr", user, body.as_bytes());
        }
        out.push_str("end - -\n");
        Ok(out)
    }

    /// Test hook of the end-to-end suite, debug builds only: breaks one step
    /// so that the rollback can be exercised. The environment variable
    /// `JAFARI_TEAM_PREPARE_FAULT_FILE` names a file holding `config` — a
    /// directive sshd does not know (`sshd -t` fails, restored at once) — or
    /// `login` — a principal nobody has (the test login fails, rolled back
    /// after it).
    #[cfg(debug_assertions)]
    fn inject_fault(&mut self) {
        let fault = std::env::var_os("JAFARI_TEAM_PREPARE_FAULT_FILE")
            .and_then(|path| std::fs::read_to_string(path).ok())
            .unwrap_or_default();
        match fault.trim() {
            "config" => self.dropin.push_str("JafariTeamNoSuchOption yes\n"),
            "login" => {
                for (_, body) in &mut self.principals {
                    *body = "jafari-team-fault-no-such-principal\n".into();
                }
            }
            _ => {}
        }
    }
}

// ---- the safe change ------------------------------------------------------------

const RELOAD: &str = "if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then \
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || echo noreload; \
else P=$(cat /run/sshd.pid 2>/dev/null || cat /var/run/sshd.pid 2>/dev/null); \
if [ -n \"$P\" ]; then kill -HUP \"$P\" || echo noreload; else echo noreload; fi; fi;";

/// Positional layout: `$1` token, `$2` seconds until the watchdog.
pub fn apply_script(token: &str, seconds: u32) -> CoreResult<Script> {
    check_token(token)?;
    let pos = Cmd::new("set")
        .flag("--")
        .arg(token)?
        .arg(seconds.to_string())?;
    Ok(Script::new()
        .raw(PATH)
        .cmd(pos)
        .raw(
            "; T=$1; N=$2; S=/var/tmp/jafari-team-prep; D=/etc/ssh/jafari-team; \
C=/etc/ssh/sshd_config.d/50-jafari-team.conf; H=/etc/ssh/ssh_host_ed25519_key-cert.pub; B=\"$S/$T\"; \
[ \"$(id -u)\" = 0 ] || { echo @notroot; exit 0; }; \
umask 077; mkdir -p \"$S\" && chmod 700 \"$S\" || { echo @nodir; exit 0; }; \
find \"$S\" -mindepth 1 -maxdepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null; \
if [ -s \"$S/pending\" ]; then read -r PT PD < \"$S/pending\"; \
if [ \"$(date +%s)\" -le $((PD + 120)) ]; then echo @busy; exit 0; fi; fi; \
mkdir \"$B\" \"$B/new\" \"$B/new/principals\" || { echo @nodir; exit 0; }; \
OK=0; BAD=0; \
while IFS=\" \" read -r K P X; do case \"$K\" in \
ca) printf %s \"$X\" | base64 -d > \"$B/new/user_ca.pub\" || BAD=1;; \
krl) printf %s \"$X\" | base64 -d > \"$B/new/revoked.krl\" || BAD=1;; \
cert) printf %s \"$X\" | base64 -d > \"$B/new/hostcert\" || BAD=1;; \
conf) printf %s \"$X\" | base64 -d > \"$B/new/dropin\" || BAD=1;; \
pr) case \"$P\" in \"\"|.*|-*|*[!A-Za-z0-9._-]*) BAD=1;; \
*) printf %s \"$X\" | base64 -d > \"$B/new/principals/$P\" || BAD=1;; esac;; \
end) OK=1; break;; \
*) BAD=1;; esac; done; \
if [ \"$OK\" != 1 ] || [ \"$BAD\" != 0 ] || [ ! -s \"$B/new/user_ca.pub\" ] || [ ! -s \"$B/new/revoked.krl\" ] \
|| [ ! -s \"$B/new/hostcert\" ] || [ ! -s \"$B/new/dropin\" ]; then rm -rf \"$B\"; echo @badinput; exit 0; fi; ",
        )
        // Save what is there now and write the restore script.
        .raw(
            ": > \"$B/had\"; \
if [ -d \"$D\" ]; then cp -a \"$D\" \"$B/old-dir\" && echo dir >> \"$B/had\" || { rm -rf \"$B\"; echo @nosnapshot; exit 0; }; fi; \
if [ -e \"$C\" ]; then cp -p \"$C\" \"$B/old-conf\" && echo conf >> \"$B/had\" || { rm -rf \"$B\"; echo @nosnapshot; exit 0; }; fi; \
if [ -e \"$H\" ]; then cp -p \"$H\" \"$B/old-cert\" && echo cert >> \"$B/had\" || { rm -rf \"$B\"; echo @nosnapshot; exit 0; }; fi; \
printf '%s\\n' 'PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH; export PATH; S=/var/tmp/jafari-team-prep; T=$1; B=\"$S/$T\"; \
D=/etc/ssh/jafari-team; C=/etc/ssh/sshd_config.d/50-jafari-team.conf; H=/etc/ssh/ssh_host_ed25519_key-cert.pub; \
[ -e \"$B/had\" ] || exit 1; rm -rf \"$D\"; if grep -qx dir \"$B/had\"; then cp -a \"$B/old-dir\" \"$D\"; fi; \
if grep -qx conf \"$B/had\"; then cp -p \"$B/old-conf\" \"$C\"; else rm -f \"$C\"; fi; \
if grep -qx cert \"$B/had\"; then cp -p \"$B/old-cert\" \"$H\"; else rm -f \"$H\"; fi; \
if sshd -t; then echo restored; else echo restored-invalid; fi; ",
        )
        .raw(RELOAD)
        .raw("' > \"$B/restore\"; ")
        // The watchdog: whoever takes `$T.lock` first (it or the
        // confirmation) decides. Then the change itself.
        .raw(
            "printf '%s\\n' 'PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH; export PATH; S=/var/tmp/jafari-team-prep; T=$1; \
mkdir \"$S/$T.lock\" 2>/dev/null || exit 0; read -r PT PD < \"$S/pending\" 2>/dev/null; \
[ \"$PT\" = \"$T\" ] || exit 0; sh \"$S/$T/restore\" \"$T\" > \"$S/$T.log\" 2>&1; \
echo rolledback > \"$S/$T.result\"; rm -f \"$S/pending\"' > \"$B/guard\"; \
DL=$(( $(date +%s) + N )); echo \"$T $DL\" > \"$S/pending\"; \
if [ -d /run/systemd/system ] && command -v systemd-run >/dev/null 2>&1 \
&& systemd-run --quiet --unit=\"jafari-team-prep-$T\" --on-active=\"${N}s\" /bin/sh \"$B/guard\" \"$T\" >/dev/null 2>&1; \
then echo @watchdog; echo systemd; \
else if command -v setsid >/dev/null 2>&1; then W=setsid; else W=nohup; fi; \
$W sh -c 'sleep \"$1\"; sh \"$2\" \"$3\"' sh \"$N\" \"$B/guard\" \"$T\" </dev/null >/dev/null 2>&1 & \
echo @watchdog; echo sleep; fi; echo @output; F=0; \
( install -d -m 0755 \"$D\" \"$D/principals\" && install -m 0644 \"$B/new/user_ca.pub\" \"$D/user_ca.pub\" \
&& install -m 0644 \"$B/new/revoked.krl\" \"$D/revoked.krl\" && rm -f \"$D/principals/\"* \
&& for f in \"$B/new/principals/\"*; do [ -e \"$f\" ] || continue; install -m 0644 \"$f\" \"$D/principals/\" || exit 1; done \
&& install -m 0644 \"$B/new/hostcert\" \"$H\" && install -m 0644 \"$B/new/dropin\" \"$C\" ) 2>&1 || F=1; \
if [ \"$F\" = 0 ]; then sshd -t 2>&1 || F=2; fi; \
if [ \"$F\" = 0 ]; then sshd -T 2>/dev/null | grep -qi \"^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub\" || F=3; fi; \
if [ \"$F\" != 0 ]; then mkdir \"$S/$T.lock\" 2>/dev/null; sh \"$B/restore\" \"$T\" > \"$S/$T.log\" 2>&1; \
rm -f \"$S/pending\"; systemctl stop \"jafari-team-prep-$T.timer\" >/dev/null 2>&1; echo @failed; echo \"$F\"; \
else ",
        )
        .raw(RELOAD)
        .raw(" echo @applied; echo \"$DL\"; fi; echo @end"))
}

pub fn confirm_script(token: &str) -> CoreResult<Script> {
    check_token(token)?;
    Ok(Script::new()
        .raw(PATH)
        .cmd(Cmd::new("set").flag("--").arg(token)?)
        .raw(
            "; S=/var/tmp/jafari-team-prep; T=$1; \
if mkdir \"$S/$T.lock\" 2>/dev/null; then \
read -r PT PD < \"$S/pending\" 2>/dev/null; \
if [ \"$PT\" = \"$T\" ]; then rm -f \"$S/pending\"; systemctl stop \"jafari-team-prep-$T.timer\" >/dev/null 2>&1; \
echo @confirmed; else echo @unknown; fi; \
else if [ -e \"$S/$T.result\" ]; then echo @rolledback; cat \"$S/$T.log\" 2>/dev/null; else echo @unknown; fi; fi; \
rm -rf \"$S/$T\"; echo @end",
        ))
}

pub fn rollback_script(token: &str) -> CoreResult<Script> {
    check_token(token)?;
    Ok(Script::new()
        .raw(PATH)
        .cmd(Cmd::new("set").flag("--").arg(token)?)
        .raw(
            "; S=/var/tmp/jafari-team-prep; T=$1; \
if mkdir \"$S/$T.lock\" 2>/dev/null; then \
read -r PT PD < \"$S/pending\" 2>/dev/null; \
if [ \"$PT\" = \"$T\" ]; then systemctl stop \"jafari-team-prep-$T.timer\" >/dev/null 2>&1; \
echo @output; sh \"$S/$T/restore\" \"$T\" 2>&1; echo rolledback > \"$S/$T.result\"; rm -f \"$S/pending\"; echo @rolledback; \
else echo @unknown; fi; \
else if [ -e \"$S/$T.result\" ]; then echo @rolledback; else echo @confirmed; fi; fi; echo @end",
        ))
}

/// How the apply script ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Applied {
    /// Installed, valid, reloaded; the watchdog is armed.
    Applied,
    /// Not valid; the saved files are back. `step`: 1 — writing the files,
    /// 2 — `sshd -t`, 3 — the settings are overridden elsewhere.
    Failed {
        step: u8,
        output: String,
    },
    NotRoot,
    Busy,
    NoSnapshot,
    BadInput,
    NoDir,
    Unknown,
}

pub fn parse_applied(stdout: &str) -> Applied {
    let s = sections(stdout);
    if s.contains_key("notroot") {
        Applied::NotRoot
    } else if s.contains_key("busy") {
        Applied::Busy
    } else if s.contains_key("nosnapshot") {
        Applied::NoSnapshot
    } else if s.contains_key("badinput") {
        Applied::BadInput
    } else if s.contains_key("nodir") {
        Applied::NoDir
    } else if let Some(code) = s.get("failed") {
        Applied::Failed {
            step: code
                .first()
                .and_then(|c| c.trim().parse().ok())
                .unwrap_or(0),
            output: s
                .get("output")
                .map(|l| l.join("\n"))
                .unwrap_or_default()
                .chars()
                .take(2000)
                .collect(),
        }
    } else if s.contains_key("applied") && s.contains_key("end") {
        Applied::Applied
    } else {
        Applied::Unknown
    }
}

fn issue(code: &str, message: impl Into<String>) -> TeamPrepareIssue {
    TeamPrepareIssue {
        code: code.to_owned(),
        message: message.into(),
    }
}

/// The plan from what the server and the Team Server said. Pure.
pub(crate) fn build_plan(
    session_id: &str,
    session_host: &str,
    probe: &Probe,
    prep: &ServerPreparation,
    material: &Material,
    catalog_os_users: Option<&[String]>,
) -> TeamPreparePlan {
    let mut blockers = Vec::new();
    let mut warnings = Vec::new();
    if !probe.sshd {
        blockers.push(issue(
            "no_sshd",
            "sshd was not found on the server (is OpenSSH server installed?)",
        ));
    }
    match openssh_version(&probe.version) {
        None => blockers.push(issue(
            "openssh_unknown",
            "the OpenSSH version of the server could not be read",
        )),
        Some(v) if v < MIN_OPENSSH => blockers.push(issue(
            "openssh_too_old",
            format!(
                "{} is too old: the settings go to sshd_config.d, which needs OpenSSH 8.2 or newer",
                probe.version
            ),
        )),
        Some(_) => {}
    }
    if !probe.include {
        blockers.push(issue(
            "no_include",
            "/etc/ssh/sshd_config has no \"Include /etc/ssh/sshd_config.d/*.conf\" line: add it at the \
             top of the file (and check `sshd -t`), then try again — this program does not edit sshd_config",
        ));
    } else if !probe.dropin_dir {
        blockers.push(issue(
            "no_dropin_dir",
            "/etc/ssh/sshd_config.d does not exist on the server",
        ));
    }
    if probe.host_key.is_empty() {
        blockers.push(issue(
            "no_host_key",
            "the server has no ed25519 host key (/etc/ssh/ssh_host_ed25519_key.pub); create it with \
             `ssh-keygen -A` and restart sshd",
        ));
    }
    if probe.agent {
        blockers.push(issue(
            "agent_present",
            "jafari-team-agent is enrolled on this server: it maintains these files itself",
        ));
    }
    if !probe.missing_tools.is_empty() {
        blockers.push(issue(
            "missing_tool",
            format!("the server lacks: {}", probe.missing_tools.join(", ")),
        ));
    }
    if material.principals.is_empty() {
        blockers.push(issue(
            "no_principals",
            "no access policy gives anybody an OS user on this server yet: nobody could log in, \
             and the result could not be verified",
        ));
    }
    // The test login: an OS user this member may use, with principals.
    let verify_os_user = catalog_os_users.and_then(|mine| {
        material
            .principals
            .iter()
            .map(|(user, _)| user)
            .find(|user| mine.contains(user))
            .cloned()
    });
    if verify_os_user.is_none() && !material.principals.is_empty() {
        blockers.push(issue(
            "no_access",
            "your own team access does not include this server, so the result cannot be verified by a \
             test login: give yourself access to it (an access policy), refresh the catalog and try again",
        ));
    }
    if probe.has_dir || probe.has_conf {
        warnings.push(issue(
            "already_prepared",
            "the team files are already on this server: they will be replaced (the previous ones are \
             kept until the test login works)",
        ));
    }
    if !session_host.eq_ignore_ascii_case(&prep.host) {
        warnings.push(issue(
            "address_differs",
            format!(
                "this session is connected to {session_host}, the team catalog names the server {}: \
                 the host certificate is issued for {}, and the test login goes there",
                prep.host, prep.host
            ),
        ));
    }
    if prep.access == ServerAccess::Gateway {
        warnings.push(issue(
            "gateway_only",
            "the server is reached only through the team's gateway: the test login goes through it, \
             so a gateway must be connected",
        ));
    }
    let mut commands = vec![
        format!(
            "# as root, with the previous files saved in {STATE_DIR} and restored on any failure"
        ),
        format!("install -d -m 0755 {TEAM_DIR} {TEAM_DIR}/principals"),
        format!("install -m 0644 <files> {TEAM_DIR}/ {HOST_CERT_PATH} {DROPIN_PATH}"),
        "sshd -t".to_owned(),
        "sshd -T | grep -i '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub'".to_owned(),
        "systemctl reload ssh   # or SIGHUP to sshd".to_owned(),
    ];
    if let Some(user) = &verify_os_user {
        commands.push(format!(
            "# test login from this computer on a new connection: {user}@{}:{} with the team certificate",
            prep.host, prep.port
        ));
    }
    commands.push(format!(
        "# no working test login within {ROLLBACK_SECS} s: the saved files are restored, sshd -t, reload"
    ));
    TeamPreparePlan {
        session_id: session_id.to_owned(),
        server_id: prep.server_id.clone(),
        server_name: prep.server_name.clone(),
        address: format!("{}:{}", prep.host, prep.port),
        access: prep.access,
        openssh_version: probe.version.clone(),
        host_key_fingerprint: probe
            .host_key
            .split_whitespace()
            .nth(1)
            .and_then(jafari_ssh::public_key_fingerprint)
            .unwrap_or_default(),
        already_prepared: probe.has_dir || probe.has_conf,
        files: material.files(prep),
        commands,
        verify_os_user,
        rollback_secs: ROLLBACK_SECS,
        warnings,
        blockers,
    }
}

fn check_server_id(id: &str) -> CoreResult<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(CoreError::invalid("serverId", "not a server id"));
    }
    Ok(())
}

struct Looked {
    plan: TeamPreparePlan,
    probe: Probe,
    material: Material,
}

impl Core {
    fn prepare_progress(&self, session_id: &str, server_id: &str, step: TeamPrepareStep) {
        self.events().publish(CoreEvent::TeamPrepareProgress {
            progress: Box::new(TeamPrepareProgress {
                session_id: session_id.to_owned(),
                server_id: server_id.to_owned(),
                step,
            }),
        });
    }

    async fn prepare_look(&self, session_id: &str, server_id: &str) -> CoreResult<Looked> {
        check_server_id(server_id)?;
        self.team().require_admin().await?;
        let info = self.sessions().get(session_id)?;
        let SessionKind::Ssh {
            host,
            team_server_id,
            ..
        } = info.kind
        else {
            return Err(CoreError::domain(
                "remote.not_ssh",
                "preparing a server needs an SSH session to it",
            ));
        };
        if team_server_id.is_some() {
            // A session that itself depends on the team files must not be
            // the one that replaces them.
            return Err(CoreError::domain(
                "team.prepare_needs_personal_session",
                "prepare a server from a session of your own profile, not from a team session",
            ));
        }
        let prep = self.team().prepare_material(server_id).await?;
        let material = Material::of(&prep)?;
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &TEAM_PREPARE_PROBE,
                probe_script(),
                RunOptions::default(),
            )
            .await?;
        let probe = parse_probe(&out.stdout);
        if !probe.complete {
            return Err(CoreError::domain(
                "team.prepare_probe_failed",
                "the server did not answer the checks (is /bin/sh a POSIX shell?)",
            ));
        }
        let entry = self.team().catalog_entry(server_id).await?;
        let plan = build_plan(
            session_id,
            &host,
            &probe,
            &prep,
            &material,
            entry.as_ref().map(|e| e.os_users.as_slice()),
        );
        Ok(Looked {
            plan,
            probe,
            material,
        })
    }

    /// Step 1 of «Подготовить сервер»: what would be written and done, and
    /// what stands in the way. Changes nothing.
    pub async fn team_prepare_plan(
        &self,
        session_id: &str,
        server_id: &str,
    ) -> CoreResult<TeamPreparePlan> {
        Ok(self.prepare_look(session_id, server_id).await?.plan)
    }

    /// Step 2: applies the plan with a rollback (module docs). `confirmed`
    /// says the person saw the plan.
    pub async fn team_prepare_apply(
        &self,
        session_id: &str,
        server_id: &str,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<TeamPrepareOutcome> {
        if !confirmed {
            return Err(CoreError::domain(
                "team.prepare_not_confirmed",
                "look at the plan (team_prepare_plan) and confirm it first",
            ));
        }
        let result = self.prepare_run(session_id, server_id, sudo).await;
        self.prepare_progress(
            session_id,
            server_id,
            if result.is_ok() {
                TeamPrepareStep::Done
            } else {
                TeamPrepareStep::Failed
            },
        );
        result
    }

    async fn prepare_run(
        &self,
        session_id: &str,
        server_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<TeamPrepareOutcome> {
        // Checked before anything is signed or written.
        let sudo_confirm = sudo.clone().options(true)?;
        let sudo_rollback = sudo.clone().options(true)?;
        let mut apply_opts = sudo.options(true)?;

        self.prepare_progress(session_id, server_id, TeamPrepareStep::Check);
        let Looked {
            plan,
            probe,
            material,
        } = self.prepare_look(session_id, server_id).await?;
        if !plan.blockers.is_empty() {
            return Err(CoreError::domain_with(
                "team.prepare_blocked",
                plan.blockers[0].message.clone(),
                serde_json::json!({ "blockers": plan.blockers }),
            ));
        }
        let Some(os_user) = plan.verify_os_user.clone() else {
            return Err(CoreError::Internal("a plan without a test login".into()));
        };
        #[cfg(debug_assertions)]
        let material = {
            let mut material = material;
            material.inject_fault();
            material
        };

        self.prepare_progress(session_id, server_id, TeamPrepareStep::Certificate);
        let issued = self
            .team()
            .sign_host_key(server_id, &probe.host_key)
            .await?;
        let krl_version = self.team().prepare_material(server_id).await?.krl_version;

        self.prepare_progress(session_id, server_id, TeamPrepareStep::Apply);
        let token = new_token();
        apply_opts.stdin = Some(StdinInput::text(material.payload(&issued.certificate)?));
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &TEAM_PREPARE_APPLY,
                apply_script(&token, ROLLBACK_SECS)?,
                apply_opts,
            )
            .await?;
        match parse_applied(&out.stdout) {
            Applied::Applied => {}
            Applied::Failed { step, output } => {
                let what = match step {
                    1 => "the files could not be written",
                    2 => "sshd refused the new configuration (sshd -t)",
                    3 => {
                        "the team settings do not take effect: TrustedUserCAKeys is set elsewhere in sshd_config"
                    }
                    _ => "the change failed",
                };
                return Err(CoreError::domain_with(
                    "team.prepare_rolled_back",
                    format!("{what}; the previous files were restored at once"),
                    serde_json::json!({ "step": "apply", "output": output, "rollback": "done" }),
                ));
            }
            Applied::NotRoot => {
                return Err(CoreError::domain(
                    "team.prepare_needs_root",
                    "preparing a server needs root: use sudo",
                ));
            }
            Applied::Busy => {
                return Err(CoreError::domain(
                    "team.prepare_busy",
                    "another preparation of this server is waiting for its test login; try again in a few minutes",
                ));
            }
            Applied::NoSnapshot => {
                return Err(CoreError::domain(
                    "team.prepare_no_snapshot",
                    "the current files could not be saved, so nothing was changed",
                ));
            }
            Applied::BadInput | Applied::NoDir | Applied::Unknown => {
                return Err(CoreError::domain_with(
                    "team.prepare_failed",
                    "the server did not accept the files; nothing was changed",
                    serde_json::json!({
                        "output": out.stderr.chars().take(2000).collect::<String>(),
                    }),
                ));
            }
        }

        // The second connection: the team certificate, the host certificate
        // against the host CA. sshd re-reads its configuration right after
        // the reload, so a first attempt may still meet the old one.
        self.prepare_progress(session_id, server_id, TeamPrepareStep::Verify);
        let mut verified = Err(CoreError::Internal("no test login was made".into()));
        for attempt in 0..3u8 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            verified = tokio::time::timeout(
                Duration::from_secs(30),
                self.sessions().team_probe(server_id, &os_user),
            )
            .await
            .unwrap_or_else(|_| {
                Err(CoreError::domain(
                    "team.prepare_verify_failed",
                    "the test login did not finish in 30 s",
                ))
            });
            if verified.is_ok() {
                break;
            }
        }
        match verified {
            Ok(gateway) => {
                self.prepare_progress(session_id, server_id, TeamPrepareStep::Confirm);
                let out = self
                    .remote()
                    .run(
                        self.sessions(),
                        session_id,
                        &TEAM_PREPARE_CONFIRM,
                        confirm_script(&token)?,
                        sudo_confirm,
                    )
                    .await?;
                if !sections(&out.stdout).contains_key("confirmed") {
                    return Err(CoreError::domain_with(
                        "team.prepare_rolled_back",
                        "the test login worked, but the change could not be confirmed in time and the \
                         previous files were restored; try again",
                        serde_json::json!({ "step": "confirm", "rollback": "done" }),
                    ));
                }
                tracing::info!(server = %plan.server_name, "server prepared for team access");
                Ok(TeamPrepareOutcome {
                    server_id: plan.server_id,
                    server_name: plan.server_name,
                    verified_as: os_user,
                    verified_via_gateway: gateway,
                    host_certificate_serial: issued.serial,
                    host_certificate_valid_before: issued.valid_before,
                    krl_version,
                })
            }
            Err(reason) => {
                self.prepare_progress(session_id, server_id, TeamPrepareStep::Rollback);
                let rolled = self
                    .remote()
                    .run(
                        self.sessions(),
                        session_id,
                        &TEAM_PREPARE_ROLLBACK,
                        rollback_script(&token)?,
                        sudo_rollback,
                    )
                    .await;
                let done = rolled
                    .as_ref()
                    .is_ok_and(|o| sections(&o.stdout).contains_key("rolledback"));
                tracing::warn!(server = %plan.server_name, code = reason.code(), done, "server preparation rolled back");
                Err(CoreError::domain_with(
                    "team.prepare_rolled_back",
                    if done {
                        format!(
                            "the test login with the team certificate failed ({reason}); the previous files were restored"
                        )
                    } else {
                        format!(
                            "the test login with the team certificate failed ({reason}); the server restores \
                             the previous files by itself within {ROLLBACK_SECS} s"
                        )
                    },
                    serde_json::json!({
                        "step": "verify",
                        "reason": reason.to_string(),
                        "reasonCode": reason.code(),
                        "rollback": if done { "done" } else { "pending" },
                    }),
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::proto;
    use super::*;

    fn prep() -> ServerPreparation {
        ServerPreparation {
            server_id: "srv-1".into(),
            server_name: "web-01".into(),
            host: "web.acme.test".into(),
            port: 22,
            access: ServerAccess::Direct,
            user_cas: vec!["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA user-ca".into()],
            principals: vec![
                proto::OsUser {
                    user: "deploy".into(),
                    principals: vec!["env-prod".into(), "grp-web".into()],
                },
                proto::OsUser {
                    user: "idle".into(),
                    principals: vec![],
                },
            ],
            krl: B64.encode(b"SSHKRL\n\0fake"),
            krl_version: 7,
        }
    }

    fn good_probe() -> Probe {
        parse_probe(
            "@version\nOpenSSH_9.6\n@sshd\nyes\n@include\nyes\n@dropindir\nyes\n@hostkey\n\
             ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJ1c3lib3hidXN5Ym94YnVzeWJveGJ1c3lib3hidXN5 root@web\n\
             @state\n@tools\n@end\n",
        )
    }

    #[test]
    fn the_probe_is_read_strictly() {
        let p = good_probe();
        assert!(p.complete && p.sshd && p.include && p.dropin_dir);
        assert_eq!(p.version, "OpenSSH_9.6");
        // The comment of the host key is dropped.
        assert_eq!(
            p.host_key,
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJ1c3lib3hidXN5Ym94YnVzeWJveGJ1c3lib3hidXN5"
        );
        let odd = parse_probe(
            "@version\nOpenSSH_9.6; rm -rf /\n@hostkey\nssh-rsa AAAA\n@state\ndir\nagent\n@tools\nbase64\n",
        );
        assert_eq!(odd.version, "");
        assert_eq!(odd.host_key, "");
        assert!(odd.has_dir && odd.agent && !odd.has_conf && !odd.complete);
        assert_eq!(odd.missing_tools, ["base64"]);
        assert_eq!(openssh_version("OpenSSH_8.2"), Some((8, 2)));
        assert_eq!(openssh_version("OpenSSH_10.0"), Some((10, 0)));
        assert_eq!(openssh_version("OpenSSH_7"), Some((7, 0)));
        assert_eq!(openssh_version("Dropbear"), None);
    }

    #[test]
    fn a_ready_server_gets_a_plan_without_blockers() {
        let prep = prep();
        let material = Material::of(&prep).unwrap();
        let mine = vec!["deploy".to_owned()];
        let plan = build_plan(
            "sess",
            "web.acme.test",
            &good_probe(),
            &prep,
            &material,
            Some(&mine),
        );
        assert!(plan.blockers.is_empty(), "{:?}", plan.blockers);
        assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
        assert_eq!(plan.verify_os_user.as_deref(), Some("deploy"));
        assert!(plan.host_key_fingerprint.starts_with("SHA256:"));
        let paths: Vec<&str> = plan.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "/etc/ssh/jafari-team/user_ca.pub",
                "/etc/ssh/jafari-team/principals/deploy",
                "/etc/ssh/jafari-team/revoked.krl",
                "/etc/ssh/ssh_host_ed25519_key-cert.pub",
                "/etc/ssh/sshd_config.d/50-jafari-team.conf",
            ]
        );
        assert_eq!(plan.files[1].content, "env-prod\ngrp-web\n");
        assert!(
            plan.files[4]
                .content
                .contains("TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub\n")
        );
        assert!(!plan.files[4].content.contains("PasswordAuthentication"));
    }

    #[test]
    fn everything_in_the_way_is_named() {
        let prep = prep();
        let material = Material::of(&prep).unwrap();
        let probe = parse_probe(
            "@version\nOpenSSH_7.4\n@sshd\nyes\n@include\nno\n@dropindir\nno\n@hostkey\n\n@state\ndir\nconf\nagent\n@tools\nbase64\n@end\n",
        );
        let plan = build_plan("sess", "10.0.0.5", &probe, &prep, &material, None);
        let codes: Vec<&str> = plan.blockers.iter().map(|b| b.code.as_str()).collect();
        assert_eq!(
            codes,
            [
                "openssh_too_old",
                "no_include",
                "no_host_key",
                "agent_present",
                "missing_tool",
                "no_access"
            ]
        );
        let warn: Vec<&str> = plan.warnings.iter().map(|b| b.code.as_str()).collect();
        assert_eq!(warn, ["already_prepared", "address_differs"]);
        assert!(plan.already_prepared && plan.verify_os_user.is_none());
        // An OS user of mine without principals on the server does not count.
        let mine = vec!["idle".to_owned()];
        let plan = build_plan(
            "s",
            "web.acme.test",
            &good_probe(),
            &prep,
            &material,
            Some(&mine),
        );
        assert_eq!(plan.blockers.len(), 1);
        assert_eq!(plan.blockers[0].code, "no_access");
    }

    #[test]
    fn material_from_the_server_is_checked() {
        let mut bad = prep();
        bad.principals[0].user = "../etc".into();
        assert_eq!(
            Material::of(&bad).unwrap_err().code(),
            "team.prepare_bad_material"
        );
        let mut bad = prep();
        bad.principals[0].principals = vec!["a\nPermitRootLogin yes".into()];
        assert!(Material::of(&bad).is_err());
        let mut bad = prep();
        bad.user_cas = vec!["cert-authority ssh-ed25519 AAAA\nMatch all".into()];
        assert!(Material::of(&bad).is_err());
        let mut bad = prep();
        bad.user_cas.clear();
        assert!(Material::of(&bad).is_err());
        let mut bad = prep();
        bad.krl = "!!".into();
        assert!(Material::of(&bad).is_err());
        let mut bad = prep();
        bad.krl = String::new();
        assert!(Material::of(&bad).is_err());
        let m = Material::of(&prep()).unwrap();
        assert!(m.payload("ssh-rsa AAAA").is_err());
        assert!(
            m.payload("ssh-ed25519-cert-v01@openssh.com AAAA\nx")
                .is_err()
        );
        let payload = m
            .payload("ssh-ed25519-cert-v01@openssh.com AAAA host")
            .unwrap();
        let kinds: Vec<&str> = payload
            .lines()
            .map(|l| l.split(' ').next().unwrap())
            .collect();
        assert_eq!(kinds, ["ca", "krl", "cert", "conf", "pr", "end"]);
        assert!(payload.lines().all(|l| l.split(' ').count() == 3));
    }

    #[test]
    fn outcomes_of_the_apply_script() {
        assert_eq!(
            parse_applied("@watchdog\nsleep\n@output\n@applied\n1700000000\n@end\n"),
            Applied::Applied
        );
        // Cut off before the end: not a success.
        assert_eq!(
            parse_applied("@watchdog\nsleep\n@output\n@applied\n"),
            Applied::Unknown
        );
        assert_eq!(
            parse_applied("@watchdog\nsleep\n@output\nbad option\n@failed\n2\n@end\n"),
            Applied::Failed {
                step: 2,
                output: "bad option".into()
            }
        );
        assert_eq!(parse_applied("@notroot\n"), Applied::NotRoot);
        assert_eq!(parse_applied("@busy\n"), Applied::Busy);
        assert_eq!(parse_applied("@nosnapshot\n"), Applied::NoSnapshot);
        assert_eq!(parse_applied("@badinput\n"), Applied::BadInput);
        assert_eq!(parse_applied(""), Applied::Unknown);
    }

    /// The scripts are valid POSIX shell and the tokens are checked.
    #[cfg(unix)]
    #[test]
    fn scripts_parse_with_sh() {
        let token = new_token();
        for script in [
            probe_script(),
            apply_script(&token, ROLLBACK_SECS).unwrap(),
            confirm_script(&token).unwrap(),
            rollback_script(&token).unwrap(),
        ] {
            let ok = std::process::Command::new("sh")
                .arg("-n")
                .arg("-c")
                .arg(script.body())
                .status()
                .unwrap();
            assert!(ok.success(), "{}", script.body());
            // The whole thing survives the engine's quoting.
            script
                .command_line(crate::remote::shell::SudoWrap::Password)
                .unwrap();
        }
        assert!(apply_script("../../etc", 60).is_err());
        assert!(confirm_script("x").is_err());
        assert!(rollback_script("").is_err());
    }

    /// The probe runs on this machine without touching anything.
    #[cfg(unix)]
    #[test]
    fn the_probe_script_runs_and_ends() {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(probe_script().body())
            .output()
            .unwrap();
        let probe = parse_probe(&String::from_utf8_lossy(&out.stdout));
        assert!(probe.complete);
    }
}
