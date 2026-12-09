//! The service loop: ask the Team Server for the bundle, apply it, report
//! status and sshd events. Everything is initiated here; the Team Server
//! only ever answers.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use jafari_team_proto::AgentReport;

use jafari_team_proto::SshdEvent;

use crate::http::{HttpError, TeamClient, Trust};
use crate::paths::Paths;
use crate::proc::ProcTable;
use crate::spool::Spool;
use crate::state::State;
use crate::system::{self, System};
use crate::{AGENT_VERSION, apply, enforce, fsutil, krl, log, terminate, timeutil};

/// `kind` of the event that reports a change of certificates-only
/// enforcement; its `reason` is [`enforce::describe`].
pub const KIND_ENFORCEMENT: &str = "enforcement";
pub const DEFAULT_MAX_POLL_AGE_SECS: i64 = 300;
/// Live sessions are checked against the revocation list at least this
/// often, whether or not the list changed.
const SESSION_CHECK_EVERY: Duration = Duration::from_secs(600);

/// Enforcement that is on is checked against sshd's effective settings at
/// least this often (somebody may put a conflicting line in front of the
/// drop-in at any time).
const ENFORCEMENT_CHECK_EVERY: Duration = Duration::from_secs(600);

/// What `run` was started with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Options {
    pub terminate: terminate::Options,
    /// `--assume-cert-login-works`.
    pub assume_cert_login_works: bool,
    /// The revocation list counts as stale when the Team Server has not
    /// confirmed it for this long.
    pub max_poll_age_secs: i64,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            terminate: terminate::Options::default(),
            assume_cert_login_works: false,
            max_poll_age_secs: DEFAULT_MAX_POLL_AGE_SECS,
        }
    }
}

/// Events per report.
pub const EVENT_BATCH: usize = 500;
/// Reports per tick: a long backlog drains over several ticks.
const BATCHES_PER_TICK: usize = 20;
const ERROR_MAX: usize = 1000;
const POLL_MIN_SECS: u32 = 5;
const POLL_MAX_SECS: u32 = 3600;
const POLL_DEFAULT_SECS: u32 = 30;
const BACKOFF_BASE_SECS: u64 = 5;
const BACKOFF_MAX_SECS: u64 = 300;
/// New events wait this long for more of the same burst before a report.
const EVENT_SETTLE: Duration = Duration::from_secs(2);
const SSHD_VERSION_EVERY: Duration = Duration::from_secs(3600);

/// A number in `0.0..1.0` that differs between agents and calls. Spreading
/// retries needs no more than that.
fn jitter() -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    let mixed = (u64::from(nanos) ^ (u64::from(std::process::id()) << 20))
        .wrapping_mul(0x9E37_79B9_7F4A_7C15);
    (mixed >> 11) as f64 / (1u64 << 53) as f64
}

/// Wait before retry number `failures` (1 = first): 5 s doubling to 5 min,
/// each time somewhere in the upper half of that window.
pub fn backoff(failures: u32, jitter: f64) -> Duration {
    let exp = failures.saturating_sub(1).min(16);
    let window = BACKOFF_BASE_SECS
        .saturating_mul(1 << exp)
        .min(BACKOFF_MAX_SECS) as f64;
    Duration::from_secs_f64(window * (0.5 + 0.5 * jitter.clamp(0.0, 1.0)))
}

/// The regular poll interval, ±10 % so a fleet does not poll in step.
pub fn poll_delay(interval_secs: u32, jitter: f64) -> Duration {
    let secs = f64::from(interval_secs.clamp(POLL_MIN_SECS, POLL_MAX_SECS));
    Duration::from_secs_f64(secs * (0.9 + 0.2 * jitter.clamp(0.0, 1.0)))
}

