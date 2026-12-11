//! Live sessions: what the heartbeat reports, what an admin or a
//! revocation ends, and the supervisor that ends a session cleanly on
//! every path (client gone, target gone, deadline, idle, kill).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_team_proto::gateway::{GatewaySessionEnd, GatewaySessionEvent, GatewaySessionGrant};
use jafari_team_proto::phase3_client::{GatewayRefusal, MAX_REFUSALS_PER_HEARTBEAT};
use russh::Disconnect;
use tokio::sync::{oneshot, watch};

use crate::api::Api;
use crate::record::{Event, Recorder, Summary};
use crate::target::TargetHandle;

/// Refused requests of one session reported to the Team Server (it audits
/// the first 50 and counts the rest); beyond this only the local log.
const MAX_REPORTED_DENIALS: u32 = 200;
/// How often the idle limit is checked.
const IDLE_CHECK: Duration = Duration::from_secs(5);

#[derive(Debug)]
pub struct Live {
    pub id: String,
    pub grant: GatewaySessionGrant,
    pub os_user: String,
    pub recorder: Option<Recorder>,
    api: Api,
    kill: watch::Sender<Option<String>>,
    last_input: AtomicI64,
    denied: AtomicU32,
}

impl Live {
    pub fn new(
        api: Api,
        grant: GatewaySessionGrant,
        os_user: &str,
        recorder: Option<Recorder>,
    ) -> Self {
        Self {
            id: grant.session_id.clone(),
            grant,
            os_user: os_user.to_owned(),
            recorder,
            api,
            kill: watch::Sender::new(None),
            last_input: AtomicI64::new(crate::unix_now()),
            denied: AtomicU32::new(0),
        }
    }

    /// Ends the session (the first reason wins).
    pub fn kill(&self, reason: &str) {
        self.kill.send_if_modified(|current| {
            if current.is_none() {
                *current = Some(reason.to_owned());
                true
            } else {
                false
            }
        });
    }

    pub fn killed(&self) -> Option<String> {
        self.kill.borrow().clone()
    }

    /// The person did something (typed, resized, asked for something).
    pub fn touch(&self) {
        self.last_input.store(crate::unix_now(), Ordering::Relaxed);
    }

    pub fn idle_secs(&self, now: i64) -> i64 {
        now - self.last_input.load(Ordering::Relaxed)
    }

    pub fn recorded(&self) -> bool {
        self.recorder.is_some()
    }

    pub async fn record(&self, event: Event) {
        if let Some(r) = &self.recorder {
            r.send(event).await;
        }
    }

    /// A request refused inside the session: local log, and the Team
    /// Server's audit log (in the background, never blocking the session).
    pub fn deny(&self, kind: &str, detail: &str) {
        tracing::info!(session = %self.id, member = %self.grant.member_login, kind, detail, "request refused");
        if self.denied.fetch_add(1, Ordering::Relaxed) >= MAX_REPORTED_DENIALS {
            return;
        }
        let api = self.api.clone();
        let id = self.id.clone();
        let event = GatewaySessionEvent {
            kind: kind.to_owned(),
            detail: detail.chars().take(200).collect(),
        };
        tokio::spawn(async move {
            if let Err(e) = api.event(&id, &event).await {
                tracing::warn!(session = %id, error = %e, "could not report a refused request");
            }
        });
    }
}

/// The gateway's live sessions.
#[derive(Debug, Default)]
pub struct Registry {
    sessions: Mutex<HashMap<String, Arc<Live>>>,
    /// The Team Server no longer accepts this gateway: no new sessions.
    pub disabled: AtomicBool,
    /// Logins refused before the Team Server was asked, for the next
    /// heartbeat.
    pub refusals: Refusals,
}

/// Logins refused before the Team Server was asked, folded by (address,
/// username, reason, key) and handed to the heartbeat (the server audits
/// them, rate-capped). Bounded: at most
/// [`MAX_REFUSALS_PER_HEARTBEAT`]` - 1` distinct entries, the rest counted in
/// one overflow entry, so a client hammering the gateway costs a counter.
#[derive(Debug, Default)]
pub struct Refusals {
    batch: Mutex<Vec<GatewayRefusal>>,
}

