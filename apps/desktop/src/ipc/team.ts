import { Channel } from '@tauri-apps/api/core';
import type {
  SessionInfo,
  TeamCatalog,
  TeamLoginInfo,
  TeamStatus,
} from '@jafari-terminal/shared-types';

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
  /** A terminal on a team server as one of the allowed OS users (as `session_open_ssh`). */
  connect: (
    serverId: string,
    osUser: string,
    cols: number,
    rows: number,
    onOutput: (frame: ArrayBuffer) => void,
  ) => {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = onOutput;
    return call<SessionInfo>('team_connect', { serverId, osUser, cols, rows, onOutput: channel });
  },
};