pub struct Daemon {
    paths: Paths,
    sys: Arc<dyn System>,
    client: TeamClient,
    state: State,
    spool: Arc<Mutex<Spool>>,
    follower_error: Arc<Mutex<String>>,
    procs: Arc<dyn ProcTable>,
    options: Options,
    failures: u32,
    sshd_version_at: Option<Instant>,
    /// Last look at the live sessions; `None` before the first.
    sessions_checked_at: Option<Instant>,
    /// Look again on the next round (a `SIGTERM` waits for its grace
    /// period, or a login may have slipped in next to a new list).
    sessions_check_due: bool,
    /// Last time a bundle was applied (which verifies enforcement).
    applied_at: Option<Instant>,
}

impl std::fmt::Debug for Daemon {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Daemon")
            .field("state", &self.state)
            .field("failures", &self.failures)
            .finish_non_exhaustive()
    }
}

/// The client an enrolled agent talks to its Team Server with.
pub fn client_for(paths: &Paths, state: &State) -> Result<TeamClient, HttpError> {
    let ca = paths.server_ca_file();
    let trust = if state.pinned_ca {
        Trust::Pinned(&ca)
    } else {
        Trust::System
    };
    TeamClient::new(&state.server_url, &trust, state.insecure_http)?.with_token(&state.agent_token)
}

