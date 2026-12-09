import { useCallback, useEffect, useState } from 'react';

import { describeError } from '../../ipc/errors';
import { useAutomationRuns } from './runs';

/**
 * Loads the run history once per screen and says how it went: the first load
 * (`loading` — skeletons), a failure (`error` — the panels show it with «Повторить»
 * instead of «no runs») and `retry`. A retry keeps `loading` on until it settles.
 */
export function useRunsHistory(): {
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const loaded = useAutomationRuns((s) => s.loaded);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // The error is set when the load settles (never synchronously in the effect).
  const fetchRuns = useCallback(
    () =>
      useAutomationRuns
        .getState()
        .load()
        .then(
          () => setError(null),
          (e: unknown) => setError(describeError(e)),
        ),
    [],
  );
  useEffect(() => {
    void fetchRuns();
  }, [fetchRuns]);
  const retry = useCallback(() => {
    setPending(true);
    void fetchRuns().finally(() => setPending(false));
  }, [fetchRuns]);
  return { loading: !loaded && (error === null || pending), error: loaded ? null : error, retry };
}
