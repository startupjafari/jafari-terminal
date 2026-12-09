import { useEffect } from 'react';
import { create } from 'zustand';
import type { CoreEvent, TeamCatalog, TeamStatus } from '@jafari-terminal/shared-types';

import { toIpcError, type IpcError } from '../ipc/errors';
import { onCoreEvent } from '../ipc/events';
import { teamApi } from '../ipc/team';

/**
 * Team mode as the UI sees it (docs/teams/CLIENT_IPC.md): the core's
 * `TeamStatus` and the cached catalog of team servers. `status` stays null
 * until the first answer — and everything treats null as the personal mode,
 * so a window that never asks (or a core without team mode) looks exactly as
 * the app did before. In the personal mode nothing here reaches the network:
 * `team_status` is local, and the catalog is read only when signed in.
 */

export type CatalogPhase = 'idle' | 'loading' | 'ready' | 'error';

interface TeamStore {
  status: TeamStatus | null;
  catalog: TeamCatalog | null;
  catalogPhase: CatalogPhase;
  /** Why the last catalog read or sync failed (the cached list stays). */
  catalogError: IpcError | null;
  /** A sync asked by the person is running («Обновить», «Синхронизировать»). */
  syncing: boolean;

  /** Reads the state (local) and, when signed in, the cached catalog. */
  load: () => Promise<void>;
  /** The catalog from the cache; `refresh` syncs with the Team Server first. */
  loadCatalog: (refresh?: boolean) => Promise<void>;
  /** Sync now: member, device, trust, catalog, certificate. Rejects with the core's error. */
  sync: () => Promise<TeamStatus>;
  renewCertificate: () => Promise<TeamStatus>;
  logout: () => Promise<TeamStatus>;
  /** A state the core handed over (a command's answer or `teamStatusChanged`). */
  setStatus: (status: TeamStatus | null) => void;
  applyEvent: (event: CoreEvent) => void;
}

/** The catalog is shown only to a signed-in member (hidden once the session ended). */
export function seesCatalog(status: TeamStatus | null): boolean {
  return status?.mode === 'team' && status.state === 'signedIn';
}

/** Stale answers (an older read finishing after a newer one) are dropped. */
let catalogSeq = 0;

export const useTeam = create<TeamStore>((set, get) => ({
  status: null,
  catalog: null,
  catalogPhase: 'idle',
  catalogError: null,
  syncing: false,

  load: async () => {
    get().setStatus(await teamApi.status());
  },

  loadCatalog: async (refresh = false) => {
    if (!seesCatalog(get().status)) return;
    const seq = (catalogSeq += 1);
    if (refresh) set({ syncing: true });
    else if (!get().catalog) set({ catalogPhase: 'loading' });
    try {
      const catalog = await teamApi.servers(refresh);
      if (seq !== catalogSeq) return;
      set({ catalog, catalogPhase: 'ready', catalogError: null });
    } catch (e) {
      if (seq !== catalogSeq) return;
      // The cached list stays on screen; the error is said next to it.
      set({ catalogPhase: get().catalog ? 'ready' : 'error', catalogError: toIpcError(e) });
      // A failed sync leaves the cache readable: show it rather than nothing.
      if (refresh && !get().catalog) void get().loadCatalog(false);
    } finally {
      if (refresh) set({ syncing: false });
    }
  },

  sync: async () => {
    set({ syncing: true });
    try {
      const status = await teamApi.refresh();
      get().setStatus(status);
      await get().loadCatalog();
      return status;
    } finally {
      set({ syncing: false });
    }
  },

  renewCertificate: async () => {
    const status = await teamApi.renewCertificate();
    get().setStatus(status);
    return status;
  },

  logout: async () => {
    const status = await teamApi.logout();
    get().setStatus(status);
    return status;
  },

  setStatus: (next) => {
    // A core without team mode (or a test's loose mock) answers nothing: personal.
    const status = next && typeof next === 'object' && 'mode' in next ? next : null;
    const could = seesCatalog(get().status);
    set({ status });
    if (!seesCatalog(status)) {
      catalogSeq += 1;
      set({ catalog: null, catalogPhase: 'idle', catalogError: null });
    } else if (!could || get().catalogPhase === 'idle') {
      void get().loadCatalog();
    }
  },

  applyEvent: (event) => {
    if (event.type === 'teamStatusChanged') get().setStatus(event.status);
    else if (event.type === 'teamCatalogChanged') void get().loadCatalog();
  },
}));

/**
 * Keeps this window's team state current: reads it once, then follows
 * `teamStatusChanged` / `teamCatalogChanged`. The main window does the same in
 * `App`'s core-event switch; auxiliary windows (Settings) call this. Returns
 * the stop function.
 */
export function startTeamSync(onError: (e: unknown) => void = () => {}): () => void {
  useTeam.getState().load().catch(onError);
  const stop = onCoreEvent((event) => useTeam.getState().applyEvent(event));
  return () => {
    stop.then((f) => f()).catch(() => {});
  };
}

export function useTeamSync(onError?: (e: unknown) => void) {
  // The handler is a toast call: what matters is that the sync runs once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => startTeamSync(onError), []);
}

// ---- what the state means -----------------------------------------------------

/** The installation belongs to a space (also while its session has ended). */
export function inTeam(status: TeamStatus | null): boolean {
  return status?.mode === 'team';
}

/**
 * The space forbids personal servers: the core only reports it, the UI
 * enforces it while the installation is in the space — creating and
 * connecting personal servers is off, nothing is deleted.
 */
export function personalServersBlocked(status: TeamStatus | null = useTeam.getState().status) {
  return inTeam(status) && status!.personalServersAllowed === false;
}

export type TeamHealth =
  | 'ok'
  | 'syncing'
  | 'expiring'
  | 'certExpired'
  | 'needsSignIn'
  | 'offline'
  | 'pending'
  | 'disabled';

/** A certificate this close to its end without a renewal is worth a word, s. */
const EXPIRING_SECS = 5 * 60;

/** One word about the team state for the persistent indicator. */
export function teamHealth(status: TeamStatus, nowSecs = Date.now() / 1000): TeamHealth {
  if (status.state === 'needsSignIn' || status.state === 'signedOut') return 'needsSignIn';
  if (status.state === 'signingIn') return 'syncing';
  if (status.device?.status === 'disabled') return 'disabled';
  if (status.device?.status === 'pending') return 'pending';
  const cert = status.certificate;
  const expired = !cert || cert.state === 'expired' || cert.validBefore <= nowSecs;
  if (status.online === false) return expired ? 'certExpired' : 'offline';
  if (expired) return status.online === null ? 'syncing' : 'certExpired';
  if (cert.validBefore - nowSecs < EXPIRING_SECS) return 'expiring';
  return 'ok';
}

/**
 * Why connecting to team servers cannot work right now, as an error code of
 * the contract (its text: `describeTeamError`); null — it can.
 */
export function teamConnectBlock(status: TeamStatus | null, nowSecs = Date.now() / 1000) {
  if (!status || !inTeam(status)) return 'team.not_signed_in';
  if (status.state !== 'signedIn') return 'team.signed_out';
  if (status.device?.status === 'pending') return 'team.device_pending';
  if (status.device?.status === 'disabled') return 'team.device_disabled';
  if (status.online === false) {
    const cert = status.certificate;
    if (!cert) return 'team.certificate_unavailable';
    if (cert.state === 'expired' || cert.validBefore <= nowSecs) return 'team.certificate_expired';
  }
  return null;
}
