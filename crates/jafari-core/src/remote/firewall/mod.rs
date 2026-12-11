//! Firewall Manager (ТЗ §15): ufw, firewalld, nftables and iptables as one
//! table of rules, and changes that cannot lock the user out.
//!
//! Every change is a **safe change**:
//! 1. the core re-reads the rules and lints the change against the SSH
//!    connection the user is on ([`spec::assess`]): a change that would
//!    block new SSH connections from here is refused (`firewall.lockout`);
//! 2. on the server, in one script: the current state is saved
//!    (ufw rule files / the nftables table / `iptables-save`; firewalld gets
//!    the inverse commands), a **watchdog** is armed — a systemd timer when
//!    systemd runs, otherwise a detached `sleep` — and only then is the
//!    change made. A failed change is rolled back at once;
//! 3. the UI counts down and checks that a NEW TCP connection to the SSH
//!    port still opens from this computer; the user confirms
//!    ([`Core::firewall_confirm`]) or rolls back. If the confirmation does
//!    not arrive in time — the connection died, the app closed — the
//!    watchdog restores the saved state by itself.
//!
//! Confirm and the watchdog race for one `mkdir` lock, so exactly one of
//! them decides. firewalld changes go to the runtime configuration first
//! and become permanent on confirmation.

pub mod parse;
pub mod spec;

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script};
use super::sudo_choice::SudoChoice;
use super::{RunOptions, ops::now_ms};
use crate::{Core, CoreError, CoreResult};
pub use parse::{FirewallBackend, FirewallRule, FirewallRules};
pub use spec::{ChangeRisk, FirewallChange, RiskLevel, RuleSpec, SshContext};

pub static FIREWALL_DETECT: CommandDef =
    CommandDef::read("firewall.detect", "Определение межсетевого экрана")
        .with_timeout(Duration::from_secs(20))
        .with_limit(64 * 1024);
pub static FIREWALL_RULES: CommandDef =
    CommandDef::read("firewall.rules", "Правила межсетевого экрана")
        .with_timeout(Duration::from_secs(30))
        .with_limit(8 * 1024 * 1024);
pub static FIREWALL_APPLY: CommandDef = CommandDef::action(
    "firewall.apply",
    "Изменение правил межсетевого экрана (с автоматическим откатом)",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(90))
.with_limit(256 * 1024);
pub static FIREWALL_CONFIRM: CommandDef = CommandDef::action(
    "firewall.confirm",
    "Подтверждение изменения правил",
    Danger::Safe,
)
.with_timeout(Duration::from_secs(60))
.with_limit(64 * 1024);
pub static FIREWALL_ROLLBACK: CommandDef = CommandDef::action(
    "firewall.rollback",
    "Откат изменения правил",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(60))
.with_limit(64 * 1024);

/// Where safe changes keep their state on the server.
pub const STATE_DIR: &str = "/var/tmp/jafari-fw";
/// The rollback window the UI may ask for.
pub const MIN_WINDOW: u32 = 30;
pub const MAX_WINDOW: u32 = 600;

/// `sbin` directories are not on a normal user's PATH on Debian.
const PATH: &str = "PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH; export PATH;";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BackendInfo {
    pub backend: FirewallBackend,
    pub version: Option<String>,
    /// ufw enabled at boot (`ENABLED=yes`), firewalld/nftables service active.
    pub active: bool,
}

/// A change waiting for confirmation (also after a reconnect).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PendingChange {
    pub token: String,
    pub backend: FirewallBackend,
    /// When the watchdog rolls back, ms since the epoch (server clock).
    #[ts(type = "number")]
    pub deadline: i64,
    /// Seconds left by the server's clock when this was read.
    #[ts(type = "number")]
    pub seconds_left: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FirewallOverview {
    pub backends: Vec<BackendInfo>,
    /// The front-end that manages the rules (ufw over the rest …).
    pub managing: Option<FirewallBackend>,
    pub ssh: SshContext,
    /// The login user is root (no sudo needed).
    pub root: bool,
    /// systemd timers back the rollback (more robust than a sleeping shell).
    pub systemd_watchdog: bool,
    pub pending: Option<PendingChange>,
}

fn sections(output: &str) -> std::collections::HashMap<&str, Vec<&str>> {
    let mut map: std::collections::HashMap<&str, Vec<&str>> = std::collections::HashMap::new();
    let mut cur: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(m) = line.strip_prefix('@')
            && !m.is_empty()
            && m.chars().all(|c| c.is_ascii_alphanumeric())
        {
            cur = Some(m);
            map.entry(m).or_default();
            continue;
        }
        if let Some(c) = cur {
            map.entry(c).or_default().push(line);
        }
    }
    map
}

fn joined(s: &std::collections::HashMap<&str, Vec<&str>>, k: &str) -> String {
    s.get(k).map(|v| v.join("\n")).unwrap_or_default()
}

fn first(s: &std::collections::HashMap<&str, Vec<&str>>, k: &str) -> Option<String> {
    s.get(k)
        .and_then(|v| v.iter().map(|l| l.trim()).find(|l| !l.is_empty()))
        .map(str::to_owned)
}

pub fn detect_script() -> Script {
    Script::new().raw(PATH).raw(
        "echo @ssh; echo \"$SSH_CONNECTION\"; echo @uid; id -u; \
echo @tools; for t in ufw firewall-cmd nft iptables ip6tables iptables-save systemd-run; do \
command -v \"$t\" >/dev/null 2>&1 && echo \"$t\"; done; [ -d /run/systemd/system ] && echo systemd; \
echo @ufwconf; grep -E '^ENABLED=' /etc/ufw/ufw.conf 2>/dev/null; \
echo @firewalld; systemctl is-active firewalld 2>/dev/null; \
echo @nftsvc; systemctl is-active nftables 2>/dev/null; \
echo @ufwv; ufw --version 2>/dev/null | head -1; \
echo @fwdv; firewall-cmd --version 2>/dev/null | head -1; \
echo @nftv; nft --version 2>/dev/null | head -1; \
echo @iptv; iptables --version 2>/dev/null | head -1; \
echo @pending; cat /var/tmp/jafari-fw/pending 2>/dev/null; \
echo @now; date +%s; echo @end",
    )
}

fn parse_pending(line: Option<&str>, now: Option<i64>) -> Option<PendingChange> {
    let line = line?;
    let mut w = line.split_whitespace();
    let token = w.next()?.to_owned();
    let backend = match w.next()? {
        "ufw" => FirewallBackend::Ufw,
        "firewalld" => FirewallBackend::Firewalld,
        "nftables" => FirewallBackend::Nftables,
        "iptables" => FirewallBackend::Iptables,
        _ => return None,
    };
    let deadline: i64 = w.next()?.parse().ok()?;
    check_token(&token).ok()?;
    let left = now.map_or(0, |n| deadline - n);
    // Long past its deadline: the watchdog is gone (a reboot); stale.
    if left < -120 {
        return None;
    }
    Some(PendingChange {
        token,
        backend,
        deadline: deadline.saturating_mul(1000),
        seconds_left: left,
    })
}

