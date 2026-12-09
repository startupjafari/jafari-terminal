//! sshd's log lines → [`SshdEvent`]s: the authoritative access trail of a
//! team server (threat T12: what the server itself saw, not what a client
//! reported).
//!
//! Reported:
//! - `accepted` — every successful login. With a certificate the event has
//!   its key id and serial. A login **without** a certificate (password, a
//!   key in `authorized_keys`) has an empty key id and the method in
//!   `reason`: access that went around the team is exactly what an auditor
//!   wants to see.
//! - `rejected` — refused certificates only (revoked, expired, principal
//!   not allowed, wrong source address). Password guessing and unknown
//!   users are the internet's background noise and are not reported.
//! - `closed` — the end of a session, with the key id of its login when the
//!   agent saw that login. Two lines can announce it: PAM's `session closed
//!   for user …`, written by the same root process that logged the login,
//!   and sshd's `Disconnected from user …`, written by the session's
//!   unprivileged process. Whichever comes first closes the session; the
//!   other is then silent.
//!
//! sshd explains a refused certificate on one line (`error: Certificate
//! invalid: expired`) and names the user and address on another, of the
//! same process; the [`Correlator`] joins them by pid.
//!
//! With a process table ([`Correlator::with_witness`]) every login is tied
//! to its sshd process ([`crate::proc`]): the session table then says which
//! process to end when a certificate is revoked ([`crate::terminate`]), a
//! session whose process is gone is closed even when its last log line
//! never arrived, and — for a log any local user can write to — lines that
//! no sshd process stands behind are marked ([`UNVERIFIED`]).
//!
//! Text in these lines is partly chosen by whoever connects (user names of
//! failed logins, key ids of foreign certificates). Lines for invalid users
//! are dropped, user names are taken up to the first separator, and nothing
//! parsed here is ever executed or used as a path.

use std::collections::HashMap;
use std::sync::Arc;

use jafari_team_proto::SshdEvent;
use serde::{Deserialize, Serialize};

use crate::proc::{self, ProcTable};
use crate::timeutil;

pub const KIND_ACCEPTED: &str = "accepted";
pub const KIND_REJECTED: &str = "rejected";
pub const KIND_CLOSED: &str = "closed";

/// In the `reason` of an `accepted` event read from a syslog file: no sshd
/// process stands behind the line. Either the session was over before the
/// agent looked (a second or less), or a local user wrote the line.
pub const UNVERIFIED: &str = "unverified log line";
/// `reason` of a `closed` event for a session whose process ended without
/// a closing line in the log.
pub const CLOSED_UNSEEN: &str = "session process is gone; its end was not in the log";
/// A close line is believed only once the process is gone; one whose
/// process is still there after this long was not written by sshd.
const CLOSING_SECS: i64 = 15;

/// A refusal waits this long for the line that names its user.
const PENDING_SECS: i64 = 120;
const PENDING_MAX: usize = 1024;
const SESSIONS_MAX: usize = 4096;
const REASON_MAX: usize = 200;

/// One log record of an sshd process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogLine<'a> {
    /// Unix seconds.
    pub at: i64,
    pub pid: Option<u32>,
    pub message: &'a str,
}

/// A login whose end has not been seen yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenSession {
    pub ip: String,
    pub port: u32,
    pub os_user: String,
    pub key_id: String,
    pub serial: Option<u64>,
    pub at: i64,
    /// The sshd process that logged the login (it also logs PAM's close).
    #[serde(default)]
    pub pid: Option<u32>,
    /// `SHA256:…` of the key of the login (for a certificate: of the key it
    /// certifies); empty for a password.
    #[serde(default)]
    pub key_fp: String,
    /// `SHA256:…` of the certificate's CA; empty without a certificate.
    #[serde(default)]
    pub ca_fp: String,
    /// Start time of `pid` (clock ticks since boot), read when the login
    /// was seen. Only a session that has it can be ended by the agent.
    #[serde(default)]
    pub start_ticks: Option<u64>,
    /// A close line was read at this time while the process was still there.
    #[serde(default)]
    pub closing: Option<i64>,
    /// The process was found gone once; the next look closes the session
    /// if its close line has still not arrived.
    #[serde(skip)]
    pub gone: bool,
}

impl OpenSession {
    /// The credential of this login, for a look-up in the revocation list.
    pub fn credential(&self) -> crate::krl::Credential<'_> {
        crate::krl::Credential {
            key_fingerprint: &self.key_fp,
            ca_fingerprint: &self.ca_fp,
            key_id: &self.key_id,
            serial: self.serial,
        }
    }
}

/// How a [`Correlator`] uses the process table.
#[derive(Clone)]
pub struct Witness {
    pub table: Arc<dyn ProcTable>,
    /// The log can be written by local users (a syslog file): logins without
    /// an sshd process behind them are marked, a close is believed only
    /// when the process is gone, and a second login line of a live session
    /// is ignored.
    pub forgeable_log: bool,
}

impl std::fmt::Debug for Witness {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Witness")
            .field("forgeable_log", &self.forgeable_log)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
struct Pending {
    at: i64,
    reason: String,
}

/// Joins sshd's lines into events. The open sessions are part of the
/// follower's persisted state; pending refusals live in memory only.
#[derive(Debug, Default)]
pub struct Correlator {
    pending: HashMap<u32, Vec<Pending>>,
    sessions: Vec<OpenSession>,
    witness: Option<Witness>,
    /// Certificate logins since the last [`Correlator::take_cert_logins`]:
    /// CA fingerprint and time.
    cert_logins: Vec<(String, i64)>,
}

fn token(rest: &mut &str) -> Option<String> {
    let s = rest.trim_start();
    let end = s.find(char::is_whitespace).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    *rest = &s[end..];
    Some(s[..end].to_owned())
}

fn looks_like_address(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, '.' | ':' | '%'))
}

