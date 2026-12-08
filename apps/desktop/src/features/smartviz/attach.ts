import type { Terminal } from '@xterm/xterm';

import { CommandWatcher } from './watch';

/**
 * The terminal side of Smart Command Visualization (ADR-0031), kept free of
 * the UI so the session store can attach it without loading sections: each
 * SSH terminal gets a watcher; submitted lines go to the sink the
 * suggestion store installs.
 */
type Sink = (sessionId: string, line: string, cwd: string | null) => void;

let sink: Sink | null = null;
const watchers = new Map<string, CommandWatcher>();

export function setCommandSink(next: Sink | null) {
  sink = next;
}

/** Watches an SSH session's terminal (once). */
export function attachSmartViz(sessionId: string, term: Terminal) {
  if (watchers.has(sessionId)) return;
  watchers.set(
    sessionId,
    new CommandWatcher(term, {
      onCommand: (line, cwd) => sink?.(sessionId, line, cwd),
    }),
  );
}

/** The session's terminal is gone (closed, moved to another window). */
export function detachSmartViz(sessionId: string) {
  watchers.get(sessionId)?.dispose();
  watchers.delete(sessionId);
  // An empty line only clears the session's shown suggestion.
  sink?.(sessionId, '', null);
}

/** Test/diagnostics helper. */
export const watcherOf = (sessionId: string) => watchers.get(sessionId);