pub fn parse_detect(stdout: &str) -> FirewallOverview {
    let s = sections(stdout);
    let tools: Vec<&str> = s
        .get("tools")
        .map(|v| v.iter().map(|l| l.trim()).collect())
        .unwrap_or_default();
    let has = |t: &str| tools.contains(&t);
    let active = |k: &str| first(&s, k).as_deref() == Some("active");
    let ufw_on = first(&s, "ufwconf").is_some_and(|l| l.contains("yes"));
    let mut backends = Vec::new();
    if has("ufw") {
        backends.push(BackendInfo {
            backend: FirewallBackend::Ufw,
            version: first(&s, "ufwv"),
            active: ufw_on,
        });
    }
    if has("firewall-cmd") {
        backends.push(BackendInfo {
            backend: FirewallBackend::Firewalld,
            version: first(&s, "fwdv"),
            active: active("firewalld"),
        });
    }
    if has("nft") {
        backends.push(BackendInfo {
            backend: FirewallBackend::Nftables,
            version: first(&s, "nftv"),
            active: active("nftsvc"),
        });
    }
    if has("iptables") && has("iptables-save") {
        backends.push(BackendInfo {
            backend: FirewallBackend::Iptables,
            version: first(&s, "iptv"),
            active: true,
        });
    }
    let ipt_legacy = first(&s, "iptv").is_some_and(|v| v.contains("legacy"));
    let managing = if ufw_on && has("ufw") {
        Some(FirewallBackend::Ufw)
    } else if active("firewalld") && has("firewall-cmd") {
        Some(FirewallBackend::Firewalld)
    } else if has("nft") && (!ipt_legacy || !has("iptables")) {
        Some(FirewallBackend::Nftables)
    } else if has("iptables") && has("iptables-save") {
        Some(FirewallBackend::Iptables)
    } else {
        None
    };
    let now = first(&s, "now").and_then(|v| v.parse().ok());
    FirewallOverview {
        backends,
        managing,
        ssh: SshContext::parse(&first(&s, "ssh").unwrap_or_default()),
        root: first(&s, "uid").as_deref() == Some("0"),
        systemd_watchdog: has("systemd-run") && has("systemd"),
        pending: parse_pending(first(&s, "pending").as_deref(), now),
    }
}

pub fn rules_script(backend: FirewallBackend) -> Script {
    let s = Script::new().raw(PATH);
    match backend {
        FirewallBackend::Ufw => s.raw(
            "command -v ufw >/dev/null 2>&1 || { echo @notool; exit 0; }; \
echo @numbered; ufw status numbered 2>&1; echo @verbose; ufw status verbose 2>&1; echo @end",
        ),
        FirewallBackend::Iptables => s.raw(
            "command -v iptables-save >/dev/null 2>&1 || { echo @notool; exit 0; }; \
echo @v4; iptables-save 2>&1; echo @v6; ip6tables-save 2>&1; echo @end",
        ),
        FirewallBackend::Nftables => s.raw(
            "command -v nft >/dev/null 2>&1 || { echo @notool; exit 0; }; \
echo @json; nft -j list ruleset 2>&1; echo @text; nft -a list ruleset 2>&1; echo @end",
        ),
        FirewallBackend::Firewalld => s.raw(
            "command -v firewall-cmd >/dev/null 2>&1 || { echo @notool; exit 0; }; \
st=$(firewall-cmd --state 2>&1); echo @state; echo \"$st\"; \
if [ \"$st\" = running ]; then echo @default; firewall-cmd --get-default-zone 2>&1; \
echo @zones; firewall-cmd --list-all-zones 2>&1; \
else echo @default; firewall-offline-cmd --get-default-zone 2>&1; \
echo @zones; firewall-offline-cmd --list-all-zones 2>&1; fi; echo @end",
        ),
    }
}

fn denied(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("you need to be root")
        || t.contains("permission denied")
        || t.contains("you must be root")
        || t.contains("operation not permitted")
        || t.contains("not_authorized")
        || t.contains("authorization failed")
        || t.contains("access_denied")
}

pub fn parse_rules(
    backend: FirewallBackend,
    stdout: &str,
    truncated: bool,
    now: i64,
) -> CoreResult<FirewallRules> {
    let s = sections(stdout);
    if s.contains_key("notool") {
        return Err(CoreError::domain(
            "firewall.no_tool",
            "the firewall tool is not installed",
        ));
    }
    let check = |text: &str| -> CoreResult<()> {
        if denied(text) {
            Err(CoreError::domain(
                "firewall.denied",
                "reading the firewall needs root: use sudo",
            ))
        } else {
            Ok(())
        }
    };
    let mut rules = match backend {
        FirewallBackend::Ufw => {
            let n = joined(&s, "numbered");
            check(&n)?;
            parse::parse_ufw(&n, &joined(&s, "verbose"), now)
        }
        FirewallBackend::Iptables => {
            let v4 = joined(&s, "v4");
            check(&v4)?;
            let v6 = joined(&s, "v6");
            parse::parse_iptables(&v4, if denied(&v6) { "" } else { &v6 }, now)
        }
        FirewallBackend::Nftables => {
            let json = joined(&s, "json");
            check(&json)?;
            parse::parse_nft(&json, &joined(&s, "text"), truncated, now)
                .map_err(|e| CoreError::domain("firewall.parse", e))?
        }
        FirewallBackend::Firewalld => {
            let zones = joined(&s, "zones");
            check(&zones)?;
            let state = first(&s, "state").unwrap_or_default();
            parse::parse_firewalld(
                &zones,
                &first(&s, "default").unwrap_or_default(),
                state == "running",
                now,
            )
        }
    };
    rules.truncated |= truncated;
    Ok(rules)
}

// ---- safe change scripts ----

/// A token names one safe change: 16 lowercase hex digits (ours).
pub fn check_token(t: &str) -> CoreResult<()> {
    if t.len() == 16 && t.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')) {
        Ok(())
    } else {
        Err(CoreError::invalid("token", "not a change token"))
    }
}

pub fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..16].to_owned()
}

/// What runs on the server for one change.
#[derive(Debug, Default)]
pub struct ChangePlan {
    /// Checks that the addressed rule is still the one the user saw:
    /// `(number, expected line)` for ufw and iptables.
    pub stale_check: Option<(u32, String)>,
    pub apply: Vec<Cmd>,
    /// firewalld: the inverse commands (runtime) for the rollback.
    pub inverse: Vec<Cmd>,
    /// firewalld: the same change made permanent on confirmation.
    pub persist: Vec<Cmd>,
    /// nftables: the table to save (`family`, `name`).
    pub nft_table: Option<(String, String)>,
    /// iptables: `ipv4` or `ipv6` (which `-S` the stale check reads).
    pub ipt_family: Option<String>,
    pub ipt_chain: Option<String>,
}

impl ChangePlan {
    /// The commands as the confirmation shows them.
    pub fn preview(&self) -> Vec<String> {
        self.apply.iter().map(Cmd::line).collect()
    }
}

