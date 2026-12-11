import { useEffect } from 'react';
import { create } from 'zustand';
import type {
  AccessRequest,
  AccessRequestInput,
  RequestableAccess,
} from '@jafari-terminal/shared-types/team';

import { toIpcError, type IpcError } from '../ipc/errors';
import { onCoreEvent } from '../ipc/events';
import { teamApi } from '../ipc/team';
import { seesCatalog, useTeam } from './team';

/**
 * Access on request (docs/teams/CLIENT_IPC.md, Ф2) as the UI sees it: what
 * the member may ask for, their own requests, and — for approvers — the
 * requests awaiting their decision. Every list is read from the core only
 * when a screen shows it (each read is a Team Server request); afterwards
 * `teamAccessChanged` re-reads the lists that were read. The badge counts are
 * not here: they come with `TeamStatus.access`.
 */

export type ListPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface ListState<T> {
  items: T[] | null;
  phase: ListPhase;
  error: IpcError | null;
}

type ListName = 'requestable' | 'mine' | 'inbox' | 'granted';

interface TeamAccessStore {
  requestable: ListState<RequestableAccess>;
  mine: ListState<AccessRequest>;
  inbox: ListState<AccessRequest>;
  /** Phase 3: grants of others in force that this member may end early. */
  granted: ListState<AccessRequest>;
  /** The Team Server has no access on request (a phase 1 server). */
  unsupported: boolean;
  /** The Team Server cannot end a grant early from here (a phase 2 server). */
  endGrantUnsupported: boolean;

  loadRequestable: () => Promise<void>;
  loadMine: () => Promise<void>;
  loadInbox: () => Promise<void>;
  loadGranted: () => Promise<void>;
  /** Re-reads every list that has been read (`teamAccessChanged`). */
  refresh: () => Promise<void>;
  /** Rejects with the core's error (`validation.invalid` with `details.field`…). */
  request: (input: AccessRequestInput) => Promise<AccessRequest>;
  cancel: (id: string) => Promise<AccessRequest>;
  decide: (id: string, approve: boolean, comment: string) => Promise<AccessRequest>;
  /** Ends someone else's grant early; the row leaves the list. */
  endGrant: (id: string, comment: string) => Promise<AccessRequest>;
  /** Signed out, or another space: nothing of the old lists stays. */
  reset: () => void;
}

const empty = <T>(): ListState<T> => ({ items: null, phase: 'idle', error: null });

/** Stale answers (an older read finishing after a newer one) are dropped. */
const seq: Record<ListName, number> = { requestable: 0, mine: 0, inbox: 0, granted: 0 };

const READ = {
  requestable: () => teamApi.accessRequestable(),
  mine: () => teamApi.accessRequests(),
  inbox: () => teamApi.accessInbox(),
  granted: () => teamApi.accessGranted(),
} as const;