/// Reason of the overflow entry.
pub const OVERFLOW_REASON: &str = "more refusals (not itemised)";

fn clip(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

impl Refusals {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<GatewayRefusal>> {
        self.batch.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Notes one refusal.
    pub fn note(&self, peer: &str, username: &str, reason: &str, fingerprint: &str, key_id: &str) {
        let entry = GatewayRefusal {
            at: crate::unix_now(),
            client_address: clip(peer, 64),
            username: clip(username, 200),
            reason: clip(reason, 120),
            fingerprint: clip(fingerprint, 100),
            key_id: clip(key_id, 200),
            count: 1,
        };
        self.merge(vec![entry]);
    }

    /// Adds entries (new ones, or a batch the heartbeat could not deliver).
    pub fn merge(&self, entries: Vec<GatewayRefusal>) {
        let mut batch = self.lock();
        for e in entries {
            let same = |r: &GatewayRefusal| {
                r.client_address == e.client_address
                    && r.username == e.username
                    && r.reason == e.reason
                    && r.fingerprint == e.fingerprint
                    && r.key_id == e.key_id
            };
            if let Some(r) = batch.iter_mut().find(|r| same(r)) {
                r.count = r.count.saturating_add(e.count);
                continue;
            }
            let itemised = batch.iter().filter(|r| r.reason != OVERFLOW_REASON).count();
            if itemised + 1 < MAX_REFUSALS_PER_HEARTBEAT && e.reason != OVERFLOW_REASON {
                let at = batch.iter().position(|r| r.reason == OVERFLOW_REASON);
                match at {
                    Some(i) => batch.insert(i, e),
                    None => batch.push(e),
                }
                continue;
            }
            match batch.iter_mut().find(|r| r.reason == OVERFLOW_REASON) {
                Some(o) => o.count = o.count.saturating_add(e.count),
                None => batch.push(GatewayRefusal {
                    at: e.at,
                    client_address: String::new(),
                    username: String::new(),
                    reason: OVERFLOW_REASON.to_owned(),
                    fingerprint: String::new(),
                    key_id: String::new(),
                    count: e.count,
                }),
            }
        }
    }

    /// Everything noted so far, for one heartbeat.
    pub fn take(&self) -> Vec<GatewayRefusal> {
        std::mem::take(&mut *self.lock())
    }
}

impl Registry {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Live>>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn insert(&self, live: Arc<Live>) {
        self.map().insert(live.id.clone(), live);
    }

    pub fn remove(&self, id: &str) {
        self.map().remove(id);
    }

    pub fn get(&self, id: &str) -> Option<Arc<Live>> {
        self.map().get(id).cloned()
    }

    pub fn all(&self) -> Vec<Arc<Live>> {
        self.map().values().cloned().collect()
    }

    pub fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.map().keys().cloned().collect();
        ids.sort();
        ids
    }

    pub fn len(&self) -> usize {
        self.map().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Ends every session (shutdown, the gateway removed).
    pub fn kill_all(&self, reason: &str) {
        for live in self.all() {
            live.kill(reason);
        }
    }
}

/// Why a session ended, and whether the gateway ended it (rather than the
/// person or the target closing it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ending {
    pub reason: String,
    pub terminated: bool,
}

/// Waits for the first of: the client gone, the target gone, a kill, the
/// deadline, the idle limit.
pub async fn wait_for_end(
    live: &Live,
    client_gone: &mut oneshot::Receiver<()>,
    target_gone: &mut oneshot::Receiver<()>,
) -> Ending {
    let mut kill = live.kill.subscribe();
    let ended = |reason: &str, terminated: bool| Ending {
        reason: reason.to_owned(),
        terminated,
    };
    if let Some(reason) = live.killed() {
        return ended(&reason, true);
    }
    let now = crate::unix_now();
    let until_deadline = Duration::from_secs(u64::try_from(live.grant.deadline - now).unwrap_or(0));
    let deadline = tokio::time::sleep(until_deadline);
    tokio::pin!(deadline);
    let idle_limit = i64::from(live.grant.idle_timeout_secs);
    let mut idle_tick = tokio::time::interval(IDLE_CHECK);
    loop {
        tokio::select! {
            _ = &mut *client_gone => return ended("closed", false),
            _ = &mut *target_gone => return ended("target_closed", false),
            changed = kill.changed() => {
                if changed.is_err() {
                    return ended("closed", false);
                }
                if let Some(reason) = kill.borrow().clone() {
                    return ended(&reason, true);
                }
            }
            () = &mut deadline => return ended("deadline", true),
            _ = idle_tick.tick() => {
                if idle_limit > 0 && live.idle_secs(crate::unix_now()) >= idle_limit {
                    return ended("idle", true);
                }
            }
        }
    }
}

/// Owns a session from login to the end report.
pub async fn supervise(
    live: Arc<Live>,
    registry: Arc<Registry>,
    api: Api,
    client: russh::server::Handle,
    target: Arc<TargetHandle>,
    mut client_gone: oneshot::Receiver<()>,
    mut target_gone: oneshot::Receiver<()>,
) {
    let ending = wait_for_end(&live, &mut client_gone, &mut target_gone).await;
    tracing::info!(
        session = %live.id,
        member = %live.grant.member_login,
        server = %live.grant.target.name,
        os_user = %live.os_user,
        reason = %ending.reason,
        terminated = ending.terminated,
        "session ended"
    );
    if ending.terminated {
        let _ = client
            .disconnect(
                Disconnect::ByApplication,
                format!(
                    "jafari-team-gateway: the session was ended ({})",
                    ending.reason
                ),
                String::new(),
            )
            .await;
    }
    let _ = target.disconnect(Disconnect::ByApplication, "", "").await;
    drop(target);
    let summary = match &live.recorder {
        Some(r) => r.finish().await.unwrap_or_default(),
        None => Summary::default(),
    };
    let reason = match (&summary.failed, ending.terminated) {
        // A recording that failed at the very end still says so.
        (Some(failed), false) => failed.clone(),
        _ => ending.reason.clone(),
    };
    let end = GatewaySessionEnd {
        reason,
        terminated: ending.terminated || summary.failed.is_some(),
        chunks: summary.chunks,
        bytes: summary.bytes,
        chain: summary.chain,
        sha256: summary.sha256,
    };
    registry.remove(&live.id);
    report_end(&api, &live.id, &end).await;
}

/// `…/end`, retried for a while when the Team Server is unreachable; if it
/// never arrives, the server ends the session itself as `lost` once the
/// heartbeat stops naming it.
pub async fn report_end(api: &Api, id: &str, end: &GatewaySessionEnd) {
    let mut delay = Duration::from_secs(1);
    for _ in 0..12 {
        match api.end(id, end).await {
            Ok(()) => return,
            Err(e) if e.is_temporary() => {
                tracing::warn!(session = %id, error = %e, "could not report the end; retrying");
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(60));
            }
            Err(e) => {
                tracing::warn!(session = %id, error = %e, "the Team Server refused the end report");
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use jafari_team_proto::Environment;
    use jafari_team_proto::gateway::GatewayTarget;

    use super::*;

    fn grant(deadline: i64, idle: u32) -> GatewaySessionGrant {
        GatewaySessionGrant {
            session_id: "s1".into(),
            certificate: String::new(),
            serial: 1,
            principal: "gw-x-deploy".into(),
            target: GatewayTarget {
                server_id: "srv".into(),
                name: "web".into(),
                host: "127.0.0.1".into(),
                port: 22,
                environment: Environment::Testing,
            },
            deadline,
            record: false,
            record_input: false,
            allow_sftp: false,
            permit_pty: true,
            idle_timeout_secs: idle,
            member_login: "alice".into(),
            device_name: "laptop".into(),
        }
    }

    fn live(deadline: i64, idle: u32) -> Live {
        let api = Api::new("http://127.0.0.1:9", None, true).unwrap();
        Live::new(api, grant(deadline, idle), "deploy", None)
    }

    #[tokio::test]
    async fn a_kill_from_the_heartbeat_ends_the_session_as_terminated() {
        let live = Arc::new(live(crate::unix_now() + 3600, 0));
        let registry = Registry::default();
        registry.insert(live.clone());
        let (_c, mut client_gone) = oneshot::channel::<()>();
        let (_t, mut target_gone) = oneshot::channel::<()>();
        let waiter = {
            let live = live.clone();
            tokio::spawn(
                async move { wait_for_end(&live, &mut client_gone, &mut target_gone).await },
            )
        };
        // What the heartbeat loop does with a termination from the server.
        registry.get("s1").unwrap().kill("revoked");
        registry.get("s1").unwrap().kill("admin");
        let ending = waiter.await.unwrap();
        assert_eq!(
            ending,
            Ending {
                reason: "revoked".into(),
                terminated: true
            }
        );
    }

    #[tokio::test]
    async fn the_client_leaving_is_a_normal_end_and_the_deadline_is_not() {
        let live = live(crate::unix_now() + 3600, 0);
        let (client, mut client_gone) = oneshot::channel::<()>();
        let (_t, mut target_gone) = oneshot::channel::<()>();
        drop(client);
        let ending = wait_for_end(&live, &mut client_gone, &mut target_gone).await;
        assert_eq!(
            ending,
            Ending {
                reason: "closed".into(),
                terminated: false
            }
        );

        let live = live_past();
        let (_c, mut client_gone) = oneshot::channel::<()>();
        let (_t, mut target_gone) = oneshot::channel::<()>();
        let ending = wait_for_end(&live, &mut client_gone, &mut target_gone).await;
        assert_eq!(
            ending,
            Ending {
                reason: "deadline".into(),
                terminated: true
            }
        );
    }

    #[test]
    fn refusals_fold_and_stay_bounded() {
        let r = Refusals::default();
        r.note("10.0.0.1", "deploy%web", "password", "", "");
        r.note("10.0.0.1", "deploy%web", "password", "", "");
        r.note("10.0.0.2", "x\u{1b}[31m", "plain key", "SHA256:abc", "");
        let batch = r.take();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0].count, 2);
        // Control characters never reach the Team Server.
        assert_eq!(batch[1].username, "x[31m");
        assert!(r.take().is_empty());
        for i in 0..500 {
            r.note(
                &format!("10.0.{}.{}", i / 250, i % 250),
                "u",
                "password",
                "",
                "",
            );
        }
        let batch = r.take();
        assert_eq!(batch.len(), MAX_REFUSALS_PER_HEARTBEAT);
        let overflow = batch.last().unwrap();
        assert_eq!(overflow.reason, OVERFLOW_REASON);
        let total: u32 = batch.iter().map(|e| e.count).sum();
        assert_eq!(total, 500);
        // A batch the heartbeat could not deliver goes back, still bounded.
        r.merge(batch.clone());
        r.merge(batch);
        let again = r.take();
        assert_eq!(again.len(), MAX_REFUSALS_PER_HEARTBEAT);
        assert_eq!(again.iter().map(|e| e.count).sum::<u32>(), 1000);
    }

    fn live_past() -> Live {
        live(crate::unix_now() - 1, 0)
    }

    #[tokio::test]
    async fn idle_sessions_end() {
        let live = live(crate::unix_now() + 3600, 1);
        live.last_input
            .store(crate::unix_now() - 5, Ordering::Relaxed);
        let (_c, mut client_gone) = oneshot::channel::<()>();
        let (_t, mut target_gone) = oneshot::channel::<()>();
        let ending = wait_for_end(&live, &mut client_gone, &mut target_gone).await;
        assert_eq!(ending.reason, "idle");
    }
}
