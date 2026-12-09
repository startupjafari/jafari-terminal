//! Hand-off from a signed-in Terminal to the web admin (owner decision
//! 2026-12-10, TD-029): the administration screens stay in the browser, and
//! Terminal has one button that opens them already signed in.
//!
//! 1. Terminal (bearer session) asks for a ticket: [`routes::HANDOFF_TICKET`].
//!    Owner, admin and auditor only (`403 forbidden` otherwise); refused with
//!    `403 handoff_disabled` when the space switched the hand-off off
//!    ([`crate::phase2::SecuritySettings::admin_handoff`]). Clients then open
//!    the console's plain address, where the person signs in as usual.
//! 2. Terminal opens [`HandoffTicket::url`] in the system browser. The URL is
//!    [`routes::HANDOFF_REDEEM`] with the ticket as its only query value.
//! 3. The Team Server redeems the ticket **once**, creates a separate web
//!    session (cookie [`crate::server_ext::SESSION_COOKIE`]) and answers
//!    `303` to the console. A ticket that is unknown, used, expired, or whose
//!    minting session has ended answers the same `303` without a session: the
//!    person lands on the normal sign-in page.
//!
//! The ticket is random (256 bits), lives [`TICKET_TTL_SECS`] seconds, is
//! stored only as a hash and is bound to the session that asked for it (an
//! ended session's tickets are worthless). The web session it creates has
//! the normal lifetime, cannot approve pending logins and cannot ask for
//! tickets, so a Terminal session can never renew itself through it; it is
//! bound to the Terminal session's device, so disabling or revoking that
//! device ends it too. Audit: `session.handoff` (ticket issued),
//! `member.login` with `details.method = "handoff"`, `fromSessionId`,
//! `deviceId` (redeemed), `member.login.failed` with `method = "handoff"`
//! and a `reason` (refused).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Lifetime of a hand-off ticket.
pub const TICKET_TTL_SECS: u32 = 30;
/// Name of the query value of [`routes::HANDOFF_REDEEM`].
pub const TICKET_PARAM: &str = "ticket";

pub mod routes {
    /// `POST` (no body) → [`super::HandoffTicket`]. Bearer session of a
    /// Terminal/CLI only (never the browser cookie, never a session that was
    /// itself created by a hand-off); role owner, admin or auditor.
    /// Rate-limited per member (`429`).
    pub const HANDOFF_TICKET: &str = "/api/v1/auth/handoff";
    /// `GET` `?ticket=<ticket>` (a top-level navigation of the browser) →
    /// `303` to the console, with the session cookie when the ticket was
    /// good. Never cached (`Cache-Control: no-store`), never a referrer
    /// (`Referrer-Policy: no-referrer`). Rate-limited per address.
    pub const HANDOFF_REDEEM: &str = "/auth/handoff";
}

/// A one-time pass into the web admin for the browser of the person who is
/// signed in to this Terminal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct HandoffTicket {
    /// Open this in the system browser, at once. It is a secret for as long
    /// as the ticket lives: never show it, log it or hand it to a web view.
    pub url: String,
    pub expires_in_secs: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_is_camel_case() {
        let t = HandoffTicket {
            url: "https://team.example/auth/handoff?ticket=x".into(),
            expires_in_secs: TICKET_TTL_SECS,
        };
        let j = serde_json::to_value(&t).unwrap();
        assert_eq!(j["expiresInSecs"], 30);
        assert_eq!(serde_json::from_value::<HandoffTicket>(j).unwrap(), t);
    }
}
