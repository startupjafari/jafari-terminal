import { Suspense, lazy } from 'react';

import { useStepOffer } from './offer';

const SaveStepDialog = lazy(() => import('./SaveStepDialog'));

/** App-level host of «Сохранить как runbook»: loads the dialog only when asked. */
export function AutomationHost() {
  const open = useStepOffer((s) => s.draft !== null);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <SaveStepDialog />
    </Suspense>
  );
}
