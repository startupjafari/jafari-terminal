//! Notifications for administrators (threats T3, T10, T13, T17): a small
//! fixed rule set raises them, an admin route lists them with a shared
//! read/unread state, and a webhook delivers them.
//!
//! There is no e-mail: the server has no SMTP dependency. A webhook is the
//! one delivery channel; chat and paging systems accept it directly.
//!
//! Delivery follows the outbox pattern of the SIEM export: raising a
//! notification writes it and an outbox entry in the transaction of the
//! event itself; a worker (one node at a time, by a cluster-wide lock) posts
//! due entries and retries failures with growing pauses for about a day.
//!
//! The same worker runs the periodic checks: revocation lag, expiry of
//! undecided access requests and pending changes, and CA rotations that can
//! be completed.

use std::time::Duration;

use jafari_team_proto::phase2::{
    AccessRequestStatus, Notification, PendingChangeStatus, ServerDiagnostics,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::audit::{self, AuditDraft};
use crate::error::ApiResult;
use crate::model::{ServerRow, SpaceRow};
use crate::records::{
    self, AccessRequestRow, ChangeRow, KIND_ACCESS_REQUEST, KIND_NOTIFICATION, KIND_PENDING_CHANGE,
    NotificationRow,
};
use crate::store::{StoreResult, Tx};
use crate::{AppState, domain, rotation};

pub const SEVERITY_INFO: &str = "info";
pub const SEVERITY_WARNING: &str = "warning";
pub const SEVERITY_CRITICAL: &str = "critical";

pub const DELIVERY_NONE: &str = "none";
pub const DELIVERY_PENDING: &str = "pending";
pub const DELIVERY_DELIVERED: &str = "delivered";
pub const DELIVERY_FAILED: &str = "failed";

const KIND_OUTBOX: &str = "notify_outbox";
const KIND_FLAG: &str = "notify_flag";
const TICK: Duration = Duration::from_secs(5);
/// The periodic checks run on every sixth tick.
const MONITOR_EVERY: u32 = 6;
const BATCH: usize = 20;
/// 30 s, 1 min, 2 min … capped at an hour: about a day in all.
const MAX_ATTEMPTS: u32 = 30;
const RETRY_BASE_SECS: i64 = 30;
const RETRY_MAX_SECS: i64 = 3600;
/// Read notifications are kept this long.
const RETENTION_SECS: i64 = 180 * 86_400;

/// What a rule wants to tell the administrators.
#[derive(Clone, Debug)]
pub struct Notice {
    pub kind: &'static str,
    pub severity: &'static str,
    pub title: String,
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    pub details: Value,
    /// The audit record of the event reported (`Notification::audit_seq`).
    pub audit_seq: Option<u64>,
}

impl Notice {
    pub fn new(kind: &'static str, severity: &'static str, title: impl Into<String>) -> Self {
        Self {
            kind,
            severity,
            title: title.into(),
            member_id: None,
            server_id: None,
            details: json!({}),
            audit_seq: None,
        }
    }
    /// Links the notification to the audit record of its event.
    pub fn audit(mut self, record: &jafari_team_proto::AuditRecord) -> Self {
        self.audit_seq = Some(record.seq);
        self
    }
    pub fn member(mut self, id: &str) -> Self {
        self.member_id = Some(id.to_owned());
        self
    }
    pub fn server(mut self, s: &ServerRow) -> Self {
        self.server_id = Some(s.id.clone());
        self
    }
    pub fn details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct OutboxRow {
    notification_id: String,
}

/// Records a notification (and queues it for the webhook, when one is
/// configured) inside the caller's transaction: it exists exactly when the
/// event it reports was committed.
pub async fn raise(tx: &mut dyn Tx, now: i64, notice: Notice) -> StoreResult<Notification> {
    let webhook = tx.space().await?.is_some_and(|s| s.ext.notify.is_some());
    let row = NotificationRow {
        public: Notification {
            id: domain::new_id(),
            at: now,
            kind: notice.kind.to_owned(),
            severity: notice.severity.to_owned(),
            title: notice.title.chars().take(300).collect(),
            member_id: notice.member_id,
            server_id: notice.server_id,
            details: notice.details,
            read: false,
            read_by_login: None,
            read_at: None,
            delivery: if webhook {
                DELIVERY_PENDING
            } else {
                DELIVERY_NONE
            }
            .to_owned(),
            audit_seq: notice.audit_seq,
        },
        attempts: 0,
        next_attempt_at: now,
        last_error: String::new(),
    };
    records::put(tx, KIND_NOTIFICATION, &row.public.id, &row, now).await?;
    if webhook {
        let entry = OutboxRow {
            notification_id: row.public.id.clone(),
        };
        records::put(tx, KIND_OUTBOX, &row.public.id, &entry, now).await?;
    }
    Ok(row.public)
}

/// Raises a notification once per `flag` (until [`clear_flag`]): for states
/// that last, like "this CA can be retired".
pub async fn raise_once(
    tx: &mut dyn Tx,
    now: i64,
    flag: &str,
    notice: Notice,
) -> StoreResult<bool> {
    if tx.record_get(KIND_FLAG, flag).await?.is_some() {
        return Ok(false);
    }
    tx.record_put(KIND_FLAG, flag, "{}", now).await?;
    raise(tx, now, notice).await?;
    Ok(true)
}

pub async fn clear_flag(tx: &mut dyn Tx, flag: &str) -> StoreResult<()> {
    tx.record_delete(KIND_FLAG, flag).await
}

pub fn webhook_body(space: &str, n: &Notification) -> Value {
    json!({ "space": space, "notification": n })
}

fn retry_pause(attempts: u32) -> i64 {
    RETRY_BASE_SECS
        .saturating_mul(1i64 << attempts.saturating_sub(1).min(16))
        .min(RETRY_MAX_SECS)
}

async fn post(state: &AppState, space: &SpaceRow, n: &Notification) -> Result<(), String> {
    let Some(cfg) = &space.ext.notify else {
        return Err("no webhook configured".into());
    };
    let mut request = state
        .http
        .post(&cfg.url)
        .json(&webhook_body(&space.slug, n));
    if !cfg.token_sealed.is_empty() {
        let token = state
            .secrets
            .open("notify:token", &cfg.token_sealed)
            .map_err(|e| e.to_string())?;
        let token = std::str::from_utf8(&token).map_err(|e| e.to_string())?;
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|e| {
        // The URL may carry a secret in its path: name the failure only.
        if e.is_timeout() {
            "timed out".to_owned()
        } else if e.is_connect() {
            "cannot connect".to_owned()
        } else {
            "request failed".to_owned()
        }
    })?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!("HTTP {}", response.status().as_u16()))
    }
}

