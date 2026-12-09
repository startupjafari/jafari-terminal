import { useCallback, useState } from 'react';
import { toast } from 'sonner';

import { errorMessage } from '../api/errors';

/**
 * Runs one mutation at a time. `run` resolves to true on success (after an
 * optional success toast); a failure is either returned through `error` (for
 * forms that show it inline) or shown as a toast.
 */
export function useAction(options: { inlineError?: boolean } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inline = options.inlineError ?? false;

  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
      setBusy(true);
      setError(undefined);
      try {
        await fn();
        if (success) toast.success(success);
        return true;
      } catch (e) {
        const message = errorMessage(e);
        if (inline) setError(message);
        else toast.error(message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [inline],
  );

  const reset = useCallback(() => setError(undefined), []);
  return { busy, error, run, reset, setError };
}
