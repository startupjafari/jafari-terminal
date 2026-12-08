import type { CertInfo, TlsState, ValidityState } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';
import type { Status } from '../../../shared/ui/status-indicator';

/**
 * Plain-word explanations of certificate and TLS problems (ТЗ §29): what the
 * user sees first; the tool's own words stay under «Технические подробности».
 * Only explains — every check still runs on the server or in the core, and
 * nothing here relaxes a verdict.
 */

/** The status mark of a certificate's validity (shape + colour + the label next to it). */
export const VALIDITY_STATUS: Record<ValidityState, Status> = {
  valid: 'ok',
  expiring: 'warning',
  expired: 'error',
  notYetValid: 'unknown',
};

/** Share of the validity period already gone, 0..1 (null — the dates make no sense). */
export function elapsedShare(
  c: Pick<CertInfo, 'notBefore' | 'notAfter'>,
  now: number,
): number | null {
  const span = c.notAfter - c.notBefore;
  if (!Number.isFinite(span) || span <= 0) return null;
  return Math.min(1, Math.max(0, (now - c.notBefore) / span));
}

/** OpenSSL `X509_V_ERR_*` codes people meet, in words. */
const VERIFY_CODE: Record<number, MessageKey> = {
  2: 'ui3.security.certs.v.noIssuer',
  9: 'ui3.security.certs.v.notYetValid',
  10: 'ui3.security.certs.v.expired',
  18: 'ui3.security.certs.v.selfSigned',
  19: 'ui3.security.certs.v.selfSignedChain',
  20: 'ui3.security.certs.v.noLocalIssuer',
  21: 'ui3.security.certs.v.leafOnly',
  23: 'ui3.security.certs.v.revoked',
  24: 'ui3.security.certs.v.invalidCa',
  26: 'ui3.security.certs.v.purpose',
  62: 'ui3.security.certs.v.hostname',
};

/** A verification error code in words (unknown codes get a general sentence). */
export function verifyCodeKey(code: number | null | undefined): MessageKey {
  return (code !== null && code !== undefined && VERIFY_CODE[code]) || 'ui3.security.certs.v.other';
}

/** Why a TLS check did not connect, in words. */
export const TLS_EXPLAIN: Record<Exclude<TlsState, 'connected'>, MessageKey> = {
  dnsFailed: 'ui3.security.tls.why.dns',
  refused: 'ui3.security.tls.why.refused',
  unreachable: 'ui3.security.tls.why.unreachable',
  handshakeFailed: 'ui3.security.tls.why.handshake',
  noTool: 'ui3.security.tls.why.noTool',
};
