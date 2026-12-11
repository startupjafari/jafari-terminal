import { create } from 'zustand';
import type {
  CoreEvent,
  PaneSpec,
  SessionInfo,
  TerminalSettings,
} from '@jafari-terminal/shared-types';

import { onSessionChanged } from '../app/notices';
import { SHORTCUT_LABELS } from '../app/shortcuts';
import { currentTheme } from '../app/theme';
import { INITIAL_GRID } from '../features/terminal/fit';
import {
  createTerm,
  getTerm,
  pasteText,
  terminalOptions,
  writeFrame,
} from '../features/terminal/registry';
import { isMultiline, sanitizeTitle } from '../features/terminal/sanitize';
import { reportToCore } from '../boot';
// ── s7b: smart visualization ──
import { attachSmartViz, detachSmartViz } from '../features/smartviz/attach';
// ── end s7b ──
import { api, type Credentials } from '../ipc/api';
import { describeError, IpcError } from '../ipc/errors';
import { teamApi } from '../ipc/team';
import { PERSONAL_FORBIDDEN } from '../features/team/errors';
import { parseTeamProfileId, takeVia } from '../features/team/ids';
import { useSettings } from './settings';
import { personalServersBlocked } from './team';
import { toast } from './toasts';

export interface PasteRequest {
  sessionId: string;
  text: string;
}

interface SessionsState {
  /** Live sessions known to the UI, by id. */
  sessions: Record<string, SessionInfo>;
  /** Sanitised titles set by the shell (OSC 0/2). */
  remoteTitles: Record<string, string>;
  paste: PasteRequest | null;
  /** Starts a session for a pane spec; returns its id, or null on failure. */
  start: (spec: PaneSpec, credentials?: Credentials | null) => Promise<string | null>;
  close: (id: string) => Promise<void>;
  reconnect: (id: string, credentials?: Credentials | null) => Promise<void>;
  applyEvent: (event: CoreEvent) => void;
  requestPaste: (sessionId: string, text: string) => void;
  resolvePaste: (accept: boolean) => void;
}

/** Called when the core reports a session gone (set by the layout store). */
let onClosed: (id: string) => void = () => {};
export function setOnSessionClosed(f: (id: string) => void) {
  onClosed = f;
}

export function sessionTitle(id: string | null | undefined): string | null {
  if (!id) return null;
  const s = useSessions.getState();
  return s.remoteTitles[id] || s.sessions[id]?.title || null;
}

