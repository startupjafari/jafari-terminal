import type { AdminCounts, Member } from '@jafari-terminal/shared-types/team';

import { TeamApiError } from '../api/errors';
import type { TeamApi } from '../api/types';
import { nowUnix } from './format';

type CountsApi = Pick<
  TeamApi,
  'adminCounts' | 'listPendingChanges' | 'accessRequestsToDecide' | 'listNotifications'
>;

/** The route does not exist: a Team Server from before `GET /admin/counts`. */
function unsupported(e: unknown): boolean {
  return e instanceof TeamApiError && e.status === 404;
}

/**
 * The counters of the admin badges (admin, owner, auditor): one call to
 * `GET /admin/counts`. An older server answers `404`; then the same numbers
 * are counted from the lists, as the console did before the route existed.
 */
export async function readAdminCounts(
  api: CountsApi,
  me: Pick<Member, 'id' | 'role'>,
): Promise<AdminCounts> {
  try {
    return await api.adminCounts();
  } catch (e) {
    if (!unsupported(e)) throw e;
  }
  const [changes, toDecide, unread] = await Promise.all([
    api.listPendingChanges('pending'),
    api.accessRequestsToDecide(),
    api.listNotifications({ unread: true }),
  ]);
  const now = nowUnix();
  const open = changes.filter((c) => c.status === 'pending' && c.expiresAt > now);
  const decides = me.role === 'owner' || me.role === 'admin';
  return {
    pendingChanges: open.length,
    changesAwaitingMe: decides ? open.filter((c) => c.authorMemberId !== me.id).length : 0,
    unreadNotifications: unread.length,
    approvalInbox: toDecide.length,
  };
}
