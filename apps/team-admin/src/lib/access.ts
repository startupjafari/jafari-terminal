import type { AccessRequest, Policy } from '@jafari-terminal/shared-types/team';

/** `access::DEFAULT_MAX_REQUEST_SECS` of the server: used when a policy says 0. */
export const DEFAULT_MAX_REQUEST_SECS = 8 * 3600;
/** `access::MIN_REQUEST_SECS` / `MAX_REQUEST_SECS`. */
export const MIN_REQUEST_SECS = 5 * 60;
export const MAX_REQUEST_SECS = 7 * 86_400;

export function maxRequestSecs(policy: Pick<Policy, 'maxRequestSecs'>): number {
  return policy.maxRequestSecs ? policy.maxRequestSecs : DEFAULT_MAX_REQUEST_SECS;
}

export function maxRequestValid(secs: number): boolean {
  return (
    secs === 0 || (Number.isInteger(secs) && secs >= MIN_REQUEST_SECS && secs <= MAX_REQUEST_SECS)
  );
}

/** An approved request whose grant still runs: the only kind an admin can revoke. */
export function grantRunning(request: AccessRequest, now: number): boolean {
  return (
    request.status === 'approved' &&
    request.grantExpiresAt !== null &&
    request.grantExpiresAt > now
  );
}

/** Still waiting for a decision (the server reports an overdue one as `expired`). */
export function awaitingDecision(request: AccessRequest, now: number): boolean {
  return request.status === 'pending' && request.expiresAt > now;
}
