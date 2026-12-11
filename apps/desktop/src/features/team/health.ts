import type { Status } from '../../shared/ui/status-indicator';
import type { TeamHealth } from '../../stores/team';

/** The kit's status mark for each team state (shape and colour, never colour alone). */
export const HEALTH_STATUS: Record<TeamHealth, Status> = {
  ok: 'ok',
  syncing: 'connecting',
  expiring: 'warning',
  certExpired: 'warning',
  needsSignIn: 'error',
  offline: 'warning',
  pending: 'warning',
  disabled: 'error',
};
