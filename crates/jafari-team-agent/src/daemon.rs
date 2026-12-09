//! The service loop: ask the Team Server for the bundle, apply it, report
//! status and sshd events. Everything is initiated here; the Team Server
//! only ever answers.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use jafari_team_proto::AgentReport;

use crate::apply;
use crate::http::{HttpError, TeamClient, Trust};
use crate::log;
use crate::paths::Paths;
use crate::spool::Spool;
use crate::state::State;
use crate::system::{self, System};
use crate::{AGENT_VERSION, timeutil};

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
    failures: u32,
    sshd_version_at: Option<Instant>,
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
    ) -> Result<Self, HttpError> {
        let client = client_for(&paths, &state)?;
        Ok(Self {
            paths,
            sys,
            client,
            state,
            spool,
            follower_error,
            failures: 0,
            sshd_version_at: None,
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
        // logins until they are back, so ask for everything again.
        let (config_version, krl_version) = if apply::needs_repair(&self.paths) {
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
        self.state.last_contact_at = Some(timeutil::now());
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
        match apply::apply_bundle(&self.paths, self.sys.as_ref(), &mut self.state, &bundle) {
            Ok(applied) => {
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
        let text = [
            self.state.last_error.as_str(),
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
        let ok = self.poll() && self.report();
        self.failures = if ok {
            0
        } else {
            self.failures.saturating_add(1)
        };
        self.save();
        if ok {
            let interval = match self.state.poll_interval_secs {
                0 => POLL_DEFAULT_SECS,
                n => n,
            };
            poll_delay(interval, jitter())
        } else {
            backoff(self.failures, jitter())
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