fn looks_like_user(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// `USER ADDRESS port PORT`, as sshd names the peer of a connection.
fn user_address_port(text: &str) -> Option<(String, String, u32)> {
    let mut rest = text;
    let user = token(&mut rest)?;
    let ip = token(&mut rest)?;
    let port = (token(&mut rest)? == "port")
        .then(|| token(&mut rest))
        .flatten()?
        .trim_end_matches(':')
        .parse()
        .ok()?;
    (looks_like_user(&user) && looks_like_address(&ip)).then_some((user, ip, port))
}

#[derive(Debug, PartialEq, Eq)]
struct AuthLine {
    accepted: bool,
    method: String,
    user: String,
    ip: String,
    port: u32,
    /// Key id and serial when a certificate was presented.
    cert: Option<(String, u64)>,
    /// `SHA256:…` of the key, when sshd named one.
    key_fp: String,
    /// `SHA256:…` of the certificate's CA.
    ca_fp: String,
}

fn looks_like_fingerprint(s: &str) -> bool {
    s.strip_prefix("SHA256:").is_some_and(|b64| {
        (40..=48).contains(&b64.len())
            && b64
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/'))
    })
}

/// The key fingerprint of `KEYTYPE SHA256:… …`.
fn key_fingerprint(info: &str) -> String {
    info.split(' ')
        .nth(1)
        .filter(|fp| looks_like_fingerprint(fp))
        .unwrap_or_default()
        .to_owned()
}

/// The CA fingerprint of `… CA KEYTYPE SHA256:…` (the end of the line, so a
/// key id cannot imitate it).
fn ca_fingerprint(info: &str) -> String {
    info.rfind(" CA ")
        .map(|at| &info[at + 4..])
        .and_then(|ca| ca.split(' ').nth(1))
        .filter(|fp| looks_like_fingerprint(fp))
        .unwrap_or_default()
        .to_owned()
}

/// `ED25519-CERT SHA256:… ID <key id> (serial N) CA ED25519 SHA256:…`.
fn cert_info(info: &str) -> Option<(String, u64)> {
    if !info.split(' ').next()?.ends_with("-CERT") {
        return None;
    }
    let after_id = &info[info.find(" ID ")? + 4..];
    let ca = after_id.rfind(" CA ")?;
    let serial_at = after_id[..ca].rfind(" (serial ")?;
    let serial = after_id[serial_at + 9..ca]
        .strip_suffix(')')?
        .parse()
        .ok()?;
    let key_id = &after_id[..serial_at];
    (!key_id.is_empty() && key_id.len() <= 256 && !key_id.chars().any(char::is_control))
        .then(|| (key_id.to_owned(), serial))
}

/// `Accepted|Failed METHOD for USER from ADDRESS port PORT ssh2[: KEY]`.
/// Lines for invalid users are not parsed: their user name is free text.
fn auth_line(message: &str) -> Option<AuthLine> {
    let (verb, rest) = message.split_once(' ')?;
    let accepted = match verb {
        "Accepted" => true,
        "Failed" => false,
        _ => return None,
    };
    let (method, rest) = rest.split_once(" for ")?;
    if method.contains(' ') || rest.starts_with("invalid user ") {
        return None;
    }
    let (user, rest) = rest.split_once(" from ")?;
    let (ip, rest) = rest.split_once(" port ")?;
    let (port, rest) = rest.split_once(' ').unwrap_or((rest, ""));
    let info = rest.strip_prefix("ssh2")?;
    if !looks_like_user(user) || !looks_like_address(ip) {
        return None;
    }
    let key = info.strip_prefix(": ");
    let cert = key.and_then(cert_info);
    Some(AuthLine {
        accepted,
        method: method.to_owned(),
        user: user.to_owned(),
        ip: ip.to_owned(),
        port: port.parse().ok()?,
        key_fp: key.map(key_fingerprint).unwrap_or_default(),
        ca_fp: match (&cert, key) {
            (Some(_), Some(info)) => ca_fingerprint(info),
            _ => String::new(),
        },
        cert,
    })
}

fn clip(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .take(REASON_MAX)
        .collect()
}

/// sshd's explanation of a refused certificate, when `message` is one.
fn refusal_reason(message: &str) -> Option<String> {
    if let Some(rest) = message.strip_prefix("Authentication key ") {
        // `Authentication key ED25519-CERT SHA256:… revoked by file /path`
        let (key, _) = rest.split_once(" revoked by file ")?;
        return Some(clip(&format!("revoked: {key}")));
    }
    (message.starts_with("Certificate invalid: ")
        || message.starts_with("Certificate does not contain an authorized principal")
        || message.starts_with("Certificate source-address")
        || message.starts_with("Certificate lacks principal list")
        || message.starts_with("Refused by certificate options"))
    .then(|| clip(message))
}

const SESSION_END: [&str; 4] = [
    "Disconnected from user ",
    "Connection closed by user ",
    "Connection reset by user ",
    "Timeout, client not responding from user ",
];

impl Correlator {
    pub fn new(mut sessions: Vec<OpenSession>) -> Self {
        sessions.truncate(SESSIONS_MAX);
        Self {
            pending: HashMap::new(),
            sessions,
            witness: None,
            cert_logins: Vec::new(),
        }
    }

    /// Ties logins to their sshd processes through `witness`.
    pub fn with_witness(mut self, witness: Witness) -> Self {
        self.witness = Some(witness);
        self
    }

    /// Certificate logins (CA fingerprint, time) seen since the last call.
    /// From a forgeable log only those with an sshd process behind them.
    pub fn take_cert_logins(&mut self) -> Vec<(String, i64)> {
        std::mem::take(&mut self.cert_logins)
    }

    fn forgeable(&self) -> bool {
        self.witness.as_ref().is_some_and(|w| w.forgeable_log)
    }

    /// Is the process of `session` still the one that logged its login?
    /// `None` when that cannot be said (no process table, no identity).
    fn alive(&self, session: &OpenSession) -> Option<bool> {
        let witness = self.witness.as_ref()?;
        let pid = session.pid?;
        let Some(start) = session.start_ticks else {
            // Never identified: all that can be said is that a pid nobody
            // has any more is not this session's.
            return proc::inspect(witness.table.as_ref(), pid)
                .is_none()
                .then_some(false);
        };
        Some(proc::same_session(witness.table.as_ref(), pid, &session.os_user, start).is_ok())
    }

    /// Ends session `index` because of a close line at `at` — unless the
    /// log is forgeable and the session's process is still there: then the
    /// line is only noted, and [`Correlator::settle`] decides.
    fn close(&mut self, index: usize, at: i64) -> Option<OpenSession> {
        if self.forgeable() && self.alive(&self.sessions[index]) == Some(true) {
            let session = &mut self.sessions[index];
            session.closing.get_or_insert(at);
            return None;
        }
        Some(self.sessions.remove(index))
    }

    /// Sessions against the process table: a session whose process is gone
    /// is closed (at the time of its close line, when one was read); a
    /// close line whose process outlived it is forgotten. Without a process
    /// table nothing happens.
    pub fn settle(&mut self, now: i64) -> Vec<SshdEvent> {
        let mut out = Vec::new();
        if self.witness.is_none() {
            return out;
        }
        let mut index = 0;
        while index < self.sessions.len() {
            match self.alive(&self.sessions[index]) {
                // The close line of a process that has just exited may
                // still be on its way: give it until the next look.
                Some(false)
                    if self.sessions[index].closing.is_none() && !self.sessions[index].gone =>
                {
                    self.sessions[index].gone = true;
                }
                Some(false) => {
                    let s = self.sessions.remove(index);
                    let (at, reason) = match s.closing {
                        Some(at) => (at, ""),
                        None => (now, CLOSED_UNSEEN),
                    };
                    out.push(event(
                        at,
                        KIND_CLOSED,
                        &s.os_user,
                        &s.key_id,
                        s.serial,
                        &s.ip,
                        reason,
                    ));
                    continue;
                }
                Some(true) => {
                    let s = &mut self.sessions[index];
                    if s.closing
                        .is_some_and(|at| now.saturating_sub(at) > CLOSING_SECS)
                    {
                        s.closing = None;
                    }
                }
                None => {}
            }
            index += 1;
        }
        out
    }

    /// Logins without a seen end, oldest first (persisted by the follower).
    pub fn sessions(&self) -> &[OpenSession] {
        &self.sessions
    }

    fn take_pending(&mut self, pid: u32) -> Vec<Pending> {
        self.pending.remove(&pid).unwrap_or_default()
    }

    fn add_pending(&mut self, pid: u32, pending: Pending, out: &mut Vec<SshdEvent>) {
        if self.pending.values().map(Vec::len).sum::<usize>() >= PENDING_MAX {
            // Never grow without bound: what waits goes out without a user.
            out.extend(self.flush_stale(i64::MAX));
        }
        self.pending.entry(pid).or_default().push(pending);
    }

    /// Refusals that never met the line naming their user are reported
    /// without one rather than lost.
    pub fn flush_stale(&mut self, now: i64) -> Vec<SshdEvent> {
        let mut out = Vec::new();
        self.pending.retain(|_, list| {
            list.retain(|p| {
                let stale = now.saturating_sub(p.at) > PENDING_SECS;
                if stale {
                    out.push(event(p.at, KIND_REJECTED, "", "", None, "", &p.reason));
                }
                !stale
            });
            !list.is_empty()
        });
        out.sort_by_key(|e| e.at);
        out
    }

    /// Records a login. False when the line was ignored: a forgeable log
    /// named the process of a session that is already recorded and alive.
    fn open(&mut self, session: OpenSession) -> bool {
        if self.forgeable()
            && session.start_ticks.is_some()
            && self
                .sessions
                .iter()
                .any(|s| s.pid == session.pid && s.start_ticks == session.start_ticks)
        {
            return false;
        }
        // The same peer or the same pid again means the earlier session
        // ended without the agent seeing it.
        self.sessions.retain(|s| {
            !(s.ip == session.ip && s.port == session.port)
                && !(s.pid.is_some() && s.pid == session.pid)
        });
        if self.sessions.len() >= SESSIONS_MAX {
            self.sessions.remove(0);
        }
        self.sessions.push(session);
        true
    }

    /// Events of one log line; unknown lines give none.
    pub fn feed(&mut self, line: &LogLine<'_>) -> Vec<SshdEvent> {
        let mut out = self.flush_stale(line.at);
        let pid = line.pid.unwrap_or(0);
        let message = line.message.trim();
        let message = message
            .strip_prefix("error: ")
            .or_else(|| message.strip_prefix("fatal: "))
            .unwrap_or(message);

        if let Some(auth) = auth_line(message) {
            let reasons = self.take_pending(pid);
            let (key_id, serial) = match &auth.cert {
                Some((id, serial)) => (id.as_str(), Some(*serial)),
                None => ("", None),
            };
            if auth.accepted {
                // Refusals earlier on this connection, then the login.
                for p in &reasons {
                    out.push(event(
                        p.at,
                        KIND_REJECTED,
                        &auth.user,
                        "",
                        None,
                        &auth.ip,
                        &p.reason,
                    ));
                }
                let mut reason = if auth.cert.is_some() {
                    String::new()
                } else {
                    format!("no certificate: {}", auth.method)
                };
                // Which process is this login? Without an answer the
                // session is reported but never ended by the agent.
                let identity = self.witness.as_ref().map(|w| match line.pid {
                    Some(pid) => proc::identify(w.table.as_ref(), pid, &auth.user, line.at),
                    None => Err("the line names no process".to_owned()),
                });
                let mut session = OpenSession {
                    ip: auth.ip.clone(),
                    port: auth.port,
                    os_user: auth.user.clone(),
                    key_id: key_id.to_owned(),
                    serial,
                    at: line.at,
                    pid: line.pid,
                    key_fp: auth.key_fp.clone(),
                    ca_fp: auth.ca_fp.clone(),
                    start_ticks: None,
                    closing: None,
                    gone: false,
                };
                let mut unverified = None;
                match identity {
                    Some(Ok(start)) => session.start_ticks = Some(start),
                    Some(Err(why)) if self.forgeable() => unverified = Some(why),
                    _ => {}
                }
                if !self.open(session) {
                    unverified = Some("a second login line of a live session".to_owned());
                }
                if let Some(why) = &unverified {
                    if !reason.is_empty() {
                        reason.push_str("; ");
                    }
                    reason.push_str(&format!("{UNVERIFIED} ({why})"));
                } else if auth.cert.is_some() && !auth.ca_fp.is_empty() {
                    self.cert_logins.push((auth.ca_fp.clone(), line.at));
                    if self.cert_logins.len() > 64 {
                        self.cert_logins.remove(0);
                    }
                }
                out.push(event(
                    line.at,
                    KIND_ACCEPTED,
                    &auth.user,
                    key_id,
                    serial,
                    &auth.ip,
                    &clip(&reason),
                ));
            } else if auth.cert.is_some() {
                let reason = reasons
                    .first()
                    .map_or("certificate rejected", |p| p.reason.as_str());
                out.push(event(
                    line.at,
                    KIND_REJECTED,
                    &auth.user,
                    key_id,
                    serial,
                    &auth.ip,
                    reason,
                ));
            } else {
                for p in &reasons {
                    out.push(event(
                        p.at,
                        KIND_REJECTED,
                        &auth.user,
                        "",
                        None,
                        &auth.ip,
                        &p.reason,
                    ));
                }
            }
            return out;
        }

        if let Some(reason) = refusal_reason(message) {
            self.add_pending(
                pid,
                Pending {
                    at: line.at,
                    reason,
                },
                &mut out,
            );
            return out;
        }

        // `Authentication tried for USER with valid certificate but not from
        // a permitted source address (ADDRESS).`
        if let Some(rest) = message.strip_prefix("Authentication tried for ") {
            if let Some((user, rest)) =
                rest.split_once(" with valid certificate but not from a permitted source address (")
            {
                let ip = rest.trim_end_matches('.').trim_end_matches(')');
                if looks_like_user(user) && looks_like_address(ip) {
                    self.take_pending(pid);
                    out.push(event(
                        line.at,
                        KIND_REJECTED,
                        user,
                        "",
                        None,
                        ip,
                        "certificate not permitted from this source address",
                    ));
                }
            }
            return out;
        }

        // The connection ends before authentication: whatever was refused
        // on it belongs to this user and address.
        let peer = message
            .split_once(" authenticating user ")
            .filter(|(before, _)| !before.contains(" user "))
            .map(|(_, rest)| rest)
            .or_else(|| {
                message
                    .strip_prefix("maximum authentication attempts exceeded for ")
                    .filter(|rest| !rest.starts_with("invalid user "))
            });
        if let Some(rest) = peer {
            let reasons = self.take_pending(pid);
            if reasons.is_empty() {
                return out;
            }
            let rest = rest.replacen(" from ", " ", 1);
            let (user, ip) = user_address_port(&rest)
                .map(|(user, ip, _)| (user, ip))
                .unwrap_or_default();
            for p in &reasons {
                out.push(event(p.at, KIND_REJECTED, &user, "", None, &ip, &p.reason));
            }
            return out;
        }

        if message.ends_with("[preauth]") {
            return out;
        }
        // `pam_unix(sshd:session): session closed for user USER`, from the
        // process that logged the login.
        if let Some((module, user)) = message.split_once("(sshd:session): session closed for user ")
        {
            let user = user.split_whitespace().next().unwrap_or_default();
            let known = self
                .sessions
                .iter()
                .position(|s| {
                    module.starts_with("pam_")
                        && s.pid.is_some()
                        && s.pid == line.pid
                        && s.os_user == user
                })
                .and_then(|i| self.close(i, line.at));
            if let Some(s) = known {
                out.push(event(
                    line.at,
                    KIND_CLOSED,
                    &s.os_user,
                    &s.key_id,
                    s.serial,
                    &s.ip,
                    "",
                ));
            }
            return out;
        }
        if let Some(rest) = SESSION_END.iter().find_map(|p| message.strip_prefix(p))
            && let Some((user, ip, port)) = user_address_port(rest)
        {
            let index = self
                .sessions
                .iter()
                .position(|s| s.ip == ip && s.port == port && s.os_user == user);
            match index {
                // A session of the table ends when [`Correlator::close`]
                // says so (at once, or when its process is gone).
                Some(i) => {
                    if let Some(s) = self.close(i, line.at) {
                        out.push(event(
                            line.at,
                            KIND_CLOSED,
                            &s.os_user,
                            &s.key_id,
                            s.serial,
                            &s.ip,
                            "",
                        ));
                    }
                }
                None => out.push(event(line.at, KIND_CLOSED, &user, "", None, &ip, "")),
            }
        }
        out
    }
}

fn event(
    at: i64,
    kind: &str,
    os_user: &str,
    key_id: &str,
    serial: Option<u64>,
    source_ip: &str,
    reason: &str,
) -> SshdEvent {
    SshdEvent {
        at,
        kind: kind.to_owned(),
        os_user: os_user.to_owned(),
        key_id: key_id.to_owned(),
        serial,
        source_ip: source_ip.to_owned(),
        reason: reason.to_owned(),
    }
}

/// True for the syslog tags of sshd's processes (`sshd-session` and
/// `sshd-auth` since OpenSSH 9.8 / 10.0).
pub fn is_sshd_tag(tag: &str) -> bool {
    matches!(tag, "sshd" | "sshd-session" | "sshd-auth")
}

/// One line of `/var/log/auth.log` or `/var/log/secure`, in either
/// timestamp format rsyslog writes:
///
/// ```text
/// 2026-12-09T15:11:12.123456+05:00 web1 sshd[812]: Accepted publickey for …
/// Dec  9 15:11:12 web1 sshd[812]: Accepted publickey for …
/// ```
///
/// `None` for anything that is not an sshd record. `utc_offset_secs` is the
/// server's zone, for the format that has none.
pub fn parse_syslog_line(line: &str, now: i64, utc_offset_secs: i64) -> Option<LogLine<'_>> {
    let mut rest = line;
    let first = token(&mut rest)?;
    let at = if first.as_bytes().first()?.is_ascii_digit() {
        timeutil::parse_rfc3339(&first)?
    } else {
        let day = token(&mut rest)?;
        let time = token(&mut rest)?;
        timeutil::parse_syslog_time(&first, &day, &time, now, utc_offset_secs)?
    };
    let _host = token(&mut rest)?;
    let tag = token(&mut rest)?;
    let tag = tag.strip_suffix(':')?;
    let (name, pid) = match tag.split_once('[') {
        Some((name, pid)) => (name, Some(pid.strip_suffix(']')?.parse().ok()?)),
        None => (tag, None),
    };
    if !is_sshd_tag(name) {
        return None;
    }
    Some(LogLine {
        at,
        pid,
        message: rest.strip_prefix(' ').unwrap_or(rest),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCEPTED_CERT: &str = "Accepted publickey for deploy from 172.17.0.1 port 41464 ssh2: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s ID alice@acme/laptop-1/1001 (serial 1001) CA ED25519 SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s";

    fn line(at: i64, pid: u32, message: &str) -> LogLine<'_> {
        LogLine {
            at,
            pid: Some(pid),
            message,
        }
    }

    fn feed_all(c: &mut Correlator, lines: &[(i64, u32, &str)]) -> Vec<SshdEvent> {
        lines
            .iter()
            .flat_map(|(at, pid, m)| c.feed(&line(*at, *pid, m)))
            .collect()
    }

    #[test]
    fn accepted_certificate_login_from_the_real_sshd_line() {
        let mut c = Correlator::default();
        let events = c.feed(&line(100, 812, ACCEPTED_CERT));
        assert_eq!(
            events,
            [SshdEvent {
                at: 100,
                kind: "accepted".into(),
                os_user: "deploy".into(),
                key_id: "alice@acme/laptop-1/1001".into(),
                serial: Some(1001),
                source_ip: "172.17.0.1".into(),
                reason: String::new(),
            }]
        );
        assert_eq!(c.sessions().len(), 1);
        assert_eq!(c.sessions()[0].port, 41464);
    }

    #[test]
    fn session_end_carries_the_key_id_of_its_login() {
        let mut c = Correlator::default();
        let events = feed_all(
            &mut c,
            &[
                (100, 812, ACCEPTED_CERT),
                (
                    101,
                    812,
                    "pam_unix(sshd:session): session opened for user deploy(uid=1000) by (uid=0)",
                ),
                (
                    160,
                    840,
                    "Received disconnect from 172.17.0.1 port 41464:11: disconnected by user",
                ),
                (
                    160,
                    840,
                    "Disconnected from user deploy 172.17.0.1 port 41464",
                ),
                (
                    160,
                    812,
                    "pam_unix(sshd:session): session closed for user deploy",
                ),
            ],
        );
        // One close, although two lines announce it.
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].kind, "closed");
        assert_eq!(events[1].key_id, "alice@acme/laptop-1/1001");
        assert_eq!(events[1].serial, Some(1001));
        assert_eq!(events[1].os_user, "deploy");
        assert_eq!(events[1].source_ip, "172.17.0.1");
        assert!(c.sessions().is_empty());

        // PAM's line alone (journald: the session process's own lines are
        // not trusted and never arrive) closes it too, by pid.
        let events = feed_all(
            &mut c,
            &[
                (300, 900, ACCEPTED_CERT),
                (
                    301,
                    901,
                    "pam_unix(sshd:session): session closed for user deploy",
                ),
                (
                    302,
                    900,
                    "pam_unix(sshd:session): session closed for user intern",
                ),
                (
                    303,
                    900,
                    "pam_unix(sshd:session): session closed for user deploy",
                ),
                (
                    304,
                    900,
                    "pam_unix(sshd:session): session closed for user deploy",
                ),
            ],
        );
        assert_eq!(events.len(), 2);
        assert_eq!((events[1].at, events[1].kind.as_str()), (303, "closed"));
        assert_eq!(events[1].key_id, "alice@acme/laptop-1/1001");
        assert_eq!(events[1].source_ip, "172.17.0.1");
        assert!(c.sessions().is_empty());

        // The end of a login the agent never saw still is an event.
        let events = c.feed(&line(
            200,
            9,
            "Connection closed by user intern 10.0.0.7 port 5022",
        ));
        assert_eq!(events.len(), 1);
        assert_eq!(
            (events[0].kind.as_str(), events[0].key_id.as_str()),
            ("closed", "")
        );
    }

    #[test]
    fn logins_without_a_certificate_are_reported_as_such() {
        let mut c = Correlator::default();
        let events = feed_all(
            &mut c,
            &[
                (
                    1,
                    1,
                    "Accepted password for root from 203.0.113.9 port 50022 ssh2",
                ),
                (
                    2,
                    2,
                    "Accepted publickey for git from 2001:db8::1 port 50023 ssh2: ED25519 SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
                ),
                (
                    3,
                    3,
                    "Accepted keyboard-interactive/pam for ops from 10.1.2.3 port 1 ssh2",
                ),
            ],
        );
        assert_eq!(events.len(), 3);
        assert!(
            events
                .iter()
                .all(|e| e.kind == "accepted" && e.key_id.is_empty() && e.serial.is_none())
        );
        assert_eq!(events[0].reason, "no certificate: password");
        assert_eq!(events[1].reason, "no certificate: publickey");
        assert_eq!(events[1].source_ip, "2001:db8::1");
        assert_eq!(events[2].reason, "no certificate: keyboard-interactive/pam");
    }

    #[test]
    fn password_guessing_and_invalid_users_are_not_events() {
        let mut c = Correlator::default();
        let events = feed_all(
            &mut c,
            &[
                (
                    1,
                    1,
                    "Failed password for root from 203.0.113.9 port 50022 ssh2",
                ),
                (
                    1,
                    1,
                    "Failed password for invalid user admin from 203.0.113.9 port 50022 ssh2",
                ),
                (1, 1, "Invalid user oracle from 203.0.113.9 port 50024"),
                (
                    1,
                    1,
                    "Connection closed by invalid user oracle 203.0.113.9 port 50024 [preauth]",
                ),
                (
                    1,
                    1,
                    "Connection closed by authenticating user root 203.0.113.9 port 50022 [preauth]",
                ),
                (
                    1,
                    1,
                    "Disconnected from authenticating user root 203.0.113.9 port 50022 [preauth]",
                ),
                (
                    1,
                    1,
                    "Failed publickey for deploy from 10.0.0.1 port 9 ssh2: ED25519 SHA256:abc",
                ),
                (
                    1,
                    1,
                    "PAM 2 more authentication failures; logname= uid=0 euid=0 tty=ssh ruser= rhost=203.0.113.9  user=root",
                ),
                (1, 1, "Server listening on 0.0.0.0 port 22."),
                (1, 1, "Received signal 15; terminating."),
                (
                    1,
                    1,
                    "Connection from 10.0.0.1 port 9 on 10.0.0.2 port 22 rdomain \"\"",
                ),
                (
                    1,
                    1,
                    "Postponed publickey for deploy from 10.0.0.1 port 9 ssh2 [preauth]",
                ),
                (1, 1, ""),
                (1, 1, "Accepted"),
                (1, 1, "Accepted publickey for"),
                (1, 1, "Accepted publickey for deploy from"),
                (
                    1,
                    1,
                    "Accepted publickey for deploy from 1.2.3.4 port notaport ssh2",
                ),
                (
                    1,
                    1,
                    "Accepted publickey for deploy from not/an/address port 5 ssh2",
                ),
                (1, 1, "Disconnected from user"),
                (1, 1, "Disconnected from user x"),
                (1, 1, "\u{0}\u{1b}[31m garbage \u{feff} ID  (serial ) CA"),
            ],
        );
        assert_eq!(events, []);
        assert!(c.sessions().is_empty());
    }

    #[test]
    fn a_forged_user_name_cannot_fake_a_certificate_login() {
        let mut c = Correlator::default();
        // `ssh 'x from 10.0.0.1 port 1 ssh2: ED25519-CERT … ID boss@acme/pc/1 (serial 1) CA …'@host`
        let forged = "Failed password for invalid user x from 10.0.0.1 port 1 ssh2: ED25519-CERT SHA256:a ID boss@acme/pc/1 (serial 1) CA ED25519 SHA256:b from 203.0.113.9 port 4000 ssh2";
        assert_eq!(c.feed(&line(1, 1, forged)), []);
        let forged = "Accepted publickey for invalid user x from 10.0.0.1 port 1 ssh2: ED25519-CERT SHA256:a ID boss@acme/pc/1 (serial 1) CA ED25519 SHA256:b";
        assert_eq!(c.feed(&line(1, 1, forged)), []);
    }

    #[test]
    fn revoked_certificate_is_joined_with_the_user_by_pid() {
        let mut c = Correlator::default();
        // LogLevel INFO: the reason and the peer are two lines of one process.
        let events = feed_all(
            &mut c,
            &[
                (
                    10,
                    900,
                    "error: Authentication key ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s revoked by file /etc/ssh/jafari-team/revoked.krl",
                ),
                (10, 901, "error: Certificate invalid: expired"),
                (
                    11,
                    900,
                    "Connection closed by authenticating user deploy 172.17.0.1 port 41470 [preauth]",
                ),
            ],
        );
        assert_eq!(events.len(), 1);
        let e = &events[0];
        assert_eq!(
            (e.kind.as_str(), e.os_user.as_str(), e.source_ip.as_str()),
            ("rejected", "deploy", "172.17.0.1")
        );
        assert_eq!(e.at, 10);
        assert_eq!(
            e.reason,
            "revoked: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s"
        );
        // Process 901 is still waiting for its peer.
        let events = c.feed(&line(
            12,
            901,
            "Disconnected from authenticating user intern 10.9.9.9 port 7 [preauth]",
        ));
        assert_eq!(events.len(), 1);
        assert_eq!(
            (events[0].os_user.as_str(), events[0].reason.as_str()),
            ("intern", "Certificate invalid: expired")
        );
    }

    #[test]
    fn verbose_failed_line_gives_the_key_id_and_takes_the_reason() {
        let mut c = Correlator::default();
        let events = feed_all(
            &mut c,
            &[
                (
                    10,
                    900,
                    "error: Certificate does not contain an authorized principal",
                ),
                (
                    10,
                    900,
                    "Failed publickey for deploy from 172.17.0.1 port 41470 ssh2: ED25519-CERT SHA256:XKTik ID bob@acme/laptop-2/1002 (serial 1002) CA ED25519 SHA256:yEEv8",
                ),
                (
                    11,
                    900,
                    "Connection closed by authenticating user deploy 172.17.0.1 port 41470 [preauth]",
                ),
            ],
        );
        assert_eq!(events.len(), 1);
        let e = &events[0];
        assert_eq!(e.kind, "rejected");
        assert_eq!(e.key_id, "bob@acme/laptop-2/1002");
        assert_eq!(e.serial, Some(1002));
        assert_eq!(
            e.reason,
            "Certificate does not contain an authorized principal"
        );

        // Without a reason line (certificate of an unknown CA).
        let events = c.feed(&line(20, 5, "Failed publickey for deploy from 10.0.0.1 port 9 ssh2: ED25519-CERT SHA256:q ID eve@other/pc/7 (serial 7) CA ED25519 SHA256:zzz"));
        assert_eq!(events[0].reason, "certificate rejected");
        assert_eq!(events[0].key_id, "eve@other/pc/7");
    }

    #[test]
    fn a_refusal_followed_by_another_login_method_reports_both() {
        let mut c = Correlator::default();
        let events = feed_all(
            &mut c,
            &[
                (10, 900, "error: Certificate invalid: not yet valid"),
                (
                    11,
                    900,
                    "Accepted password for deploy from 172.17.0.1 port 41470 ssh2",
                ),
            ],
        );
        assert_eq!(events.len(), 2);
        assert_eq!(
            (events[0].kind.as_str(), events[0].os_user.as_str()),
            ("rejected", "deploy")
        );
        assert_eq!(events[1].kind, "accepted");
    }

    #[test]
    fn source_address_refusal_and_too_many_attempts() {
        let mut c = Correlator::default();
        let events = c.feed(&line(5, 1, "Authentication tried for deploy with valid certificate but not from a permitted source address (198.51.100.4)."));
        assert_eq!(events.len(), 1);
        assert_eq!(
            (events[0].os_user.as_str(), events[0].source_ip.as_str()),
            ("deploy", "198.51.100.4")
        );
        let events = feed_all(
            &mut c,
            &[
                (
                    6,
                    2,
                    "error: Certificate invalid: name is not a listed principal",
                ),
                (
                    6,
                    2,
                    "error: maximum authentication attempts exceeded for deploy from 198.51.100.4 port 22022 ssh2 [preauth]",
                ),
            ],
        );
        assert_eq!(events.len(), 1);
        assert_eq!(
            (events[0].os_user.as_str(), events[0].source_ip.as_str()),
            ("deploy", "198.51.100.4")
        );
    }

    #[test]
    fn a_refusal_that_never_meets_its_user_is_still_reported() {
        let mut c = Correlator::default();
        assert_eq!(
            c.feed(&line(10, 900, "error: Certificate invalid: expired")),
            []
        );
        assert_eq!(c.flush_stale(60), []);
        let events = c.feed(&line(
            10 + PENDING_SECS + 1,
            1,
            "Server listening on :: port 22.",
        ));
        assert_eq!(events.len(), 1);
        assert_eq!((events[0].at, events[0].os_user.as_str()), (10, ""));
        assert_eq!(events[0].reason, "Certificate invalid: expired");
    }

    #[test]
    fn pending_refusals_and_sessions_are_bounded() {
        let mut c = Correlator::default();
        let mut events = Vec::new();
        for pid in 0..(PENDING_MAX as u32 + 10) {
            events.extend(c.feed(&line(1, pid, "error: Certificate invalid: expired")));
        }
        assert_eq!(events.len(), PENDING_MAX);
        for port in 0..(SESSIONS_MAX as u32 + 5) {
            let m = format!("Accepted password for u from 10.0.0.1 port {port} ssh2");
            c.feed(&line(2, port, &m));
        }
        assert_eq!(c.sessions().len(), SESSIONS_MAX);
        assert_eq!(c.sessions()[0].port, 5);
    }

    #[test]
    fn key_ids_with_odd_characters_are_parsed_from_the_right() {
        let info =
            "ED25519-CERT SHA256:a ID team lead (serial 3) x (serial 44) CA ED25519 SHA256:b";
        assert_eq!(cert_info(info), Some(("team lead (serial 3) x".into(), 44)));
        assert_eq!(cert_info("ED25519 SHA256:a"), None);
        assert_eq!(
            cert_info("ED25519-CERT SHA256:a ID x (serial z) CA ED25519 SHA256:b"),
            None
        );
        assert_eq!(cert_info("ED25519-CERT SHA256:a ID x"), None);
    }

    #[test]
    fn syslog_lines_in_both_timestamp_formats() {
        let now = 1_796_811_072; // 2026-12-09T10:11:12Z
        let modern = format!("2026-12-09T15:11:12.123456+05:00 web1 sshd[812]: {ACCEPTED_CERT}");
        let parsed = parse_syslog_line(&modern, now, 0).unwrap();
        assert_eq!((parsed.at, parsed.pid), (now, Some(812)));
        assert_eq!(parsed.message, ACCEPTED_CERT);

        let classic = format!("Dec  9 15:11:12 web1 sshd[812]: {ACCEPTED_CERT}");
        let parsed = parse_syslog_line(&classic, now, 5 * 3600).unwrap();
        assert_eq!((parsed.at, parsed.pid), (now, Some(812)));
        assert_eq!(parsed.message, ACCEPTED_CERT);

        let session =
            "Dec 10 01:02:03 web1 sshd-session[77]: Disconnected from user deploy 10.0.0.1 port 5";
        assert_eq!(parse_syslog_line(session, now, 0).unwrap().pid, Some(77));
        let no_pid = "Dec  9 15:11:12 web1 sshd: Server listening on 0.0.0.0 port 22.";
        assert_eq!(parse_syslog_line(no_pid, now, 0).unwrap().pid, None);

        for other in [
            "Dec  9 15:11:12 web1 sudo[5]: pam_unix(sudo:session): session opened for user root",
            "Dec  9 15:11:12 web1 CRON[5]: (root) CMD (true)",
            "Dec  9 15:11:12 web1 not-sshd[5]: Accepted password for root from 1.2.3.4 port 5 ssh2",
            "2026-12-09T15:11:12+05:00 web1 systemd-logind[1]: New session 4 of user deploy.",
            "",
            "   ",
            "garbage",
            "Dec  9",
            "Dec  9 15:11:12 web1",
            "Dec  9 15:11:12 web1 sshd[x]: hi",
            "9999-99-99T99:99:99Z web1 sshd[1]: hi",
            "\u{feff}\u{0}\u{0}",
        ] {
            assert_eq!(parse_syslog_line(other, now, 0), None, "{other:?}");
        }
    }

    // ── fingerprints, and the process table as a witness ──

    const CERT_KEY: &str = "SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s";
    const CERT_CA: &str = "SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s";

    #[test]
    fn a_login_carries_the_fingerprints_of_its_key_and_ca() {
        let mut c = Correlator::default();
        c.feed(&line(100, 812, ACCEPTED_CERT));
        let s = &c.sessions()[0];
        assert_eq!((s.key_fp.as_str(), s.ca_fp.as_str()), (CERT_KEY, CERT_CA));
        assert_eq!(c.take_cert_logins(), [(CERT_CA.to_owned(), 100)]);
        assert!(c.take_cert_logins().is_empty());

        // A plain key: its fingerprint, no CA, and no certificate login.
        c.feed(&line(
            101,
            813,
            "Accepted publickey for deploy from 10.0.0.9 port 5000 ssh2: ED25519 SHA256:oooooooooooooooooooooooooooooooooooooooooo0",
        ));
        let s = &c.sessions()[1];
        assert_eq!(
            s.key_fp,
            "SHA256:oooooooooooooooooooooooooooooooooooooooooo0"
        );
        assert_eq!(s.ca_fp, "");
        // A password: neither.
        c.feed(&line(
            102,
            814,
            "Accepted password for deploy from 10.0.0.9 port 5001 ssh2",
        ));
        assert_eq!(c.sessions()[2].key_fp, "");
        assert!(c.take_cert_logins().is_empty());

        // A key id that imitates the end of the line cannot set the CA.
        let forged = "Accepted publickey for deploy from 10.0.0.9 port 5002 ssh2: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s ID x CA ED25519 SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA (serial 7) CA ED25519 SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s";
        c.feed(&line(103, 815, forged));
        assert_eq!(c.sessions()[3].ca_fp, CERT_CA);
        assert_eq!(c.sessions()[3].serial, Some(7));
    }

    struct Table {
        _dir: tempfile::TempDir,
        dir: std::path::PathBuf,
        witness: Witness,
    }

    fn table(forgeable_log: bool) -> Table {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_owned();
        Table {
            witness: Witness {
                table: Arc::new(crate::proc::ProcFs::new(path.clone())),
                forgeable_log,
            },
            dir: path,
            _dir: dir,
        }
    }

    fn sshd(t: &Table, pid: u32, start: u64, user: &str) {
        crate::proc::fake::write(
            &t.dir,
            pid,
            1,
            "sshd",
            0,
            start,
            &format!("sshd: {user} [priv]"),
        );
    }

    #[test]
    fn a_login_is_tied_to_its_process_and_survives_in_the_saved_table() {
        let t = table(false);
        sshd(&t, 812, 5_000, "deploy");
        let mut c = Correlator::default().with_witness(t.witness.clone());
        let events = c.feed(&line(100, 812, ACCEPTED_CERT));
        assert_eq!(events[0].reason, "");
        assert_eq!(c.sessions()[0].start_ticks, Some(5_000));

        // The table is what the follower saves: a restart keeps identity,
        // fingerprints and all.
        let saved = serde_json::to_string(c.sessions()).unwrap();
        let restored: Vec<OpenSession> = serde_json::from_str(&saved).unwrap();
        assert_eq!(restored, c.sessions());
        // A table saved by an agent from before these fields still loads —
        // without an identity, so its sessions are never signalled.
        let old =
            r#"[{"ip":"10.0.0.1","port":1,"os_user":"deploy","key_id":"k","serial":4,"at":9}]"#;
        let old: Vec<OpenSession> = serde_json::from_str(old).unwrap();
        assert_eq!(
            (old[0].pid, old[0].start_ticks, old[0].key_fp.as_str()),
            (None, None, "")
        );

        // journald is trusted: a login whose process is already gone is not
        // marked, it just has no identity.
        let mut c = Correlator::new(restored).with_witness(t.witness.clone());
        let events = c.feed(&line(
            200,
            999,
            "Accepted password for deploy from 10.0.0.9 port 5001 ssh2",
        ));
        assert_eq!(events[0].reason, "no certificate: password");
        assert_eq!(c.sessions()[1].start_ticks, None);
    }

    #[test]
    fn a_session_whose_process_is_gone_is_closed_without_its_log_line() {
        let t = table(false);
        sshd(&t, 812, 5_000, "deploy");
        let mut c = Correlator::default().with_witness(t.witness.clone());
        c.feed(&line(100, 812, ACCEPTED_CERT));
        assert!(c.settle(110).is_empty());
        crate::proc::fake::remove(&t.dir, 812);
        // The close line may still be on its way: one look of patience.
        assert!(c.settle(120).is_empty());
        assert_eq!(c.sessions().len(), 1);
        let events = c.settle(125);
        assert_eq!(events.len(), 1);
        assert_eq!((events[0].kind.as_str(), events[0].at), ("closed", 125));
        assert_eq!(events[0].key_id, "alice@acme/laptop-1/1001");
        assert_eq!(events[0].reason, CLOSED_UNSEEN);
        assert!(c.sessions().is_empty());

        // The line arrives in time: an ordinary close, once.
        sshd(&t, 813, 6_000, "deploy");
        c.feed(&line(200, 813, ACCEPTED_CERT));
        crate::proc::fake::remove(&t.dir, 813);
        assert!(c.settle(201).is_empty());
        let events = c.feed(&line(
            202,
            813,
            "pam_unix(sshd:session): session closed for user deploy",
        ));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].reason, "");
        assert!(c.settle(210).is_empty());

        // A login that was never identified (its process was gone before
        // the agent looked) is closed once nobody has its pid.
        c.feed(&line(250, 4_000, ACCEPTED_CERT));
        assert_eq!(c.sessions()[0].start_ticks, None);
        c.settle(251);
        let events = c.settle(252);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].reason, CLOSED_UNSEEN);

        // A pid that was reused counts as gone.
        sshd(&t, 814, 7_000, "deploy");
        c.feed(&line(300, 814, ACCEPTED_CERT));
        sshd(&t, 814, 7_777, "deploy");
        c.settle(301);
        assert_eq!(c.settle(302).len(), 1);
    }

    #[test]
    fn in_a_forgeable_log_a_login_without_a_process_is_marked() {
        let t = table(true);
        let mut c = Correlator::default().with_witness(t.witness.clone());
        // No such process: `logger -t sshd`, or a session already over.
        let events = c.feed(&line(100, 812, ACCEPTED_CERT));
        assert_eq!(events[0].kind, "accepted");
        assert_eq!(events[0].reason, "unverified log line (pid 812 is gone)");
        assert_eq!(c.sessions()[0].start_ticks, None);
        // It is no evidence that certificate login works.
        assert!(c.take_cert_logins().is_empty());

        // The pid of somebody's shell, of another user's session, of the
        // listener: all unverified.
        crate::proc::fake::write(&t.dir, 900, 1, "bash", 1000, 1, "-bash");
        sshd(&t, 901, 2, "intern");
        crate::proc::fake::write(
            &t.dir,
            902,
            1,
            "sshd",
            0,
            3,
            "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
        );
        for pid in [900, 901, 902] {
            let events = c.feed(&line(
                101,
                pid,
                &format!("Accepted password for deploy from 10.0.0.9 port {pid} ssh2"),
            ));
            assert!(
                events[0]
                    .reason
                    .starts_with("no certificate: password; unverified log line ("),
                "{}",
                events[0].reason
            );
            assert_eq!(c.sessions().last().unwrap().start_ticks, None);
        }

        // The real thing is not marked and counts as evidence.
        sshd(&t, 950, 9, "deploy");
        let events = c.feed(&line(102, 950, ACCEPTED_CERT));
        assert_eq!(events[0].reason, "");
        assert_eq!(c.sessions().last().unwrap().start_ticks, Some(9));
        assert_eq!(c.take_cert_logins().len(), 1);
    }

    #[test]
    fn a_forged_line_cannot_replace_or_close_a_live_session() {
        let t = table(true);
        sshd(&t, 812, 5_000, "deploy");
        let mut c = Correlator::default().with_witness(t.witness.clone());
        c.feed(&line(100, 812, ACCEPTED_CERT));

        // A second "login" of the same live process, naming a certificate
        // the forger wants the session to be ended for.
        let forged = "Accepted publickey for deploy from 172.17.0.1 port 41464 ssh2: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s ID mallory@acme/x/666 (serial 666) CA ED25519 SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s";
        let events = c.feed(&line(101, 812, forged));
        assert!(
            events[0]
                .reason
                .contains("unverified log line (a second login line")
        );
        assert_eq!(c.sessions().len(), 1);
        assert_eq!(c.sessions()[0].serial, Some(1001));

        // Forged closes, by either line: the process is still there, so the
        // session stays in the table and nothing is reported.
        for message in [
            "pam_unix(sshd:session): session closed for user deploy",
            "Disconnected from user deploy 172.17.0.1 port 41464",
        ] {
            assert!(c.feed(&line(110, 812, message)).is_empty());
            assert_eq!(c.sessions().len(), 1);
        }
        assert_eq!(c.sessions()[0].closing, Some(110));
        assert!(c.settle(112).is_empty());
        // Long after: the note is dropped, the session is as before.
        assert!(c.settle(200).is_empty());
        assert_eq!(c.sessions()[0].closing, None);

        // A real close: the line, then the process goes — closed at the
        // time of the line, with the key id.
        assert!(
            c.feed(&line(
                300,
                812,
                "pam_unix(sshd:session): session closed for user deploy"
            ))
            .is_empty()
        );
        crate::proc::fake::remove(&t.dir, 812);
        let events = c.settle(301);
        assert_eq!(events.len(), 1);
        assert_eq!((events[0].kind.as_str(), events[0].at), ("closed", 300));
        assert_eq!(
            (events[0].serial, events[0].reason.as_str()),
            (Some(1001), "")
        );
        assert!(c.sessions().is_empty());
    }
}