export const useTeamAccess = create<TeamAccessStore>((set, get) => {
  /** One list's state (the three lists hold different items, one shape). */
  const put = (name: ListName, value: ListState<unknown>, extra: Partial<TeamAccessStore> = {}) =>
    set({ [name]: value, ...extra } as Partial<TeamAccessStore>);

  const load = async (name: ListName) => {
    const n = (seq[name] += 1);
    const list: ListState<unknown> = get()[name];
    // Data on screen stays while it is re-read; only the first read shows loading.
    if (!list.items) put(name, { ...list, phase: 'loading', error: null });
    try {
      const items: unknown[] = await READ[name]();
      if (n !== seq[name]) return;
      put(
        name,
        { items, phase: 'ready', error: null },
        name === 'granted' ? { endGrantUnsupported: false } : { unsupported: false },
      );
    } catch (e) {
      if (n !== seq[name]) return;
      const error = toIpcError(e);
      const now: ListState<unknown> = get()[name];
      const next = { items: now.items, phase: now.items ? 'ready' : 'error', error } as const;
      // An older Team Server lacks only this list: the rest of the screen works.
      if (name === 'granted')
        put(name, next, { endGrantUnsupported: error.code === 'team.end_grant_unsupported' });
      else put(name, next, { unsupported: error.code === 'team.access_unsupported' });
    }
  };

  /** The counts in `TeamStatus.access` follow a change at once (the core also sends them). */
  const recount = () =>
    useTeam
      .getState()
      .load()
      .catch(() => {});

  const putMine = (r: AccessRequest) => {
    const items = get().mine.items ?? [];
    const next = items.some((x) => x.id === r.id)
      ? items.map((x) => (x.id === r.id ? r : x))
      : [r, ...items];
    set({ mine: { items: next, phase: 'ready', error: null } });
  };

  return {
    requestable: empty(),
    mine: empty(),
    inbox: empty(),
    granted: empty(),
    unsupported: false,
    endGrantUnsupported: false,

    loadRequestable: () => load('requestable'),
    loadMine: () => load('mine'),
    loadInbox: () => load('inbox'),
    loadGranted: () => load('granted'),

    refresh: async () => {
      const names = (['requestable', 'mine', 'inbox', 'granted'] as const).filter(
        (n) => get()[n].phase !== 'idle',
      );
      await Promise.all(names.map((n) => load(n)));
    },

    request: async (input) => {
      const created = await teamApi.accessRequest(input);
      putMine(created);
      void recount();
      return created;
    },

    cancel: async (id) => {
      const cancelled = await teamApi.accessCancel(id);
      putMine(cancelled);
      void recount();
      return cancelled;
    },

    decide: async (id, approve, comment) => {
      try {
        const decided = await teamApi.accessDecide(id, approve, comment);
        const items = get().inbox.items ?? [];
        set({ inbox: { items: items.filter((x) => x.id !== id), phase: 'ready', error: null } });
        // An approval is a grant in force: the list of them, when shown, follows.
        if (approve && get().granted.phase !== 'idle') void load('granted');
        return decided;
      } catch (e) {
        // Decided by someone else meanwhile, or gone: the list is re-read either way.
        const code = toIpcError(e).code;
        if (code === 'team.conflict' || code === 'team.not_found') void load('inbox');
        throw e;
      } finally {
        void recount();
      }
    },

    endGrant: async (id, comment) => {
      try {
        const ended = await teamApi.accessEndGrant(id, comment || undefined);
        const items = get().granted.items ?? [];
        set({ granted: { items: items.filter((x) => x.id !== id), phase: 'ready', error: null } });
        return ended;
      } catch (e) {
        const code = toIpcError(e).code;
        // Ended meanwhile (by time or by someone else), or gone: the list is re-read.
        if (code === 'team.conflict' || code === 'team.not_found') void load('granted');
        if (code === 'team.end_grant_unsupported') set({ endGrantUnsupported: true });
        throw e;
      }
    },

    reset: () => {
      seq.requestable += 1;
      seq.mine += 1;
      seq.inbox += 1;
      seq.granted += 1;
      set({
        requestable: empty(),
        mine: empty(),
        inbox: empty(),
        granted: empty(),
        unsupported: false,
        endGrantUnsupported: false,
      });
    },
  };
});

/**
 * While a screen of access on request is open: follows `teamAccessChanged`
 * (re-reads what is shown) and forgets the lists once the member is signed
 * out or the space changes.
 */
export function useTeamAccessFollow() {
  const signedIn = useTeam((s) => seesCatalog(s.status));
  const spaceId = useTeam((s) => s.status?.space?.spaceId ?? null);
  useEffect(() => {
    if (!signedIn) useTeamAccess.getState().reset();
  }, [signedIn, spaceId]);
  useEffect(() => {
    const stop = onCoreEvent((event) => {
      if (event.type === 'teamAccessChanged') void useTeamAccess.getState().refresh();
    });
    return () => {
      stop.then((f) => f()).catch(() => {});
    };
  }, []);
}