/// Positional layout of the apply script: `$1` token, `$2` seconds,
/// `$3` backend, `$4`/`$5` nft family/table or iptables family/chain,
/// `$6` rule number, `$7` expected rule line.
pub fn apply_script(
    backend: FirewallBackend,
    token: &str,
    seconds: u32,
    plan: &ChangePlan,
) -> CoreResult<Script> {
    check_token(token)?;
    let (p4, p5) = match backend {
        FirewallBackend::Nftables => plan.nft_table.clone().unwrap_or_default(),
        FirewallBackend::Iptables => (
            plan.ipt_family.clone().unwrap_or_default(),
            plan.ipt_chain.clone().unwrap_or_default(),
        ),
        _ => (String::new(), String::new()),
    };
    let (num, expected) = plan.stale_check.clone().unwrap_or((0, String::new()));
    let mut pos = Cmd::new("set").flag("--");
    for v in [
        token,
        &seconds.to_string(),
        backend.as_str(),
        &p4,
        &p5,
        &num.to_string(),
        &expected,
    ] {
        pos = pos.arg(v)?;
    }
    let mut s = Script::new().raw(PATH).raw("umask 022;").cmd(pos).raw(
        "; T=$1; N=$2; D=/var/tmp/jafari-fw; \
mkdir -p \"$D\" && chmod 755 \"$D\" || { echo @nodir; exit 0; }; \
find \"$D\" -mindepth 1 -mtime +1 -exec rm -rf {} + 2>/dev/null; \
if [ -s \"$D/pending\" ]; then read -r PT PB PD < \"$D/pending\"; \
if [ \"$(date +%s)\" -le $((PD + 120)) ]; then echo @busy; echo \"$PT $PB $PD\"; exit 0; fi; fi; \
F=0; ",
    );
    // The rule the user picked must still be there, unchanged.
    if plan.stale_check.is_some() {
        s = s.raw(match backend {
            FirewallBackend::Ufw => {
                "L=$(ufw status numbered 2>&1 | sed -n \"s/^\\[ *$6\\] //p\" | tr -s ' ' | sed 's/ *$//'); \
[ \"$L\" = \"$7\" ] || { echo @stale; exit 0; }; "
            }
            _ => {
                "if [ \"$4\" = ipv6 ]; then I=ip6tables; else I=iptables; fi; \
L=$($I -t filter -S \"$5\" 2>&1 | sed -n \"$(($6 + 1))p\"); \
[ \"$L\" = \"$7\" ] || { echo @stale; exit 0; }; "
            }
        });
    }
    // Save the state and write the restore script.
    s = s.raw("umask 077; R=\"$D/$T.restore\"; ");
    s = match backend {
        FirewallBackend::Ufw => s.raw(
            "cp -p /etc/ufw/user.rules \"$D/$T.u4\" && cp -p /etc/ufw/user6.rules \"$D/$T.u6\" \
&& ufw status > \"$D/$T.st\" 2>&1 || { echo @nosnapshot; exit 0; }; \
printf '%s\\n' 'D=/var/tmp/jafari-fw; T=$1; cp -p \"$D/$T.u4\" /etc/ufw/user.rules; cp -p \"$D/$T.u6\" /etc/ufw/user6.rules; \
if grep -q \"Status: active\" \"$D/$T.st\"; then if ufw status | grep -q \"Status: active\"; then ufw reload; else ufw --force enable; fi; \
else ufw --force disable; fi' > \"$R\"; ",
        ),
        FirewallBackend::Nftables => s.raw(
            "{ printf 'flush table %s %s\\n' \"$4\" \"$5\"; nft list table \"$4\" \"$5\"; } > \"$D/$T.nft\" 2>/dev/null \
|| { echo @nosnapshot; exit 0; }; \
printf '%s\\n' 'D=/var/tmp/jafari-fw; T=$1; nft -f \"$D/$T.nft\"' > \"$R\"; ",
        ),
        FirewallBackend::Iptables => s.raw(
            "iptables-save -t filter > \"$D/$T.v4\" 2>/dev/null || { echo @nosnapshot; exit 0; }; \
ip6tables-save -t filter > \"$D/$T.v6\" 2>/dev/null || : > \"$D/$T.v6\"; \
printf '%s\\n' 'D=/var/tmp/jafari-fw; T=$1; iptables-restore < \"$D/$T.v4\"; \
if [ -s \"$D/$T.v6\" ]; then ip6tables-restore < \"$D/$T.v6\"; fi' > \"$R\"; ",
        ),
        FirewallBackend::Firewalld => {
            let mut s = s.raw(": > \"$R\"; : > \"$D/$T.persist\"; ");
            // Undo in reverse order.
            for c in plan.inverse.iter().rev() {
                s = s
                    .cmd(Cmd::new("printf").arg("%s\\n")?.arg(c.line())?)
                    .raw(" >> \"$R\"; ");
            }
            for c in &plan.persist {
                s = s
                    .cmd(Cmd::new("printf").arg("%s\\n")?.arg(c.line())?)
                    .raw(" >> \"$D/$T.persist\"; ");
            }
            s
        }
    };
    // The watchdog: whoever takes `$T.lock` first (it or the confirmation)
    // decides. Then the change itself.
    s = s.raw(
        "printf '%s\\n' 'PATH=/usr/local/sbin:/usr/sbin:/sbin:$PATH; export PATH; D=/var/tmp/jafari-fw; T=$1; \
mkdir \"$D/$T.lock\" 2>/dev/null || exit 0; read -r PT PB PD < \"$D/pending\" 2>/dev/null; \
[ \"$PT\" = \"$T\" ] || exit 0; sh \"$D/$T.restore\" \"$T\" > \"$D/$T.log\" 2>&1; \
echo rolledback > \"$D/$T.result\"; rm -f \"$D/pending\"' > \"$D/$T.guard\"; \
umask 022; DL=$(( $(date +%s) + N )); echo \"$T $3 $DL\" > \"$D/pending\"; \
if [ -d /run/systemd/system ] && command -v systemd-run >/dev/null 2>&1 \
&& systemd-run --quiet --unit=\"jafari-fw-$T\" --on-active=\"${N}s\" /bin/sh \"$D/$T.guard\" \"$T\" >/dev/null 2>&1; \
then echo @watchdog; echo systemd; \
else if command -v setsid >/dev/null 2>&1; then S=setsid; else S=nohup; fi; \
$S sh -c 'sleep \"$1\"; sh \"$2\" \"$3\"' sh \"$N\" \"$D/$T.guard\" \"$T\" </dev/null >/dev/null 2>&1 & \
echo @watchdog; echo sleep; fi; echo @output; ",
    );
    for c in &plan.apply {
        s = s
            .raw("[ \"$F\" = 0 ] && { ")
            .cmd(c.clone())
            .raw(" 2>&1 || F=1; }; ");
    }
    Ok(s.raw(
        "if [ \"$F\" != 0 ]; then mkdir \"$D/$T.lock\" 2>/dev/null; sh \"$R\" \"$T\" > \"$D/$T.log\" 2>&1; \
rm -f \"$D/pending\"; systemctl stop \"jafari-fw-$T.timer\" >/dev/null 2>&1; echo @failed; else echo @applied; echo \"$DL\"; fi; echo @end",
    ))
}