impl Daemon {
    pub fn new(
        paths: Paths,
        sys: Arc<dyn System>,
        state: State,
        spool: Arc<Mutex<Spool>>,
        follower_error: Arc<Mutex<String>>,
        procs: Arc<dyn ProcTable>,
        options: Options,
    ) -> Result<Self, HttpError> {
        let client = client_for(&paths, &state)?;
        Ok(Self {
            paths,
            sys,
            client,
            state,
            spool,
            follower_error,
            procs,
            options,
            failures: 0,
            sshd_version_at: None,
            sessions_checked_at: None,
            sessions_check_due: false,
            applied_at: None,
        })
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn failures(&self) -> u32 {
        self.failures
    }

    /// Saves the state — unless `unenroll` has removed it meanwhile: a
    /// service that is still running must not bring the enrolment back.
    fn save(&self) {
        if self.released() {
            return;
        }
        if let Err(e) = self.state.save(&self.paths) {
            log::error(&format!("cannot save the agent state: {e}"));
        }
    }

    fn server_failed(&mut self, what: &str, error: &HttpError) {
        let message = if error.is_unauthorized() {
            format!(
                "{what}: the Team Server rejected this agent's token ({error}); enrol the \
                 server again"
            )
        } else {
            format!("{what}: {error}")
        };
        if self.state.last_server_error != message {
            log::warn(&message);
        }
        self.state.last_server_error = message;
    }

    /// Fetches the bundle and applies it. False when the Team Server could
    /// not be asked.
    pub fn poll(&mut self) -> bool {
        // Team files missing under an installed drop-in: sshd refuses
        // logins until they are back, so ask for everything again. The same
        // when certificates-only enforcement is wanted, not on, and may be
        // possible now: the settings are written while applying a bundle.
        let now = timeutil::now();
        let context = self.enforce_context(now);
        let enforcement_due = self.state.enforce_wanted
            && !self.state.enforcing
            && enforce::decide(true, &self.state, &context) == enforce::Decision::On
            && self.state.enforce_retry_at.is_none_or(|at| now >= at);
        let enforcement_check = self.state.enforcing
            && self
                .applied_at
                .is_none_or(|at| at.elapsed() >= ENFORCEMENT_CHECK_EVERY);
        let (config_version, krl_version) =
            if apply::needs_repair(&self.paths) || enforcement_due || enforcement_check {
                (0, 0)
            } else {
                (self.state.config_version, self.state.krl_version)
            };
        let bundle = match self.client.bundle(config_version, krl_version) {
            Ok(bundle) => bundle,
            Err(e) => {
                self.server_failed("bundle", &e);
                return false;
            }
        };
        self.state.last_server_error.clear();
        self.state.last_contact_at = Some(now);
        self.state.last_poll_at = Some(now);
        let Some(bundle) = bundle else {
            // 304: everything applied is current. Only an sshd problem from
            // outside the agent's files can still be open.
            if !self.state.sshd_ok {
                match apply::sshd_test(&self.paths, self.sys.as_ref()) {
                    Ok(()) => self.state.sshd_ok = true,
                    Err(why) => {
                        self.state.last_error = format!("the sshd configuration is invalid: {why}");
                        return true;
                    }
                }
            }
            self.state.last_error.clear();
            return true;
        };
        self.state.poll_interval_secs = bundle
            .poll_interval_secs
            .clamp(POLL_MIN_SECS, POLL_MAX_SECS);
        if self.released() {
            // Unenrolled while the request was under way: write nothing.
            return true;
        }
        let before = self.state.last_error.clone();
        let enforcement_before = enforce::describe(&self.state);
        let result = apply::apply_bundle_with(
            &self.paths,
            self.sys.as_ref(),
            &mut self.state,
            &bundle,
            &context,
        );
        self.applied_at = Some(Instant::now());
        let enforcement = enforce::describe(&self.state);
        if enforcement != enforcement_before {
            log::info(&format!("certificates only: {enforcement}"));
            self.enqueue(vec![SshdEvent {
                at: now,
                kind: KIND_ENFORCEMENT.to_owned(),
                os_user: String::new(),
                key_id: String::new(),
                serial: None,
                source_ip: String::new(),
                reason: enforcement.chars().take(ERROR_MAX).collect(),
            }]);
        }
        match result {
            Ok(applied) => {
                if applied.krl_written {
                    // A login may have been accepted a moment before the
                    // new list: look now and once more on the next round.
                    self.sessions_checked_at = None;
                }
                if applied.changed() || applied.reloaded {
                    self.state.last_applied_at = Some(timeutil::now());
                    log::info(&format!(
                        "applied bundle: configuration {} revocation list {}{}{}",
                        self.state.config_version,
                        self.state.krl_version,
                        if applied.config_changed {
                            ", sshd configuration changed"
                        } else {
                            ""
                        },
                        if applied.reloaded {
                            ", sshd reloaded"
                        } else {
                            ""
                        },
                    ));
                }
                self.state.last_error = applied.warning.unwrap_or_default();
            }
            Err(e) => self.state.last_error = e.to_string(),
        }
        if !self.state.last_error.is_empty() && self.state.last_error != before {
            log::error(&self.state.last_error);
        }
        true
    }

    fn enforce_context(&self, now: i64) -> enforce::Context {
        enforce::Context {
            now,
            cert_login_at: self
                .spool
                .lock()
                .ok()
                .and_then(|s| s.last_cert_login(&self.state.user_ca_fingerprints)),
            assume_cert_login_works: self.options.assume_cert_login_works,
        }
    }

    fn enqueue(&self, events: Vec<SshdEvent>) {
        let stored = self
            .spool
            .lock()
            .map_err(|_| "event queue lock poisoned".to_owned())
            .and_then(|mut spool| spool.enqueue(events).map_err(|e| e.to_string()));
        if let Err(e) = stored {
            log::error(&format!("cannot queue the agent's own events: {e}"));
        }
    }

    /// Ends live sessions whose credential is on the revocation list in
    /// effect ([`terminate::pass`]). Runs when the list changed, on the
    /// round after that, while a `SIGTERM` waits for its grace period, at
    /// start and every ten minutes. Returns true when another look is due
    /// after the grace period.
    pub fn check_sessions(&mut self) -> bool {
        let due = self.sessions_check_due
            || self.state.sessions_checked_krl != self.state.krl_version
            || self
                .sessions_checked_at
                .is_none_or(|at| at.elapsed() >= SESSION_CHECK_EVERY);
        // Only a list sshd itself reads: until the drop-in is in effect a
        // "revoked" certificate still logs in, and ending its sessions
        // would be the agent acting ahead of sshd.
        if !due || !self.paths.dropin().is_file() || self.state.reload_pending || self.released() {
            return false;
        }
        let revoked = match fsutil::read_opt(&self.paths.krl()) {
            Ok(Some(bytes)) => match krl::read(&bytes) {
                Ok(revoked) => revoked,
                Err(e) => {
                    log::error(&format!("cannot read the revocation list in effect: {e}"));
                    return false;
                }
            },
            _ => return false,
        };
        let Ok(sessions) = self.spool.lock().map(|s| s.sessions().to_vec()) else {
            return false;
        };
        let first_look_at_this_list = self.state.sessions_checked_krl != self.state.krl_version
            || self.sessions_checked_at.is_none();
        let pass = terminate::pass(
            &self.paths,
            self.sys.as_ref(),
            self.procs.as_ref(),
            &revoked,
            &sessions,
            &mut self.state.terminations,
            timeutil::now(),
            self.options.terminate,
        );
        for event in &pass.events {
            log::warn(&format!(
                "session of {} from {} ({}): {}",
                event.os_user, event.source_ip, event.kind, event.reason
            ));
        }
        self.enqueue(pass.events);
        self.state.sessions_checked_krl = self.state.krl_version;
        self.sessions_checked_at = Some(Instant::now());
        self.sessions_check_due = pass.waiting || first_look_at_this_list;
        pass.waiting
    }

    /// How long ago the Team Server last confirmed the revocation list, in
    /// words, when that is longer than allowed (threat T10).
    fn lag_text(&self, now: i64) -> String {
        let since = self.state.last_poll_at.unwrap_or(self.state.enrolled_at);
        let age = now.saturating_sub(since);
        if age <= self.options.max_poll_age_secs {
            return String::new();
        }
        format!(
            "revocation list version {} was last confirmed by the Team Server {age} s ago \
             (applied {})",
            self.state.krl_version,
            match self.state.krl_applied_at {
                Some(at) => format!("{} s ago", now.saturating_sub(at)),
                None => "never".into(),
            }
        )
    }

    fn error_text(&self, dropped: u64) -> String {
        let follower = self
            .follower_error
            .lock()
            .map(|e| e.clone())
            .unwrap_or_default();
        let dropped = if dropped == 0 {
            String::new()
        } else {
            format!(
                "{dropped} sshd events were dropped: the queue was full while the Team Server was unreachable"
            )
        };
        let lag = self.lag_text(timeutil::now());
        // Enforcement that is wanted and not (fully) in effect is a problem
        // the Team Server's administrator has to see.
        let enforcement = match (
            self.state.enforce_wanted,
            self.state.enforce_note.is_empty(),
        ) {
            (true, false) => format!("certificates only: {}", enforce::describe(&self.state)),
            _ => String::new(),
        };
        let text = [
            self.state.last_error.as_str(),
            lag.as_str(),
            enforcement.as_str(),
            follower.as_str(),
            dropped.as_str(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("; ");
        text.chars().take(ERROR_MAX).collect()
    }

    /// Sends status and queued events. False when the Team Server did not
    /// take them (they stay queued).
    pub fn report(&mut self) -> bool {
        for _ in 0..BATCHES_PER_TICK {
            let Ok((events, through, first_seq, dropped)) = self.spool.lock().map(|s| {
                let (events, through) = s.peek(EVENT_BATCH);
                (events, through, s.first_seq(), s.dropped())
            }) else {
                return false;
            };
            let report = AgentReport {
                events,
                first_seq,
                config_version: self.state.config_version,
                krl_version: self.state.krl_version,
                sshd_ok: self.state.sshd_ok,
                sshd_version: self.state.sshd_version.clone(),
                agent_version: AGENT_VERSION.to_owned(),
                error: self.error_text(dropped),
            };
            if let Err(e) = self.client.report(&report) {
                self.server_failed("report", &e);
                return false;
            }
            self.state.last_server_error.clear();
            self.state.last_contact_at = Some(timeutil::now());
            let Ok(mut spool) = self.spool.lock() else {
                return false;
            };
            if let Err(e) = spool.ack(through, dropped) {
                log::error(&format!("cannot update the event queue: {e}"));
            }
            if spool.is_empty() {
                break;
            }
        }
        true
    }

    /// One round: poll, apply, report. Returns how long to wait for the next.
    pub fn tick(&mut self) -> Duration {
        if self
            .sshd_version_at
            .is_none_or(|at| at.elapsed() > SSHD_VERSION_EVERY)
        {
            let version = system::sshd_version(self.sys.as_ref());
            if !version.is_empty() {
                self.state.sshd_version = version;
            }
            self.sshd_version_at = Some(Instant::now());
        }
        let polled = self.poll();
        let waiting = self.check_sessions();
        // The report goes out even when the bundle could not be fetched: it
        // is how the Team Server hears that this server's list is stale.
        let poll_error = self.state.last_server_error.clone();
        let ok = self.report() && polled;
        if !polled {
            // The failed bundle request is the news, whatever the report did.
            self.state.last_server_error = poll_error;
        }
        self.failures = if ok {
            0
        } else {
            self.failures.saturating_add(1)
        };
        self.save();
        let delay = if ok {
            let interval = match self.state.poll_interval_secs {
                0 => POLL_DEFAULT_SECS,
                n => n,
            };
            poll_delay(interval, jitter())
        } else {
            backoff(self.failures, jitter())
        };
        if waiting {
            // Back in time for the SIGKILL of a session that ignored SIGTERM.
            let grace = u64::try_from(self.options.terminate.grace_secs).unwrap_or(0) + 1;
            delay.min(Duration::from_secs(grace))
        } else {
            delay
        }
    }

    /// `unenroll` ran (or the state file is gone): stop for good.
    fn released(&self) -> bool {
        !matches!(State::load(&self.paths), Ok(Some(s)) if s.is_enrolled())
    }

    /// Runs until the agent is unenrolled. `wake` signals queued events,
    /// which are reported without waiting for the next poll.
    pub fn run(mut self, wake: &Receiver<()>) {
        loop {
            if self.released() {
                log::info("this server is no longer enrolled; stopping");
                return;
            }
            let delay = self.tick();
            let deadline = Instant::now() + delay;
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                match wake.recv_timeout(left) {
                    Ok(()) if self.released() => break,
                    Ok(()) if self.failures == 0 => {
                        std::thread::sleep(EVENT_SETTLE.min(left));
                        while wake.try_recv().is_ok() {}
                        if !self.report() {
                            self.failures = 1;
                        }
                        self.save();
                    }
                    Ok(()) => {}
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => {
                        std::thread::sleep(left);
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_a_cap_with_jitter_in_the_upper_half() {
        assert_eq!(backoff(1, 1.0), Duration::from_secs(5));
        assert_eq!(backoff(1, 0.0), Duration::from_secs_f64(2.5));
        assert_eq!(backoff(2, 1.0), Duration::from_secs(10));
        assert_eq!(backoff(4, 1.0), Duration::from_secs(40));
        assert_eq!(backoff(7, 1.0), Duration::from_secs(300));
        assert_eq!(backoff(u32::MAX, 1.0), Duration::from_secs(300));
        assert_eq!(backoff(u32::MAX, 0.0), Duration::from_secs(150));
        for _ in 0..50 {
            let j = jitter();
            assert!((0.0..1.0).contains(&j));
        }
    }

    #[test]
    fn poll_delay_stays_near_the_interval_and_inside_bounds() {
        assert_eq!(poll_delay(30, 0.5), Duration::from_secs(30));
        assert_eq!(poll_delay(30, 0.0), Duration::from_secs(27));
        assert_eq!(poll_delay(1, 0.5), Duration::from_secs(5));
        assert_eq!(poll_delay(u32::MAX, 0.5), Duration::from_secs(3600));
    }
}