export const useSessions = create<SessionsState>((set, get) => ({
  sessions: {},
  remoteTitles: {},
  paste: null,

  start: async (spec, credentials = null) => {
    const terminal = useSettings.getState().settings?.terminal;
    // Frames can arrive before the call returns the session id: buffer them.
    let ready: ((frame: ArrayBuffer) => void) | null = null;
    const early: ArrayBuffer[] = [];
    const onOutput = (frame: ArrayBuffer) => (ready ? ready(frame) : early.push(frame));
    try {
      // The pane is laid out once the session exists; until then the PTY and
      // the grid share this size, so early output (motd, prompt) wraps alike.
      const { cols, rows } = INITIAL_GRID;
      const info =
        spec.type === 'local'
          ? await openLocalShell(spec.shellId, terminal?.defaultShell ?? '', (shellId) =>
              api.sessionOpenLocal(shellId, cols, rows, onOutput),
            )
          : await openSsh(spec.profileId, cols, rows, credentials, onOutput);
      const handle = createTerm(
        info.id,
        terminalOptions(terminal ?? DEFAULT_TERMINAL, currentTheme()),
        termHooks(info.id),
        INITIAL_GRID,
      );
      // ── s7b: submitted command lines of SSH terminals (ТЗ §23) ──
      if (spec.type === 'ssh') attachSmartViz(info.id, handle.term);
      // ── end s7b ──
      const ack = (n: number) => void api.streamAck(info.id, n).catch(() => {});
      // A session handed to another window (`releaseSession`) has no
      // terminal here any more: a late frame is dropped, not written.
      ready = (frame) => {
        if (getTerm(info.id) === handle) writeFrame(handle, frame, ack);
      };
      early.forEach((f) => ready!(f));
      set((s) => ({ sessions: { ...s.sessions, [info.id]: s.sessions[info.id] ?? info } }));
      // A state change may have been emitted before this call returned (e.g.
      // an SSH host key error): catch up; revisions drop stale snapshots.
      const latest = (await api.sessionsList()).find((x) => x.id === info.id);
      if (latest) get().applyEvent({ type: 'sessionChanged', session: latest });
      return info.id;
    } catch (e) {
      toast.error(`Не удалось открыть сессию: ${describeError(e)}`);
      return null;
    }
  },

  close: async (id) => {
    try {
      await api.sessionClose(id);
    } catch (e) {
      if ((e as { code?: string }).code !== 'not_found') toast.error(describeError(e));
    }
    forget(id);
  },

  reconnect: async (id, credentials = null) => {
    try {
      await api.sessionReconnect(id, credentials);
    } catch (e) {
      toast.error(describeError(e));
    }
  },

  applyEvent: (event) => {
    if (event.type === 'sessionChanged') {
      const { session } = event;
      const known = get().sessions[session.id];
      // Ignore sessions this window did not open, and snapshots older than
      // what we have (events and list responses can cross in flight).
      if (!known || session.revision < known.revision) return;
      if (
        session.state === 'disconnected' &&
        known.state !== 'disconnected' &&
        session.kind.type === 'local'
      ) {
        getTerm(session.id)?.term.write(
          `\r\n\x1b[2m[процесс завершён, код ${session.exit?.code ?? '?'}${closeHint()}]\x1b[0m\r\n`,
        );
      }
      set((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
      // Lost for good while the window is in the background: tell the OS.
      onSessionChanged(known, session);
      if (session.state === 'connected' && known.state !== 'connected') {
        // The remote PTY was requested with the size known when connecting
        // started; the pane was usually fitted meanwhile.
        if (session.kind.type === 'ssh') getTerm(session.id)?.sizer.resync();
        // After a dialog (host key, password) the user expects to type at once.
        setTimeout(() => focusIfActive(session.id), 0);
      }
    } else if (event.type === 'sessionClosed') {
      if (get().sessions[event.id]) {
        forget(event.id);
        onClosed(event.id);
      }
    }
  },

  requestPaste: (sessionId, text) => set({ paste: { sessionId, text } }),
  resolvePaste: (accept) => {
    const req = get().paste;
    set({ paste: null });
    const term = req ? getTerm(req.sessionId)?.term : undefined;
    if (accept && req && term) pasteText(term, req.text);
    term?.focus();
  },
}));

/**
 * Opens an SSH session: a team server's (`team:<server>:<os user>`, team mode —
 * no credentials, the core uses the device's certificate) or a saved
 * profile's. While the team space forbids personal servers the UI enforces it
 * here, the one place every personal connection starts from.
 */
function openSsh(
  profileId: string,
  cols: number,
  rows: number,
  credentials: Credentials | null,
  onOutput: (frame: ArrayBuffer) => void,
): Promise<SessionInfo> {
  const team = parseTeamProfileId(profileId);
  if (team)
    return teamApi.connect(
      team.serverId,
      team.osUser,
      cols,
      rows,
      onOutput,
      // «Через шлюз» asked for this one connection (features/team/connect.ts).
      takeVia(profileId),
    );
  if (personalServersBlocked())
    return Promise.reject(
      new IpcError({ code: PERSONAL_FORBIDDEN, message: 'personal servers are not allowed' }),
    );
  return api.sessionOpenSsh(profileId, cols, rows, credentials, onOutput);
}

/**
 * Opens a local shell: the pane's own shell, else the default from the
 * settings, else the system's. A default shell that is gone (uninstalled,
 * settings from another machine) falls back to the system's with a warning
 * in the log — the settings page points it out. A shell the pane names
 * itself still fails: the user asked for that one.
 */
export async function openLocalShell<T>(
  paneShell: string | null,
  defaultShell: string,
  open: (shellId: string | null) => Promise<T>,
): Promise<T> {
  if (paneShell || !defaultShell) return open(paneShell);
  try {
    return await open(defaultShell);
  } catch (e) {
    if ((e as { code?: string }).code !== 'pty.shell_not_found') throw e;
    reportToCore('warn', `default shell "${defaultShell}" not found; using the system default`);
    return open(null);
  }
}

/** How a moved session's screen arrives (`features/workspace/screen.ts`). */
export interface AdoptedScreen {
  /** Written into the new terminal before any live output. */
  data: string;
  cols: number;
  rows: number;
  /** The shell's own title (OSC 0/2) the other window showed. */
  title: string | null;
}

/**
 * Shows a session another window had (its tab moved here): a terminal with
 * the copied screen, then `attach` points the session's output at this
 * window (`app_session_adopt`). False when the session is gone.
 */
export async function adoptSession(
  info: SessionInfo,
  screen: AdoptedScreen,
  attach: (onOutput: (frame: ArrayBuffer) => void) => Promise<void>,
): Promise<boolean> {
  const terminal = useSettings.getState().settings?.terminal;
  const handle = createTerm(
    info.id,
    terminalOptions(terminal ?? DEFAULT_TERMINAL, currentTheme()),
    termHooks(info.id),
  );
  // ── s7b ──
  if (info.kind.type === 'ssh') attachSmartViz(info.id, handle.term);
  // ── end s7b ──
  // The copy is laid out at the size it had; the pane fits it afterwards.
  handle.term.resize(Math.max(2, screen.cols), Math.max(1, screen.rows));
  if (screen.data) handle.term.write(screen.data);
  const ack = (n: number) => void api.streamAck(info.id, n).catch(() => {});
  useSessions.setState((s) => ({
    sessions: { ...s.sessions, [info.id]: info },
    remoteTitles: screen.title ? { ...s.remoteTitles, [info.id]: screen.title } : s.remoteTitles,
  }));
  try {
    await attach((frame) => {
      if (getTerm(info.id) === handle) writeFrame(handle, frame, ack);
    });
  } catch {
    forget(info.id);
    return false;
  }
  // Its state may have moved on while the tab travelled (events about it
  // were ignored here until now), or it may have ended.
  const list = await api.sessionsList().catch(() => null);
  if (!list) return true;
  const latest = list.find((x) => x.id === info.id);
  if (!latest) {
    forget(info.id);
    return false;
  }
  useSessions.getState().applyEvent({ type: 'sessionChanged', session: latest });
  return true;
}

/**
 * Lets go of a session another window shows now: its terminal goes, the
 * session itself keeps running (unlike `close`).
 */
export function releaseSession(id: string) {
  forget(id);
}

/** Focuses a session's terminal when it is the one on screen (set by layout). */
let focusIfActive: (id: string) => void = () => {};
export function setFocusIfActive(f: (id: string) => void) {
  focusIfActive = f;
}

function forget(id: string) {
  // ── s7b ──
  detachSmartViz(id);
  // ── end s7b ──
  getTerm(id)?.dispose();
  useSessions.setState((s) => {
    const sessions = { ...s.sessions };
    const remoteTitles = { ...s.remoteTitles };
    delete sessions[id];
    delete remoteTitles[id];
    return { sessions, remoteTitles };
  });
}

const DEFAULT_TERMINAL: TerminalSettings = {
  fontSize: 13,
  fontFamily: '',
  scrollback: 5000,
  cursorBlink: true,
  copyOnSelect: false,
  confirmMultilinePaste: true,
  defaultShell: '',
  renderer: 'auto',
};

function termHooks(sessionId: string) {
  return {
    onTitle: (raw: string) => {
      const title = sanitizeTitle(raw);
      useSessions.setState((s) => ({ remoteTitles: { ...s.remoteTitles, [sessionId]: title } }));
    },
    onInputError: (e: unknown) => {
      // Input after the shell exited is expected to fail; stay quiet then.
      if (useSessions.getState().sessions[sessionId]?.state === 'connected')
        toast.error(describeError(e));
    },
    onAppKey: (e: KeyboardEvent) => isAppChord(e),
    onPaste: (text: string) => !needsPasteConfirmation(sessionId, text),
    onSelection: (text: string) => {
      if (useSettings.getState().settings?.terminal.copyOnSelect) {
        void navigator.clipboard?.writeText(text).catch(() => {});
      }
    },
  };
}

/** Asks first if the setting is on and the text has line breaks. */
function needsPasteConfirmation(sessionId: string, text: string): boolean {
  const confirm = useSettings.getState().settings?.terminal.confirmMultilinePaste ?? true;
  if (confirm && isMultiline(text)) {
    useSessions.getState().requestPaste(sessionId, text);
    return true;
  }
  return false;
}

/** Paste from the app (the copy/paste chords) with the same guard as a native paste. */
export function pasteInto(sessionId: string, text: string) {
  const term = getTerm(sessionId)?.term;
  if (term && !needsPasteConfirmation(sessionId, text)) pasteText(term, text);
}

/** Set by the shortcuts layer; lets xterm hand app chords back to the app. */
let isAppChord: (e: KeyboardEvent) => boolean = () => false;
export function setAppChordFilter(f: (e: KeyboardEvent) => boolean) {
  isAppChord = f;
}

/** « — <chord> закрывает панель» for the current binding, or nothing if unbound. */
function closeHint(): string {
  const chord = SHORTCUT_LABELS.closePane;
  return chord ? ` — ${chord} закрывает панель` : '';
}
