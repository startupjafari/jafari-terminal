import { create } from 'zustand';
import type { FileSide } from '@jafari-terminal/shared-types';

/** The file the text editor shows. */
export interface EditTarget {
  side: FileSide;
  /** The SFTP browser for the remote side; null for a local file. */
  browserId: string | null;
  path: string;
  name: string;
  /** Where it is, for the title: «Этот компьютер» or the server's name. */
  where: string;
}

/** One file per side and browser: opening it again focuses its tab. */
export const docKey = (t: Pick<EditTarget, 'side' | 'browserId' | 'path'>): string =>
  `${t.side}:${t.browserId ?? ''}:${t.path}`;

interface EditorState {
  /** The file of the modal editor (SFTP tab, local files). */
  target: EditTarget | null;
  /** Opens a file (one at a time: the open editor asks about unsaved changes first). */
  open: (t: EditTarget) => void;
  close: () => void;
}

export const useEditor = create<EditorState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

/** The editor of one server (its SSH session): open files as tabs. */
export interface ServerDocs {
  docs: EditTarget[];
  /** `docKey` of the shown file. */
  active: string | null;
  /** `docKey`s with unsaved changes. */
  dirty: string[];
}

const NO_DOCS: ServerDocs = Object.freeze({ docs: [], active: null, dirty: [] }) as ServerDocs;

/** Most files one server's editor keeps open; the oldest clean one gives way. */
export const MAX_DOCS = 20;

interface ServerEditorState {
  bySession: Record<string, ServerDocs>;
  /** Opens (or focuses) a file in the server's editor. */
  openDoc: (sessionId: string, target: EditTarget) => void;
  /** Closes a tab (the caller asked about unsaved changes). */
  closeDoc: (sessionId: string, key: string) => void;
  activate: (sessionId: string, key: string) => void;
  setDirty: (sessionId: string, key: string, dirty: boolean) => void;
  /** The session is gone: its tabs go with it. */
  forget: (sessionId: string) => void;
}

export function docsOf(s: { bySession: Record<string, ServerDocs> }, sessionId: string) {
  return s.bySession[sessionId] ?? NO_DOCS;
}

export const useServerEditor = create<ServerEditorState>((set, get) => {
  const patch = (sessionId: string, f: (d: ServerDocs) => ServerDocs) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: f(docsOf(s, sessionId)) } }));
  return {
    bySession: {},
    openDoc: (sessionId, target) =>
      patch(sessionId, (d) => {
        const key = docKey(target);
        if (d.docs.some((x) => docKey(x) === key)) return { ...d, active: key };
        let docs = [...d.docs, target];
        // Too many tabs: drop the oldest one without unsaved changes.
        if (docs.length > MAX_DOCS) {
          const victim = docs.find((x) => !d.dirty.includes(docKey(x)));
          if (victim) docs = docs.filter((x) => x !== victim);
        }
        return { ...d, docs, active: key };
      }),
    closeDoc: (sessionId, key) =>
      patch(sessionId, (d) => {
        const i = d.docs.findIndex((x) => docKey(x) === key);
        if (i < 0) return d;
        const docs = d.docs.filter((_, j) => j !== i);
        // The neighbour to the left (or the new first) becomes active.
        const next = d.active === key ? (docs[Math.max(0, i - 1)] ?? null) : null;
        return {
          docs,
          active: d.active === key ? (next ? docKey(next) : null) : d.active,
          dirty: d.dirty.filter((k) => k !== key),
        };
      }),
    activate: (sessionId, key) => patch(sessionId, (d) => ({ ...d, active: key })),
    setDirty: (sessionId, key, dirty) => {
      const d = docsOf(get(), sessionId);
      if (d.dirty.includes(key) === dirty) return;
      patch(sessionId, (x) => ({
        ...x,
        dirty: dirty ? [...x.dirty, key] : x.dirty.filter((k) => k !== key),
      }));
    },
    forget: (sessionId) =>
      set((s) => {
        if (!s.bySession[sessionId]) return s;
        const rest = { ...s.bySession };
        delete rest[sessionId];
        return { bySession: rest };
      }),
  };
});