/// Posts the due outbox entries. Returns how many were delivered.
pub async fn deliver_due(state: &AppState) -> ApiResult<usize> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    if !tx.worker_lock("notify").await? {
        return Ok(0);
    }
    let outbox: Vec<OutboxRow> = records::list(tx.as_mut(), KIND_OUTBOX).await?;
    if outbox.is_empty() {
        return Ok(0);
    }
    let space = domain::space(tx.as_mut()).await?;
    let mut delivered = 0;
    // Oldest first: the list is newest first.
    for entry in outbox.iter().rev().take(BATCH) {
        let id = &entry.notification_id;
        let Some(mut row) =
            records::get::<NotificationRow>(tx.as_mut(), KIND_NOTIFICATION, id).await?
        else {
            tx.record_delete(KIND_OUTBOX, id).await?;
            continue;
        };
        if row.public.delivery != DELIVERY_PENDING {
            tx.record_delete(KIND_OUTBOX, id).await?;
            continue;
        }
        if row.next_attempt_at > now {
            continue;
        }
        if space.ext.notify.is_none() {
            // The webhook was removed: nothing will ever take this.
            row.public.delivery = DELIVERY_NONE.to_owned();
            tx.record_delete(KIND_OUTBOX, id).await?;
        } else {
            match post(state, &space, &row.public).await {
                Ok(()) => {
                    row.public.delivery = DELIVERY_DELIVERED.to_owned();
                    row.last_error.clear();
                    tx.record_delete(KIND_OUTBOX, id).await?;
                    delivered += 1;
                }
                Err(error) => {
                    row.attempts += 1;
                    row.last_error = error;
                    if row.attempts >= MAX_ATTEMPTS {
                        row.public.delivery = DELIVERY_FAILED.to_owned();
                        tx.record_delete(KIND_OUTBOX, id).await?;
                        tracing::warn!(
                            notification = %id,
                            error = %row.last_error,
                            "notification webhook: giving up"
                        );
                    } else {
                        row.next_attempt_at = now + retry_pause(row.attempts);
                    }
                }
            }
        }
        records::put(tx.as_mut(), KIND_NOTIFICATION, id, &row, row.public.at).await?;
    }
    tx.commit().await?;
    Ok(delivered)
}

