import type { CaInfo } from '@jafari-terminal/shared-types/team';

export type CaState = 'signing' | 'trust-only' | 'retired';
export type CaKind = 'user' | 'host';

/**
 * `CaInfo.state` (phase 2). A server that does not send it (phase 1) only has
 * `active`, where the active CA is the signing one.
 */
export function caState(ca: CaInfo): CaState {
  if (ca.state === 'signing' || ca.state === 'trust-only' || ca.state === 'retired') {
    return ca.state;
  }
  return ca.active ? 'signing' : 'trust-only';
}

/** A CA that servers and clients must still trust. */
export function isTrusted(ca: CaInfo): boolean {
  return caState(ca) !== 'retired';
}

/** The previous CA of a rotation that has not been retired yet, if any. */
export function openRotation(cas: readonly CaInfo[], kind: CaKind): CaInfo | undefined {
  return cas.find((c) => c.kind === kind && caState(c) === 'trust-only');
}

/** Why a trust-only CA cannot be retired yet; empty = it can. */
export function retireBlockers(ca: CaInfo): readonly string[] {
  return caState(ca) === 'trust-only' ? (ca.blockers ?? []) : [];
}

const STATE_ORDER: Record<CaState, number> = { signing: 0, 'trust-only': 1, retired: 2 };

/** User CAs first, then host; within a kind: signing, trust-only, retired, newest first. */
export function sortCas(cas: readonly CaInfo[]): CaInfo[] {
  return [...cas].sort(
    (a, b) =>
      Number(a.kind !== 'user') - Number(b.kind !== 'user') ||
      STATE_ORDER[caState(a)] - STATE_ORDER[caState(b)] ||
      b.createdAt - a.createdAt,
  );
}
