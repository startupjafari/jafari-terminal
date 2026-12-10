import { Channel } from '@tauri-apps/api/core';
import type {
  SessionInfo,
  SudoChoice,
  TeamAdminOpened,
  TeamCatalog,
  TeamLoginInfo,
  TeamPrepareOutcome,
  TeamPreparePlan,
  TeamStatus,
  TeamVia,
} from '@jafari-terminal/shared-types';
import type {
  AccessRequest,
  AccessRequestInput,
  RequestableAccess,
} from '@jafari-terminal/shared-types/team';

import { call } from './api';

/**
 * Team mode IPC (docs/teams/CLIENT_IPC.md). Secrets — the device key, the
 * session token, the certificate itself — never cross it: the UI sees state
 * only. Every time here is Unix **seconds** (the Team Server's contract),
 * unlike the milliseconds of the rest of the IPC.
 */
export const teamApi = {
  /** The current state. Local, no network. */
  status: () => call<TeamStatus>('team_status'),
  /** Checks the address and the API version, starts a browser sign-in. */
  loginStart: (serverUrl: string) => call<TeamLoginInfo>('team_login_start', { serverUrl }),
  /** Opens the page of the sign-in in progress (the address comes from the core). */
  loginOpenBrowser: () => call<void>('team_login_open_browser'),
  /** Waits for the confirmation in the browser, then finishes the sign-in. Long. */
  loginWait: () => call<TeamStatus>('team_login_wait'),
  /** Cancels the sign-in in progress (`loginWait` fails with `team.login_cancelled`). */
  loginCancel: () => call<void>('team_login_cancel'),
  /** Closes team sessions and erases the team state of this machine. */
  logout: () => call<TeamStatus>('team_logout'),
  /** The cached catalog; `refresh` syncs first (its failure is the command's). */
  servers: (refresh = false) => call<TeamCatalog>('team_servers', { refresh }),
  /** Sync now: member, device, trust, catalog, certificate. */
  refresh: () => call<TeamStatus>('team_refresh'),
  renewCertificate: () => call<TeamStatus>('team_renew_certificate'),
  /**
   * A terminal on a team server as one of the allowed OS users (as
   * `session_open_ssh`). `via` (phase 3) picks the path to a server reachable
   * both ways; left out, the core decides (`auto`). A gateway-only server is
   * never dialled directly, whatever is asked.
   */
  connect: (
    serverId: string,
    osUser: string,
    cols: number,
    rows: number,
    onOutput: (frame: ArrayBuffer) => void,
    via?: TeamVia,
  ) => {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = onOutput;
    return call<SessionInfo>('team_connect', {
      serverId,
      osUser,
      ...(via ? { via } : {}),
      cols,
      rows,
      onOutput: channel,
    });
  },

  // ---- access on request (phase 2) ----
  /** What the member may ask for: the on-request policies they match. Network. */
  accessRequestable: () => call<RequestableAccess[]>('team_access_requestable'),
  /** Own requests, newest first, fresh from the Team Server. */
  accessRequests: () => call<AccessRequest[]>('team_access_requests'),
  /** Ask for access; the core checks the form before the network (`validation.invalid`). */
  accessRequest: (input: AccessRequestInput) =>
    call<AccessRequest>('team_access_request', { input }),
  /** Withdraw an own request while it is `pending` (else `team.conflict`). */
  accessCancel: (id: string) => call<AccessRequest>('team_access_cancel', { id }),
  /** Requests of others awaiting this member's decision, newest first. */
  accessInbox: () => call<AccessRequest[]>('team_access_inbox'),
  /** Approve or deny; never one's own (`team.forbidden`), never twice (`team.conflict`). */
  accessDecide: (id: string, approve: boolean, comment?: string) =>
    call<AccessRequest>('team_access_decide', { id, approve, comment }),

  // ---- phase 3: ending grants early, preparing a server ----
  /** Grants of others in force that this member may end early, newest first. */
  accessGranted: () => call<AccessRequest[]>('team_access_granted'),
  /** Ends someone else's grant early (`revoked`); never one's own (`team.forbidden`). */
  accessEndGrant: (id: string, comment?: string) =>
    call<AccessRequest>('team_access_end_grant', { id, comment }),
  /**
   * «Подготовить сервер»: what would be written and done over the SSH session
   * of a personal profile, and what is in the way. Changes nothing.
   */
  preparePlan: (sessionId: string, serverId: string) =>
    call<TeamPreparePlan>('team_prepare_plan', { sessionId, serverId }),
  /**
   * Applies the plan with a rollback; progress comes as `teamPrepareProgress`.
   * The sudo password goes to the server's stdin only.
   */
  prepareApply: (sessionId: string, serverId: string, sudo: SudoChoice, confirmed: boolean) =>
    call<TeamPrepareOutcome>('team_prepare_apply', { sessionId, serverId, sudo, confirmed }),

  /**
   * «Управление командой»: the core opens the browser on the web admin itself
   * (signed in with a one-time pass when it can). The address never reaches the UI.
   */
  openAdmin: () => call<TeamAdminOpened>('team_open_admin'),
};