pub fn confirm_script(token: &str) -> CoreResult<Script> {
    check_token(token)?;
    Ok(Script::new()
        .raw(PATH)
        .cmd(Cmd::new("set").flag("--").arg(token)?)
        .raw(
            "; D=/var/tmp/jafari-fw; T=$1; \
if mkdir \"$D/$T.lock\" 2>/dev/null; then \
read -r PT PB PD < \"$D/pending\" 2>/dev/null; \
if [ \"$PT\" = \"$T\" ]; then rm -f \"$D/pending\"; systemctl stop \"jafari-fw-$T.timer\" >/dev/null 2>&1; \
echo @output; if [ -s \"$D/$T.persist\" ]; then sh \"$D/$T.persist\" 2>&1; fi; echo @confirmed; \
else echo @unknown; fi; \
else if [ -e \"$D/$T.result\" ]; then echo @rolledback; cat \"$D/$T.log\" 2>/dev/null; else echo @unknown; fi; fi; \
rm -f \"$D/$T.u4\" \"$D/$T.u6\" \"$D/$T.st\" \"$D/$T.v4\" \"$D/$T.v6\" \"$D/$T.nft\" \"$D/$T.persist\" 2>/dev/null; echo @end",
        ))
}

pub fn rollback_script(token: &str) -> CoreResult<Script> {
    check_token(token)?;
    Ok(Script::new()
        .raw(PATH)
        .cmd(Cmd::new("set").flag("--").arg(token)?)
        .raw(
            "; D=/var/tmp/jafari-fw; T=$1; \
if mkdir \"$D/$T.lock\" 2>/dev/null; then \
read -r PT PB PD < \"$D/pending\" 2>/dev/null; \
if [ \"$PT\" = \"$T\" ]; then systemctl stop \"jafari-fw-$T.timer\" >/dev/null 2>&1; \
echo @output; sh \"$D/$T.restore\" \"$T\" 2>&1; echo rolledback > \"$D/$T.result\"; rm -f \"$D/pending\"; echo @rolledback; \
else echo @unknown; fi; \
else if [ -e \"$D/$T.result\" ]; then echo @rolledback; else echo @confirmed; fi; fi; echo @end",
        ))
}

/// What happened to a change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ChangeState {
    /// Made; waiting for confirmation until the deadline.
    Applied,
    /// The tool refused it; the saved state was restored at once.
    Failed,
    Confirmed,
    RolledBack,
    /// Another change is waiting for confirmation.
    Busy,
    /// The rule changed on the server since it was read: read again.
    Stale,
    /// The token is not known (cleaned up, or never existed).
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChangeOutcome {
    pub state: ChangeState,
    pub token: Option<String>,
    /// Deadline of the rollback (ms since the epoch, server clock).
    #[ts(type = "number | null")]
    pub deadline: Option<i64>,
    /// `systemd` or `sleep`.
    pub watchdog: Option<String>,
    /// The tools' own output.
    pub output: String,
    pub risk: Option<ChangeRisk>,
    pub commands: Vec<String>,
}

pub fn parse_outcome(stdout: &str, token: &str) -> ChangeOutcome {
    let s = sections(stdout);
    let state = if s.contains_key("busy") {
        ChangeState::Busy
    } else if s.contains_key("stale") {
        ChangeState::Stale
    } else if s.contains_key("failed") {
        ChangeState::Failed
    } else if s.contains_key("applied") {
        ChangeState::Applied
    } else if s.contains_key("confirmed") {
        ChangeState::Confirmed
    } else if s.contains_key("rolledback") {
        ChangeState::RolledBack
    } else {
        ChangeState::Unknown
    };
    let output = [joined(&s, "output"), joined(&s, "rolledback")]
        .into_iter()
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    ChangeOutcome {
        state,
        token: Some(token.to_owned()),
        deadline: first(&s, "applied")
            .and_then(|v| v.parse::<i64>().ok())
            .map(|v| v * 1000),
        watchdog: first(&s, "watchdog"),
        output: output.chars().take(16 * 1024).collect(),
        risk: None,
        commands: vec![],
    }
}

// ---- planning a change ----

fn find<'a>(rules: &'a FirewallRules, id: &str) -> CoreResult<&'a FirewallRule> {
    rules.rules.iter().find(|r| r.id == id).ok_or_else(|| {
        CoreError::domain(
            "firewall.stale",
            "the rule is not there any more: read the rules again",
        )
    })
}

