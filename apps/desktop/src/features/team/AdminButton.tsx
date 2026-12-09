import { useState } from 'react';
import { ExternalLink } from 'lucide-react';

import { Button } from '../../components/Button';
import { describeError, toIpcError } from '../../ipc/errors';
import { teamApi } from '../../ipc/team';
import { t, type MessageKey } from '../../shared/i18n';
import { useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';

const SIGN_IN_REASONS = [
  'team.handoff_disabled',
  'team.forbidden',
  'team.signed_out',
  'team.handoff_unsupported',
] as const;

/**
 * «Управление командой» (TD-029): the core opens the web admin in the system
 * browser — signed in through a one-time pass when it can, else on the
 * console's sign-in page — and says which. The address (with the pass in it)
 * never reaches the UI, so nothing here shows or logs it. Resolves when the
 * person has been told what happened.
 */
export async function openTeamAdmin(): Promise<void> {
  try {
    const opened = await teamApi.openAdmin();
    if (opened.signedIn) {
      toast.success(t('team.admin.opened'));
      return;
    }
    const reason = SIGN_IN_REASONS.find((r) => r === opened.reason);
    toast.info(
      t(
        reason
          ? (`team.admin.signIn.${reason.slice('team.'.length)}` as MessageKey)
          : 'team.admin.signIn.other',
      ),
    );
  } catch (e) {
    const err = toIpcError(e);
    if (err.code === 'team.browser_unavailable') {
      // The pass is not offered for copying: only the space's own address is.
      const url = useTeam.getState().status?.space?.serverUrl ?? '';
      toast.error(t('team.admin.browserFailed', { url }));
      return;
    }
    toast.error(describeError(err));
  }
}

/**
 * The button itself: only for a member whose role has the console
 * (`capabilities.openAdmin` — owner, admin, auditor); nothing for others.
 */
export function TeamAdminButton({ variant }: { variant?: 'primary' | 'secondary' }) {
  const allowed = useTeam((s) => s.status?.capabilities?.openAdmin === true);
  const [busy, setBusy] = useState(false);
  if (!allowed) return null;
  return (
    <Button
      variant={variant}
      icon={<ExternalLink size={16} />}
      busy={busy}
      title={t('team.admin.hint')}
      onClick={async () => {
        setBusy(true);
        try {
          await openTeamAdmin();
        } finally {
          setBusy(false);
        }
      }}
    >
      {t('team.admin.open')}
    </Button>
  );
}
