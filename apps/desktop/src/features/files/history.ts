import type { Side } from '../../stores/files';

/**
 * Back/forward history of one file panel, as in a file manager: every folder
 * the panel shows is a visit; «Назад» and «Вперёд» step through them. Pure
 * functions over a small value, so the panel keeps it in React state.
 */
export interface PathHistory {
  back: string[];
  forward: string[];
  /** The folder the history is at (the panel's path once it got there). */
  at: string;
}

/** Most folders remembered behind the current one. */
export const HISTORY_LIMIT = 50;

export const emptyHistory = (at = ''): PathHistory => ({ back: [], forward: [], at });

/** The panel moved to `path` by itself (a folder opened, a path typed, a link). */
export function visit(h: PathHistory, path: string): PathHistory {
  if (h.at === path) return h;
  // The first folder the panel shows is where history starts.
  if (!h.at) return { ...h, at: path };
  return { back: [...h.back, h.at].slice(-HISTORY_LIMIT), forward: [], at: path };
}

export function stepBack(h: PathHistory): PathHistory {
  const to = h.back.at(-1);
  if (to === undefined) return h;
  return { back: h.back.slice(0, -1), forward: [h.at, ...h.forward], at: to };
}

export function stepForward(h: PathHistory): PathHistory {
  const to = h.forward[0];
  if (to === undefined) return h;
  return { back: [...h.back, h.at], forward: h.forward.slice(1), at: to };
}

/**
 * The path of `name` inside the folder `dir` of a side: POSIX on the server; on
 * this computer the folder's own separator (a Windows path keeps `\`).
 */
export function childPath(side: Side, dir: string, name: string): string {
  const sep = side === 'local' && dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
}
