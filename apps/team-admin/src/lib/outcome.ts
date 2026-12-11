import { toast } from 'sonner';

import type { Outcome } from '../api/types';
import { navigate } from '../app/router';
import { t } from '../i18n';

/**
 * Tells the person what a gated call did: the usual success toast when the
 * change is applied, and a different, explicit one when the server only
 * recorded it for a second administrator (four-eyes, `202`). Returns whether
 * the change is in effect, so callers never update the screen as if it were.
 */
export function announce<T>(outcome: Outcome<T>, applied?: string): boolean {
  if (outcome.status === 'applied') {
    if (applied) toast.success(applied);
    return true;
  }
  toast.info(t('fourEyes.sent'), {
    description: t('fourEyes.sentHint', { summary: outcome.change.summary }),
    action: { label: t('fourEyes.open'), onClick: () => navigate('/changes') },
  });
  return false;
}