/// `[ 3] 5432/tcp   ALLOW IN   10.0.0.0/8   # x` → what the shell check compares.
fn ufw_expected(raw: &str) -> String {
    let body = raw.split_once("] ").map_or(raw, |(_, b)| b);
    let mut out = String::with_capacity(body.len());
    let mut space = false;
    for c in body.chars() {
        if c == ' ' {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out.trim_end().to_owned()
}

fn nft_handle(id: &str) -> CoreResult<(String, String, String, u64)> {
    let p: Vec<&str> = id.split('/').collect();
    match p.as_slice() {
        [f, t, c, h] => Ok((
            (*f).into(),
            (*t).into(),
            (*c).into(),
            h.parse()
                .map_err(|_| CoreError::invalid("ruleId", "bad handle"))?,
        )),
        _ => Err(CoreError::invalid("ruleId", "not an nftables rule")),
    }
}

/// `ipv4/filter/INPUT/3`.
fn ipt_pos(id: &str) -> CoreResult<(String, String, String, u32)> {
    let p: Vec<&str> = id.split('/').collect();
    match p.as_slice() {
        [f, t, c, n] => Ok((
            (*f).into(),
            (*t).into(),
            (*c).into(),
            n.parse()
                .map_err(|_| CoreError::invalid("ruleId", "bad position"))?,
        )),
        _ => Err(CoreError::invalid("ruleId", "not an iptables rule")),
    }
}

fn ident(field: &str, v: &str) -> CoreResult<()> {
    super::shell::check_name(field, v)
}

/// The commands for `change`, and the rule it adds (for the lint).
pub fn plan(
    backend: FirewallBackend,
    rules: &FirewallRules,
    change: &FirewallChange,
) -> CoreResult<(ChangePlan, Option<FirewallRule>)> {
    let mut p = ChangePlan::default();
    let mut added = None;
    let spec_of = |s: &RuleSpec| -> CoreResult<(RuleSpec, Option<&'static str>)> {
        let mut s = s.clone();
        if backend == FirewallBackend::Firewalld && s.target.as_deref().is_none_or(str::is_empty) {
            s.target = rules.default_zone.clone();
        }
        let fam = spec::validate(&s, backend)?;
        Ok((s, fam))
    };
    match (backend, change) {
        (FirewallBackend::Ufw, FirewallChange::SetEnabled { enabled }) => {
            p.apply.push(if *enabled {
                Cmd::new("ufw").flag("--force").flag("enable")
            } else {
                Cmd::new("ufw").flag("disable")
            });
        }
        (_, FirewallChange::SetEnabled { .. }) => {
            return Err(CoreError::invalid(
                "change",
                "only ufw is switched on and off here",
            ));
        }
        (FirewallBackend::Ufw, FirewallChange::Add { spec }) => {
            let (s, fam) = spec_of(spec)?;
            p.apply.push(spec::ufw_add(&s, s.position)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
        (FirewallBackend::Ufw, FirewallChange::Delete { rule_id }) => {
            let r = find(rules, rule_id)?;
            p.stale_check = Some((r.position, ufw_expected(&r.raw)));
            p.apply.push(
                Cmd::new("ufw")
                    .flag("--force")
                    .flag("delete")
                    .arg(r.position.to_string())?,
            );
        }
        (FirewallBackend::Ufw, FirewallChange::Replace { rule_id, spec }) => {
            let r = find(rules, rule_id)?;
            let (mut s, fam) = spec_of(spec)?;
            p.stale_check = Some((r.position, ufw_expected(&r.raw)));
            p.apply.push(
                Cmd::new("ufw")
                    .flag("--force")
                    .flag("delete")
                    .arg(r.position.to_string())?,
            );
            // `insert N` needs N rules to exist after the delete.
            let count = u32::try_from(rules.rules.len()).unwrap_or(u32::MAX);
            let at = (r.position < count).then_some(r.position);
            s.position = at;
            p.apply.push(spec::ufw_add(&s, at)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
        (FirewallBackend::Iptables, FirewallChange::Add { spec }) => {
            let (s, fam) = spec_of(spec)?;
            p.apply.push(spec::ipt_add(&s, fam)?);
            let mut r = spec::rule_of(&s, backend, fam);
            r.family = Some(fam.unwrap_or("ipv4").into());
            added = Some(r);
        }
        (FirewallBackend::Iptables, FirewallChange::Delete { rule_id }) => {
            let r = find(rules, rule_id)?;
            let (fam, table, chain, n) = ipt_pos(rule_id)?;
            if table != "filter" {
                return Err(CoreError::invalid(
                    "ruleId",
                    "only the filter table is edited",
                ));
            }
            ident("chain", &chain)?;
            p.stale_check = Some((n, r.raw.clone()));
            p.ipt_family = Some(fam.clone());
            p.ipt_chain = Some(chain.clone());
            p.apply.push(
                Cmd::new(if fam == "ipv6" {
                    "ip6tables"
                } else {
                    "iptables"
                })
                .flag("-t")
                .flag("filter")
                .flag("-D")
                .arg(&chain)?
                .arg(n.to_string())?,
            );
        }
        (FirewallBackend::Iptables, FirewallChange::Replace { rule_id, spec }) => {
            let r = find(rules, rule_id)?;
            let (fam_old, table, chain, n) = ipt_pos(rule_id)?;
            let (mut s, fam) = spec_of(spec)?;
            if table != "filter" {
                return Err(CoreError::invalid(
                    "ruleId",
                    "only the filter table is edited",
                ));
            }
            if fam.is_some_and(|f| f != fam_old) {
                return Err(CoreError::invalid(
                    "source",
                    "keeps the rule's address family",
                ));
            }
            s.target = Some(format!("filter/{chain}"));
            p.stale_check = Some((n, r.raw.clone()));
            p.ipt_family = Some(fam_old.clone());
            p.ipt_chain = Some(chain.clone());
            p.apply.push(spec::ipt_replace(&s, Some(&fam_old), n)?);
            let mut nr = spec::rule_of(&s, backend, Some(&fam_old));
            nr.family = Some(fam_old);
            added = Some(nr);
        }
        (FirewallBackend::Nftables, FirewallChange::Add { spec }) => {
            let (s, fam) = spec_of(spec)?;
            let target = s.target.clone().unwrap_or_default();
            let parts: Vec<&str> = target.split('/').collect();
            let (f, t, c) = (parts[0], parts[1], parts[2]);
            // Inserting at N: before the rule now at N of that chain.
            let before = s.position.and_then(|n| {
                rules
                    .rules
                    .iter()
                    .filter(|r| r.id.starts_with(&format!("{f}/{t}/{c}/")))
                    .nth(n as usize - 1)
                    .and_then(|r| nft_handle(&r.id).ok().map(|x| x.3))
            });
            p.nft_table = Some((f.to_owned(), t.to_owned()));
            p.apply.push(spec::nft_add(&s, fam, before)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
        (FirewallBackend::Nftables, FirewallChange::Delete { rule_id }) => {
            find(rules, rule_id)?;
            let (f, t, c, h) = nft_handle(rule_id)?;
            for (k, v) in [("family", &f), ("table", &t), ("chain", &c)] {
                ident(k, v)?;
            }
            p.nft_table = Some((f.clone(), t.clone()));
            p.apply.push(
                Cmd::new("nft")
                    .flag("delete")
                    .flag("rule")
                    .arg(&f)?
                    .arg(&t)?
                    .arg(&c)?
                    .flag("handle")
                    .arg(h.to_string())?,
            );
        }
        (FirewallBackend::Nftables, FirewallChange::Replace { rule_id, spec }) => {
            find(rules, rule_id)?;
            let (f, t, c, h) = nft_handle(rule_id)?;
            let (mut s, fam) = spec_of(spec)?;
            s.target = Some(format!("{f}/{t}/{c}"));
            spec::validate(&s, backend)?;
            p.nft_table = Some((f, t));
            p.apply.push(spec::nft_replace(&s, fam, h)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
        (FirewallBackend::Firewalld, FirewallChange::Add { spec }) => {
            let (s, fam) = spec_of(spec)?;
            let zone = s
                .target
                .clone()
                .ok_or_else(|| CoreError::invalid("target", "choose a zone"))?;
            let rich = spec::rich_rule_text(&s, fam);
            p.apply
                .push(spec::firewalld_rich(&zone, &rich, true, false)?);
            p.inverse
                .push(spec::firewalld_rich(&zone, &rich, false, false)?);
            p.persist
                .push(spec::firewalld_rich(&zone, &rich, true, true)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
        (FirewallBackend::Firewalld, FirewallChange::Delete { rule_id }) => {
            let r = find(rules, rule_id)?;
            let (zone, kind, value) = firewalld_id(rule_id)?;
            let (apply, inverse, persist) = if kind == "rich" {
                (
                    spec::firewalld_rich(&zone, &value, false, false)?,
                    spec::firewalld_rich(&zone, &value, true, false)?,
                    spec::firewalld_rich(&zone, &value, false, true)?,
                )
            } else {
                (
                    spec::firewalld_item(&zone, &kind, &value, false, false)?,
                    spec::firewalld_item(&zone, &kind, &value, true, false)?,
                    spec::firewalld_item(&zone, &kind, &value, false, true)?,
                )
            };
            let _ = r;
            p.apply.push(apply);
            p.inverse.push(inverse);
            p.persist.push(persist);
        }
        (FirewallBackend::Firewalld, FirewallChange::Replace { rule_id, spec }) => {
            let (zone, kind, value) = firewalld_id(rule_id)?;
            if kind != "rich" {
                return Err(CoreError::invalid(
                    "ruleId",
                    "only rich rules are edited; delete and add instead",
                ));
            }
            find(rules, rule_id)?;
            let (mut s, fam) = spec_of(spec)?;
            s.target = Some(zone.clone());
            let rich = spec::rich_rule_text(&s, fam);
            p.apply
                .push(spec::firewalld_rich(&zone, &value, false, false)?);
            p.apply
                .push(spec::firewalld_rich(&zone, &rich, true, false)?);
            p.inverse
                .push(spec::firewalld_rich(&zone, &value, true, false)?);
            p.inverse
                .push(spec::firewalld_rich(&zone, &rich, false, false)?);
            p.persist
                .push(spec::firewalld_rich(&zone, &value, false, true)?);
            p.persist
                .push(spec::firewalld_rich(&zone, &rich, true, true)?);
            added = Some(spec::rule_of(&s, backend, fam));
        }
    }
    Ok((p, added))
}

/// `public/rich/<rule>`, `public/service/ssh`, `public/port/8080/tcp`.
fn firewalld_id(id: &str) -> CoreResult<(String, String, String)> {
    let mut it = id.splitn(3, '/');
    match (it.next(), it.next(), it.next()) {
        (Some(z), Some(k), Some(v)) if !v.is_empty() => Ok((z.into(), k.into(), v.into())),
        _ => Err(CoreError::invalid("ruleId", "not a firewalld rule")),
    }
}

fn opts(sudo: SudoChoice, confirmed: bool) -> RunOptions {
    RunOptions {
        sudo: sudo.into_sudo(),
        confirmed,
        ..RunOptions::default()
    }
}

/// The checked plan for the UI's review step.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChangeReview {
    pub risk: ChangeRisk,
    /// The tool commands, exactly as they will run.
    pub commands: Vec<String>,
    /// The rollback commands for firewalld (others restore a saved copy).
    pub rollback: Vec<String>,
    pub ssh: SshContext,
}

/// Whether a NEW TCP connection to the SSH server still opens from here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ReachState {
    Reachable,
    Unreachable,
    /// Through a jump host: not testable from here.
    NotTestable,
}

impl Core {
    pub async fn firewall_overview(&self, session_id: &str) -> CoreResult<FirewallOverview> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &FIREWALL_DETECT,
                detect_script(),
                RunOptions::default(),
            )
            .await?;
        Ok(parse_detect(&out.stdout))
    }

    pub async fn firewall_rules(
        &self,
        session_id: &str,
        backend: FirewallBackend,
        sudo: SudoChoice,
    ) -> CoreResult<FirewallRules> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &FIREWALL_RULES,
                rules_script(backend),
                opts(sudo, false),
            )
            .await?;
        parse_rules(backend, &out.stdout, out.truncated, now_ms())
    }

    /// Reads, plans and lints a change: what the review step shows.
    async fn firewall_prepare(
        &self,
        session_id: &str,
        backend: FirewallBackend,
        change: &FirewallChange,
        sudo: &SudoChoice,
    ) -> CoreResult<(ChangePlan, ChangeReview)> {
        let overview = self.firewall_overview(session_id).await?;
        let rules = self
            .firewall_rules(session_id, backend, sudo.clone())
            .await?;
        let (plan, added) = plan(backend, &rules, change)?;
        let managed_by_other = overview.managing.is_some_and(|m| m != backend);
        let risk = spec::assess(&rules, change, added, &overview.ssh, managed_by_other);
        let review = ChangeReview {
            risk,
            commands: plan.preview(),
            rollback: plan.inverse.iter().rev().map(Cmd::line).collect(),
            ssh: overview.ssh,
        };
        Ok((plan, review))
    }

    pub async fn firewall_review(
        &self,
        session_id: &str,
        backend: FirewallBackend,
        change: FirewallChange,
        sudo: SudoChoice,
    ) -> CoreResult<ChangeReview> {
        Ok(self
            .firewall_prepare(session_id, backend, &change, &sudo)
            .await?
            .1)
    }

    /// Makes the change with a rollback in `seconds` unless confirmed.
    pub async fn firewall_apply(
        &self,
        session_id: &str,
        backend: FirewallBackend,
        change: FirewallChange,
        seconds: u32,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ChangeOutcome> {
        if !(MIN_WINDOW..=MAX_WINDOW).contains(&seconds) {
            return Err(CoreError::invalid("seconds", "30–600"));
        }
        let (plan, review) = self
            .firewall_prepare(session_id, backend, &change, &sudo)
            .await?;
        if review.risk.level == RiskLevel::Block {
            return Err(CoreError::domain_with(
                "firewall.lockout",
                "this change would block new SSH connections to the server",
                serde_json::to_value(&review.risk)
                    .map_err(|e| CoreError::Internal(e.to_string()))?,
            ));
        }
        let token = new_token();
        let script = apply_script(backend, &token, seconds, &plan)?;
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &FIREWALL_APPLY,
                script,
                opts(sudo, confirmed),
            )
            .await?;
        let mut o = parse_outcome(&out.stdout, &token);
        if o.state == ChangeState::Busy {
            o.token = first(&sections(&out.stdout), "busy")
                .and_then(|l| l.split_whitespace().next().map(str::to_owned));
        }
        if o.state == ChangeState::Unknown {
            let text = format!("{}{}", out.stdout, out.stderr);
            if denied(&text) || text.contains("@nodir") {
                return Err(CoreError::domain(
                    "firewall.denied",
                    "changing the firewall needs root: use sudo",
                ));
            }
            if text.contains("@nosnapshot") {
                return Err(CoreError::domain(
                    "firewall.no_snapshot",
                    "the current rules could not be saved, so nothing was changed",
                ));
            }
        }
        o.risk = Some(review.risk);
        o.commands = review.commands;
        Ok(o)
    }

    /// Keeps the change (and, for firewalld, makes it permanent).
    pub async fn firewall_confirm(
        &self,
        session_id: &str,
        token: &str,
        sudo: SudoChoice,
    ) -> CoreResult<ChangeOutcome> {
        // The user's click in the countdown is the confirmation.
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &FIREWALL_CONFIRM,
                confirm_script(token)?,
                opts(sudo, true),
            )
            .await?;
        Ok(parse_outcome(&out.stdout, token))
    }

    /// Restores the saved state now.
    pub async fn firewall_rollback(
        &self,
        session_id: &str,
        token: &str,
        sudo: SudoChoice,
    ) -> CoreResult<ChangeOutcome> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &FIREWALL_ROLLBACK,
                rollback_script(token)?,
                opts(sudo, true),
            )
            .await?;
        Ok(parse_outcome(&out.stdout, token))
    }

    /// A fresh TCP connection to the SSH server of `session_id`.
    pub async fn firewall_probe_ssh(&self, session_id: &str) -> CoreResult<ReachState> {
        let info = self.sessions().get(session_id)?;
        let crate::session::SessionKind::Ssh {
            host,
            port,
            via_jump,
            team_gateway,
            ..
        } = info.kind
        else {
            return Err(CoreError::domain(
                "remote.not_ssh",
                "server tools need an SSH session",
            ));
        };
        // Through a jump host or the team's gateway the server is not
        // dialled from here (a gateway-only server must not be).
        if via_jump || team_gateway.is_some() {
            return Ok(ReachState::NotTestable);
        }
        let connect = tokio::net::TcpStream::connect((host.as_str(), port));
        Ok(
            match tokio::time::timeout(Duration::from_secs(6), connect).await {
                Ok(Ok(_)) => ReachState::Reachable,
                _ => ReachState::Unreachable,
            },
        )
    }

    /// The ruleset text to a file the user picked.
    pub async fn firewall_export_local(
        &self,
        text: String,
        dest: std::path::PathBuf,
    ) -> CoreResult<()> {
        if !dest.is_absolute() {
            return Err(CoreError::invalid("path", "must be an absolute path"));
        }
        if text.len() > 32 * 1024 * 1024 {
            return Err(CoreError::invalid("text", "is too large"));
        }
        tokio::task::spawn_blocking(move || std::fs::write(&dest, text))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .map_err(|e| CoreError::domain("firewall.export_failed", e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::shell::SudoWrap;
    use parse::{RuleAction, RuleDirection};

    fn fx(name: &str) -> String {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/remote/firewall/fixtures")
            .join(name);
        std::fs::read_to_string(p).unwrap()
    }

    #[test]
    fn detection() {
        let out = "@ssh\n192.0.2.7 51234 10.0.0.5 22\n@uid\n1000\n@tools\nufw\nnft\niptables\nip6tables\niptables-save\nsystemd-run\nsystemd\n\
@ufwconf\nENABLED=yes\n@firewalld\ninactive\n@nftsvc\ninactive\n@ufwv\nufw 0.36.2\n@fwdv\n@nftv\nnftables v1.0.9 (Old Doc Yak #3)\n\
@iptv\niptables v1.8.10 (nf_tables)\n@pending\nabcdef0123456789 ufw 1796700060\n@now\n1796700000\n@end\n";
        let o = parse_detect(out);
        assert_eq!(o.managing, Some(FirewallBackend::Ufw));
        assert_eq!(o.backends.len(), 3);
        assert!(o.backends[0].active);
        assert_eq!(o.ssh.server_port, Some(22));
        assert!(!o.root);
        assert!(o.systemd_watchdog);
        let p = o.pending.unwrap();
        assert_eq!(p.seconds_left, 60);
        assert_eq!(p.backend, FirewallBackend::Ufw);
        // Legacy iptables without ufw/firewalld: iptables manages.
        let legacy = "@tools\nnft\niptables\niptables-save\n@iptv\niptables v1.8.9 (legacy)\n@pending\n@now\n1\n@end\n";
        assert_eq!(
            parse_detect(legacy).managing,
            Some(FirewallBackend::Iptables)
        );
        assert_eq!(parse_detect("@tools\n@end\n").managing, None);
        // A stale marker (a reboot killed the watchdog) is ignored.
        assert!(parse_pending(Some("abcdef0123456789 ufw 100"), Some(1000)).is_none());
        assert!(parse_pending(Some("x ufw 100"), Some(1)).is_none());
    }

    #[test]
    fn rules_errors() {
        let e = parse_rules(
            FirewallBackend::Ufw,
            "@numbered\nERROR: You need to be root to run this script\n@verbose\n@end\n",
            false,
            0,
        )
        .unwrap_err();
        assert_eq!(e.code(), "firewall.denied");
        let e = parse_rules(FirewallBackend::Nftables, "@json\nnetlink: Error: cache initialization failed: Operation not permitted\n@text\n@end\n", false, 0).unwrap_err();
        assert_eq!(e.code(), "firewall.denied");
        assert_eq!(
            parse_rules(FirewallBackend::Iptables, "@notool\n", false, 0)
                .unwrap_err()
                .code(),
            "firewall.no_tool"
        );
        let ok = parse_rules(
            FirewallBackend::Nftables,
            &format!(
                "@json\n{}\n@text\n{}\n@end\n",
                fx("nft-json.txt"),
                fx("nft-a.txt")
            ),
            false,
            0,
        )
        .unwrap();
        assert_eq!(ok.rules.len(), 12);
    }

    #[test]
    fn planning() {
        let rules = parse::parse_ufw(&fx("ufw-numbered.txt"), &fx("ufw-verbose.txt"), 0);
        let (p, _) = plan(
            FirewallBackend::Ufw,
            &rules,
            &FirewallChange::Delete {
                rule_id: "3".into(),
            },
        )
        .unwrap();
        assert_eq!(
            p.stale_check,
            Some((3, "5432/tcp ALLOW IN 10.0.0.0/8 # postgres from LAN".into()))
        );
        assert_eq!(p.preview(), ["ufw --force delete 3"]);
        let spec = RuleSpec {
            direction: RuleDirection::In,
            action: RuleAction::Allow,
            protocol: Some("tcp".into()),
            ports: Some("8443".into()),
            source: None,
            destination: None,
            interface: None,
            comment: None,
            target: None,
            position: None,
        };
        let (p, added) = plan(
            FirewallBackend::Ufw,
            &rules,
            &FirewallChange::Replace {
                rule_id: "15".into(),
                spec: spec.clone(),
            },
        )
        .unwrap();
        assert_eq!(
            p.preview(),
            [
                "ufw --force delete 15",
                "ufw allow in proto tcp from any to any port 8443"
            ]
        );
        assert!(added.is_some());
        assert_eq!(
            plan(
                FirewallBackend::Ufw,
                &rules,
                &FirewallChange::Delete {
                    rule_id: "99".into()
                }
            )
            .unwrap_err()
            .code(),
            "firewall.stale"
        );

        let ipt = parse::parse_iptables(&fx("iptables-save-legacy.txt"), "", 0);
        let (p, _) = plan(
            FirewallBackend::Iptables,
            &ipt,
            &FirewallChange::Delete {
                rule_id: "ipv4/filter/INPUT/4".into(),
            },
        )
        .unwrap();
        assert_eq!(p.preview(), ["iptables -t filter -D INPUT 4"]);
        assert_eq!(
            p.stale_check.unwrap().1,
            "-A INPUT -s 10.0.0.0/8 -p tcp -m tcp --dport 5432 -j ACCEPT"
        );

        let nft = parse::parse_nft(&fx("nft-json.txt"), &fx("nft-a.txt"), false, 0).unwrap();
        let mut s = spec.clone();
        s.target = Some("inet/filter/input".into());
        s.position = Some(3);
        let (p, _) = plan(
            FirewallBackend::Nftables,
            &nft,
            &FirewallChange::Add { spec: s },
        )
        .unwrap();
        assert_eq!(
            p.preview(),
            ["nft insert rule inet filter input position 7 tcp dport 8443 accept"]
        );
        assert_eq!(p.nft_table, Some(("inet".into(), "filter".into())));

        let fwd = parse::parse_firewalld(&fx("firewalld-list-all-zones.txt"), "public", true, 0);
        let (p, _) = plan(
            FirewallBackend::Firewalld,
            &fwd,
            &FirewallChange::Add { spec: spec.clone() },
        )
        .unwrap();
        assert_eq!(
            p.preview(),
            [
                "firewall-cmd --zone public --add-rich-rule 'rule port port=\"8443\" protocol=\"tcp\" accept'"
            ]
        );
        assert_eq!(
            p.persist[0].line(),
            "firewall-cmd --permanent --zone public --add-rich-rule 'rule port port=\"8443\" protocol=\"tcp\" accept'"
        );
        let (p, _) = plan(
            FirewallBackend::Firewalld,
            &fwd,
            &FirewallChange::Delete {
                rule_id: "public/port/8080/tcp".into(),
            },
        )
        .unwrap();
        assert_eq!(
            p.preview(),
            ["firewall-cmd --zone public --remove-port 8080/tcp"]
        );
        assert_eq!(
            p.inverse[0].line(),
            "firewall-cmd --zone public --add-port 8080/tcp"
        );
        assert!(
            plan(
                FirewallBackend::Nftables,
                &nft,
                &FirewallChange::SetEnabled { enabled: true }
            )
            .is_err()
        );
    }

    #[test]
    fn scripts_build_and_parse_with_sh() {
        let rules = parse::parse_ufw(&fx("ufw-numbered.txt"), &fx("ufw-verbose.txt"), 0);
        let (p, _) = plan(
            FirewallBackend::Ufw,
            &rules,
            &FirewallChange::Delete {
                rule_id: "3".into(),
            },
        )
        .unwrap();
        let token = new_token();
        check_token(&token).unwrap();
        for (b, plan) in [
            (FirewallBackend::Ufw, p),
            (FirewallBackend::Firewalld, {
                let fwd =
                    parse::parse_firewalld(&fx("firewalld-list-all-zones.txt"), "public", true, 0);
                plan(
                    FirewallBackend::Firewalld,
                    &fwd,
                    &FirewallChange::Delete {
                        rule_id: "public/service/ssh".into(),
                    },
                )
                .unwrap()
                .0
            }),
        ] {
            let s = apply_script(b, &token, 60, &plan).unwrap();
            let line = s.command_line(SudoWrap::Password).unwrap();
            // Syntax check only (`sh -n`): nothing runs.
            #[cfg(unix)]
            {
                let body = format!("LC_ALL=C; export LC_ALL; {}", s.body());
                let out = std::process::Command::new("sh")
                    .arg("-n")
                    .arg("-c")
                    .arg(&body)
                    .output()
                    .unwrap();
                assert!(
                    out.status.success(),
                    "{}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            assert!(line.starts_with("sudo -S -p '' -- sh -c "));
        }
        for s in [
            confirm_script(&token).unwrap(),
            rollback_script(&token).unwrap(),
        ] {
            #[cfg(not(unix))]
            let _ = s;
            #[cfg(unix)]
            {
                let out = std::process::Command::new("sh")
                    .arg("-n")
                    .arg("-c")
                    .arg(s.body())
                    .output()
                    .unwrap();
                assert!(out.status.success());
            }
        }
        assert!(confirm_script("../../etc").is_err());
        assert!(apply_script(FirewallBackend::Ufw, "x", 60, &ChangePlan::default()).is_err());
    }

    #[test]
    fn outcomes() {
        let t = "abcdef0123456789";
        let o = parse_outcome(
            "@watchdog\nsystemd\n@output\nRule deleted\n@applied\n1796700060\n@end\n",
            t,
        );
        assert_eq!(o.state, ChangeState::Applied);
        assert_eq!(o.deadline, Some(1_796_700_060_000));
        assert_eq!(o.watchdog.as_deref(), Some("systemd"));
        assert_eq!(o.output, "Rule deleted");
        assert_eq!(
            parse_outcome("@busy\nx ufw 1\n", t).state,
            ChangeState::Busy
        );
        assert_eq!(parse_outcome("@stale\n", t).state, ChangeState::Stale);
        assert_eq!(
            parse_outcome(
                "@watchdog\nsleep\n@output\nERROR: bad port\n@failed\n@end\n",
                t
            )
            .state,
            ChangeState::Failed
        );
        assert_eq!(
            parse_outcome("@output\n@confirmed\n@end\n", t).state,
            ChangeState::Confirmed
        );
        assert_eq!(
            parse_outcome("@rolledback\nlog\n@end\n", t).state,
            ChangeState::RolledBack
        );
        assert_eq!(parse_outcome("", t).state, ChangeState::Unknown);
    }
}

/// Writes real scripts for a live check in a throwaway container
/// (`JT_FW_DUMP=/dir cargo test … -- --ignored dump_scripts`): see ADR-0026.
#[cfg(test)]
mod live {
    use super::*;
    use crate::remote::shell::SudoWrap;
    use parse::{RuleAction, RuleDirection};

    #[test]
    #[ignore = "writes scripts for a manual container check"]
    fn dump_scripts() {
        let dir = std::path::PathBuf::from(std::env::var("JT_FW_DUMP").expect("JT_FW_DUMP"));
        let spec = |target: Option<&str>, port: &str| RuleSpec {
            direction: RuleDirection::In,
            action: RuleAction::Deny,
            protocol: Some("tcp".into()),
            ports: Some(port.into()),
            source: None,
            destination: None,
            interface: None,
            comment: Some("jt live".into()),
            target: target.map(Into::into),
            position: None,
        };
        let empty = |b| FirewallRules::empty(b, "", false, 0);
        for (i, (b, s)) in [
            (FirewallBackend::Ufw, spec(None, "2323")),
            (
                FirewallBackend::Nftables,
                spec(Some("inet/filter/input"), "2324"),
            ),
            (
                FirewallBackend::Iptables,
                spec(Some("filter/INPUT"), "2325"),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let (p, _) = plan(b, &empty(b), &FirewallChange::Add { spec: s }).unwrap();
            // a: left to the watchdog, b: confirmed, c: rolled back by hand.
            for letter in ['a', 'b', 'c'] {
                let token = format!("00000000000000{letter}{i}");
                for (name, script) in [
                    ("apply", apply_script(b, &token, 30, &p).unwrap()),
                    ("confirm", confirm_script(&token).unwrap()),
                    ("rollback", rollback_script(&token).unwrap()),
                ] {
                    std::fs::write(
                        dir.join(format!("{}-{letter}-{name}.sh", b.as_str())),
                        script.command_line(SudoWrap::Password).unwrap(),
                    )
                    .unwrap();
                }
            }
        }
    }
}