/// The periodic checks. Idempotent: every finding is recorded once.
pub async fn monitor_tick(state: &AppState) -> ApiResult<()> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    if !tx.worker_lock("monitor").await? {
        return Ok(());
    }
    let space = domain::space(tx.as_mut()).await?;

    // ── revocation lag (T10) ──
    for listed in tx.servers().await? {
        let reason = domain::lag_reason(&space, &listed, now);
        if reason.is_empty() == !listed.ext.lag_notified {
            continue;
        }
        // Re-read under the row lock: the agent updates this row all the time.
        let Some(mut server) = tx.server_get(&listed.id).await? else {
            continue;
        };
        let reason = domain::lag_reason(&space, &server, now);
        if !reason.is_empty() && !server.ext.lag_notified {
            server.ext.lag_notified = true;
            tx.server_update(&server).await?;
            let details = json!({
                "reason": reason,
                "krlVersion": space.krl_version,
                "appliedKrlVersion": server.agent_krl_version,
                "lastSeenAt": server.agent_last_seen_at,
                "lastError": server.agent_error,
            });
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("agent.lagging")
                    .target_server(&server)
                    .details(details.clone()),
            )
            .await?;
            let title = if reason == "silent" {
                format!("Server {}: the agent has stopped reporting", server.name)
            } else {
                format!("Server {}: the revocation list is not applied", server.name)
            };
            raise(
                tx.as_mut(),
                now,
                Notice::new("revocation.lag", SEVERITY_CRITICAL, title)
                    .server(&server)
                    .details(details),
            )
            .await?;
        } else if reason.is_empty() && server.ext.lag_notified {
            server.ext.lag_notified = false;
            tx.server_update(&server).await?;
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("agent.recovered")
                    .target_server(&server)
                    .details(json!({"krlVersion": server.agent_krl_version})),
            )
            .await?;
        }
    }

    // ── undecided access requests ──
    for listed in records::list::<AccessRequestRow>(tx.as_mut(), KIND_ACCESS_REQUEST).await? {
        if listed.status != AccessRequestStatus::Pending || listed.expires_at > now {
            continue;
        }
        let Some(mut request) =
            records::get::<AccessRequestRow>(tx.as_mut(), KIND_ACCESS_REQUEST, &listed.id).await?
        else {
            continue;
        };
        if request.status != AccessRequestStatus::Pending {
            continue;
        }
        request.status = AccessRequestStatus::Expired;
        records::put(
            tx.as_mut(),
            KIND_ACCESS_REQUEST,
            &request.id,
            &request,
            request.created_at,
        )
        .await?;
        let mut draft = AuditDraft::server("access.request.expired").details(json!({
            "requestId": request.id,
            "principal": request.principal,
            "policy": request.policy_name,
        }));
        if let Some(m) = tx.member_get(&request.member_id).await? {
            draft = draft.member(&m);
        }
        audit::append(tx.as_mut(), now, draft).await?;
    }

    // ── unanswered pending changes (four-eyes) ──
    for listed in records::list::<ChangeRow>(tx.as_mut(), KIND_PENDING_CHANGE).await? {
        if listed.public.status != PendingChangeStatus::Pending || listed.public.expires_at > now {
            continue;
        }
        let Some(mut change) =
            records::get::<ChangeRow>(tx.as_mut(), KIND_PENDING_CHANGE, &listed.public.id).await?
        else {
            continue;
        };
        if change.public.status != PendingChangeStatus::Pending {
            continue;
        }
        change.public.status = PendingChangeStatus::Expired;
        // Nothing of an abandoned proposal needs to be kept runnable.
        change.action = Value::Null;
        records::put(
            tx.as_mut(),
            KIND_PENDING_CHANGE,
            &change.public.id,
            &change,
            change.public.created_at,
        )
        .await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("change.expired").details(json!({
                "changeId": change.public.id,
                "kind": change.public.kind,
                "summary": change.public.summary,
                "author": change.public.author_login,
            })),
        )
        .await?;
    }

    // ── CA rotations that can be completed (T17) ──
    let cas = tx.cas().await?;
    for ca in cas
        .iter()
        .filter(|c| crate::ca::state_of(&cas, c) == crate::ca::STATE_TRUST_ONLY)
    {
        let need = rotation::need_of(tx.as_mut(), &cas, ca, now).await?;
        if need.blockers.is_empty() {
            raise_once(
                tx.as_mut(),
                now,
                &format!("ca-retirable:{}", ca.id),
                Notice::new(
                    "ca.rotation.retirable",
                    SEVERITY_INFO,
                    format!(
                        "The previous {} CA is no longer needed and can be retired",
                        ca.kind
                    ),
                )
                .details(json!({"kind": ca.kind, "fingerprint": ca.fingerprint, "caId": ca.id})),
            )
            .await?;
        }
    }

    // ── retention ──
    for row in records::list::<NotificationRow>(tx.as_mut(), KIND_NOTIFICATION).await? {
        if row.public.read && row.public.at + RETENTION_SECS < now {
            tx.record_delete(KIND_NOTIFICATION, &row.public.id).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Background loop of one node.
pub async fn run(state: AppState) {
    let mut round = 0u32;
    loop {
        if let Err(error) = deliver_due(&state).await {
            tracing::warn!(error = %error.message, "notification delivery failed");
        }
        if round.is_multiple_of(MONITOR_EVERY)
            && let Err(error) = monitor_tick(&state).await
        {
            tracing::warn!(error = %error.message, "periodic checks failed");
        }
        round = round.wrapping_add(1);
        tokio::time::sleep(TICK).await;
    }
}

/// Counters for [`ServerDiagnostics`].
pub async fn counters(
    tx: &mut dyn Tx,
    space: &SpaceRow,
    now: i64,
) -> StoreResult<(u32, u32, u32, u32)> {
    let lagging = tx
        .servers()
        .await?
        .iter()
        .filter(|s| !domain::lag_reason(space, s, now).is_empty())
        .count();
    let unread = records::list::<NotificationRow>(tx, KIND_NOTIFICATION)
        .await?
        .iter()
        .filter(|n| !n.public.read)
        .count();
    let changes = records::list::<ChangeRow>(tx, KIND_PENDING_CHANGE)
        .await?
        .iter()
        .filter(|c| c.public.status == PendingChangeStatus::Pending && c.public.expires_at > now)
        .count();
    let requests = records::list::<AccessRequestRow>(tx, KIND_ACCESS_REQUEST)
        .await?
        .iter()
        .filter(|r| r.status == AccessRequestStatus::Pending && r.expires_at > now)
        .count();
    Ok((
        lagging as u32,
        unread as u32,
        changes as u32,
        requests as u32,
    ))
}

/// Kept next to the counters so the diagnostics type has one builder.
pub fn fill_counters(d: &mut ServerDiagnostics, c: (u32, u32, u32, u32)) {
    d.lagging_servers = c.0;
    d.unread_notifications = c.1;
    d.pending_changes = c.2;
    d.pending_access_requests = c.3;
}
