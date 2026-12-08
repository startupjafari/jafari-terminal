import { useEffect, useRef, useState } from 'react';

import { useSessions } from '../../../stores/sessions';
import { startPoller, type Poller } from './poller';

export interface ServerPoll<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

export interface ServerPollOptions {
  /** The interval is multiplied by this after a failure. */
  backoff?: number;
  /** False: no polling at all (a switch in the view is off). */
  enabled?: boolean;
}

/**
 * A server monitor while its view is shown (ТЗ §29): polls `load` on the
 * shared scheduler ([`startPoller`]) only while the session is connected
 * and someone can see it. A dropped connection stops it; when the session
 * is back the poll starts afresh with the old error cleared (no stale
 * error, no second poller). The data of before the drop stays until the
 * first new answer.
 */
export function useServerPoll<T>(
  sessionId: string,
  key: string,
  load: () => Promise<T>,
  intervalMs: number | null,
  describe: (e: unknown) => string,
  options: ServerPollOptions = {},
): ServerPoll<T> {
  const connected = useSessions((s) => s.sessions[sessionId]?.state === 'connected');
  const enabled = options.enabled ?? true;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const loadRef = useRef(load);
  const describeRef = useRef(describe);
  const intervalRef = useRef(intervalMs);
  const poller = useRef<Poller | null>(null);
  useEffect(() => {
    loadRef.current = load;
    describeRef.current = describe;
  }, [load, describe]);
  useEffect(() => {
    intervalRef.current = intervalMs;
    poller.current?.reschedule();
  }, [intervalMs]);

  const backoff = options.backoff;
  useEffect(() => {
    if (!connected || !enabled) return;
    let alive = true;
    // The first poll after (re)connecting clears an error of before.
    let fresh = true;
    const p = startPoller({
      key,
      backoff,
      interval: () => intervalRef.current,
      run: async () => {
        setLoading(true);
        if (fresh) {
          fresh = false;
          setError(null);
        }
        try {
          const v = await loadRef.current();
          if (!alive) return;
          setData(v);
          setError(null);
        } catch (e) {
          if (alive) setError(describeRef.current(e));
          throw e;
        } finally {
          if (alive) setLoading(false);
        }
      },
    });
    poller.current = p;
    return () => {
      alive = false;
      p.stop();
      if (poller.current === p) poller.current = null;
    };
    // `load` changes go through the ref (the next poll uses it); a new key
    // or session is a new poll.
  }, [sessionId, key, connected, enabled, backoff]);

  return { data, error, loading, refresh: () => poller.current?.kick() };
}
