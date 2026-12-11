import { useCallback, useState } from 'react';
import { toast } from 'sonner';

import { errorMessage, serverReason } from '../api/errors';
import type { Outcome } from '../api/types';
import { announce } from './outcome';

/** What a call the four-eyes rule may hold back ended with. */
export type GatedResult = 'applied' | 'pending' | 'failed';

/**
 * Runs one mutation at a time. `run` resolves to true on success (after an
 * optional success toast); a failure is either returned through `error` (for
 * forms that show it inline) or shown as a toast.
 */
export function useAction(options: { inlineError?: boolean; withReason?: boolean } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inline = options.inlineError ?? false;
  const withReason = options.withReason ?? false;

  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
      setBusy(true);
      setError(undefined);
      try {
        await fn();
        if (success) toast.success(success);
        return true;
      } catch (e) {
        // `withReason`: the server's own sentence matters here (why a label
        // is taken, why a decision is no longer possible).
        const reason = withReason ? serverReason(e) : undefined;
        const message = reason ? `${errorMessage(e)} (${reason})` : errorMessage(e);
        if (inline) setError(message);
        else toast.error(message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [inline, withReason],
  );

  /**
   * A call that may answer `202` + `PendingChange` (four-eyes): the success
   * toast only when it is applied, the «sent for approval» notice otherwise.
   */
  const gated = useCallback(
    async (fn: () => Promise<Outcome<unknown>>, applied?: string): Promise<GatedResult> => {
      let outcome: Outcome<unknown> | undefined;
      const ok = await run(async () => {
        outcome = await fn();
      });
      if (!ok || !outcome) return 'failed';
      return announce(outcome, applied) ? 'applied' : 'pending';
    },
    [run],
  );

  const reset = useCallback(() => setError(undefined), []);
  return { busy, error, run, gated, reset, setError };
}
