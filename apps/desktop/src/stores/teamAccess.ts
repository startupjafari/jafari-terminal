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

type ListName = 'requestable' | 'mine' | 'inbox';

interface TeamAccessStore {
  requestable: ListState<RequestableAccess>;
  mine: ListState<AccessRequest>;
  inbox: ListState<AccessRequest>;
  /** The Team Server has no access on request (a phase 1 server). */
  unsupported: boolean;

  loadRequestable: () => Promise<void>;
  loadMine: () => Promise<void>;
  loadInbox: () => Promise<void>;
  /** Re-reads every list that has been read (`teamAccessChanged`). */
  refresh: () => Promise<void>;
  /** Rejects with the core's error (`validation.invalid` with `details.field`…). */
  request: (input: AccessRequestInput) => Promise<AccessRequest>;
  cancel: (id: string) => Promise<AccessRequest>;
  decide: (id: string, approve: boolean, comment: string) => Promise<AccessRequest>;
  /** Signed out, or another space: nothing of the old lists stays. */
  reset: () => void;
}

const empty = <T>(): ListState<T> => ({ items: null, phase: 'idle', error: null });

/** Stale answers (an older read finishing after a newer one) are dropped. */
const seq: Record<ListName, number> = { requestable: 0, mine: 0, inbox: 0 };

const READ = {
  requestable: () => teamApi.accessRequestable(),
  mine: () => teamApi.accessRequests(),
  inbox: () => teamApi.accessInbox(),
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
      put(name, { items, phase: 'ready', error: null }, { unsupported: false });
    } catch (e) {
      if (n !== seq[name]) return;
      const error = toIpcError(e);
      const now: ListState<unknown> = get()[name];
      put(
        name,
        { items: now.items, phase: now.items ? 'ready' : 'error', error },
        { unsupported: error.code === 'team.access_unsupported' },
      );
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
    unsupported: false,

    loadRequestable: () => load('requestable'),
    loadMine: () => load('mine'),
    loadInbox: () => load('inbox'),

    refresh: async () => {
      const names = (['requestable', 'mine', 'inbox'] as const).filter(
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

    reset: () => {
      seq.requestable += 1;
      seq.mine += 1;
      seq.inbox += 1;
      set({ requestable: empty(), mine: empty(), inbox: empty(), unsupported: false });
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
