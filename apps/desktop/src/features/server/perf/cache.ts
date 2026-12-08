import { useSessions } from '../../../stores/sessions';

/**
 * Rarely changing server data, cached per connection (ТЗ §29 «кэширование
 * редко изменяемых данных»): repositories found on the server, the
 * Kubernetes cluster overview (contexts, namespaces) … Opening a section
 * again within `ttl` costs no command; «Обновить» (`force`) asks the server.
 *
 * An entry goes when its connection drops (it may come back to a changed
 * server) or closes. Two requests for the same key at once share one
 * command. Failures are not cached.
 */
interface Entry {
  at: number;
  value?: unknown;
  pending?: Promise<unknown>;
}

const entries = new Map<string, Map<string, Entry>>();

function forSession(sessionId: string): Map<string, Entry> {
  let m = entries.get(sessionId);
  if (!m) {
    m = new Map();
    entries.set(sessionId, m);
  }
  return m;
}

export async function cached<T>(
  sessionId: string,
  key: string,
  ttlMs: number,
  fetch: () => Promise<T>,
  force = false,
): Promise<T> {
  const m = forSession(sessionId);
  const e = m.get(key);
  if (e?.pending) return e.pending as Promise<T>;
  if (!force && e && 'value' in e && Date.now() - e.at < ttlMs) return e.value as T;
  const pending = fetch();
  const entry: Entry = { at: Date.now(), pending };
  m.set(key, entry);
  try {
    const value = await pending;
    // Invalidated meanwhile (the connection dropped): do not bring it back.
    if (entries.get(sessionId)?.get(key) === entry) {
      entry.value = value;
      entry.at = Date.now();
      delete entry.pending;
    }
    return value;
  } catch (e) {
    if (entries.get(sessionId)?.get(key) === entry) m.delete(key);
    throw e;
  }
}

/** Drops one key, or everything of a connection. */
export function invalidate(sessionId: string, key?: string): void {
  if (key === undefined) entries.delete(sessionId);
  else entries.get(sessionId)?.delete(key);
}

/** Forgets everything (tests: each starts with an empty cache). */
export function clearCache(): void {
  entries.clear();
}

/** Keys cached for a connection (tests, diagnostics). */
export function cachedKeys(sessionId: string): string[] {
  return [...(entries.get(sessionId)?.keys() ?? [])];
}

useSessions.subscribe((s) => {
  for (const id of [...entries.keys()])
    if (s.sessions[id]?.state !== 'connected') entries.delete(id);
});
