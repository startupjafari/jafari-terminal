import type {
  CertCandidate,
  CertFile,
  CertFileKind,
  CertInfo,
  ConvertKind,
  KeystoreType,
  ValidityState,
} from '@jafari-terminal/shared-types';

import { getLocale, type MessageKey } from '../../../shared/i18n';

export type Tone = 'success' | 'warning' | 'destructive' | 'secondary';

/** The badge tone of a certificate's validity. */
export function validityTone(v: ValidityState): Tone {
  switch (v) {
    case 'valid':
      return 'success';
    case 'expiring':
      return 'warning';
    case 'expired':
      return 'destructive';
    default:
      return 'secondary';
  }
}

export const VALIDITY_LABEL: Record<ValidityState, MessageKey> = {
  valid: 'certs.validity.valid',
  expiring: 'certs.validity.expiring',
  expired: 'certs.validity.expired',
  notYetValid: 'certs.validity.notYetValid',
};

export const KIND_LABEL: Record<CertFileKind, MessageKey> = {
  pem: 'certs.kind.pem',
  der: 'certs.kind.der',
  pkcs12: 'certs.kind.pkcs12',
  jks: 'certs.kind.jks',
  key: 'certs.kind.key',
  bundle: 'certs.kind.bundle',
  truststore: 'certs.kind.truststore',
  unknown: 'certs.kind.unknown',
  missing: 'certs.kind.missing',
  notFile: 'certs.kind.notFile',
  denied: 'certs.kind.denied',
  derKey: 'certs.kind.derKey',
  jceks: 'certs.kind.jceks',
};

/** How an inspected file is shown. */
export type FileView =
  | { kind: 'certificates' }
  | { kind: 'keystore'; type: KeystoreType }
  | { kind: 'state'; message: MessageKey; sudoHint?: boolean };

export function viewFor(file: CertFile): FileView {
  switch (file.kind) {
    case 'pem':
    case 'der':
    case 'bundle':
      return file.certificates.length > 0 || file.errors.length > 0
        ? { kind: 'certificates' }
        : { kind: 'state', message: 'certs.state.noCertificates' };
    case 'pkcs12':
      return { kind: 'keystore', type: 'pkcs12' };
    case 'jks':
    case 'jceks':
    case 'truststore':
      return { kind: 'keystore', type: 'jks' };
    case 'missing':
      return { kind: 'state', message: 'certs.state.missing' };
    case 'notFile':
      return { kind: 'state', message: 'certs.state.notFile' };
    case 'denied':
      return { kind: 'state', message: 'certs.state.denied', sudoHint: true };
    case 'derKey':
    case 'key':
      return { kind: 'state', message: 'certs.state.privateKey' };
    default:
      return { kind: 'state', message: 'certs.state.unknown' };
  }
}

/** The certificates of a file in chain order (leaf first), then the unrelated ones. */
export function chainOrdered(certs: readonly CertInfo[], order: readonly number[]): CertInfo[] {
  const seen = new Set<number>();
  const out: CertInfo[] = [];
  for (const i of order) {
    const c = certs[i];
    if (c && !seen.has(i)) {
      out.push(c);
      seen.add(i);
    }
  }
  certs.forEach((c, i) => {
    if (!seen.has(i)) out.push(c);
  });
  return out;
}

/** Case-insensitive substring filter over path and kind. */
export function filterFiles(files: readonly CertCandidate[], query: string): CertCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...files];
  return files.filter((f) => f.path.toLowerCase().includes(q) || f.kind.includes(q));
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(getLocale() === 'ru' ? 'ru-RU' : 'en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** `RSA 3072`, `EC P-256`, `Ed25519`. */
export function keyDescription(c: CertInfo): string {
  const parts = [c.publicKeyAlgorithm];
  if (c.publicKeyCurve) parts.push(c.publicKeyCurve);
  else if (c.publicKeyBits) parts.push(String(c.publicKeyBits));
  return parts.join(' ');
}

export function displayName(c: CertInfo): string {
  return c.commonName ?? c.subject;
}

/** Which conversions fit a file kind (the input is the inspected file). */
export function conversionsFor(kind: CertFileKind): ConvertKind[] {
  switch (kind) {
    case 'pem':
    case 'bundle':
      return ['pemToDer', 'pemToPkcs12'];
    case 'der':
      return ['derToPem'];
    case 'pkcs12':
      return ['pkcs12ToPem'];
    case 'jks':
    case 'truststore':
      return ['jksToPkcs12'];
    default:
      return [];
  }
}

/** The suggested output path: same folder, new extension. */
export function suggestOutput(input: string, kind: ConvertKind): string {
  const ext: Record<ConvertKind, string> = {
    pemToDer: '.der',
    derToPem: '.pem',
    pkcs12ToPem: '.pem',
    pemToPkcs12: '.p12',
    jksToPkcs12: '.p12',
  };
  const slash = input.lastIndexOf('/');
  const dot = input.lastIndexOf('.');
  const stem = dot > slash ? input.slice(0, dot) : input;
  const out = stem + ext[kind];
  return out === input ? `${stem}.converted${ext[kind]}` : out;
}

/** What a conversion asks for. */
export function conversionNeeds(kind: ConvertKind): {
  key: boolean;
  password: 'none' | 'source' | 'output';
  keyPassword: boolean;
} {
  switch (kind) {
    case 'pemToPkcs12':
      return { key: true, password: 'output', keyPassword: true };
    case 'pkcs12ToPem':
      return { key: false, password: 'source', keyPassword: false };
    case 'jksToPkcs12':
      return { key: false, password: 'source', keyPassword: false };
    default:
      return { key: false, password: 'none', keyPassword: false };
  }
}

/** A remote absolute path (what the core accepts). */
export function isAbsPath(p: string): boolean {
  return p.startsWith('/') && !/[\n\r\0]/.test(p);
}

/**
 * A system-wide trust store (OS CA bundle directories, the JDK `cacerts`):
 * changing it affects every program on the server, so the UI says so.
 */
export function isSystemTrustStore(path: string): boolean {
  return (
    /^\/etc\/(ssl|pki|ca-certificates)\//.test(path) ||
    /^\/usr\/(share|local\/share)\/ca-certificates\//.test(path) ||
    /\/cacerts$/.test(path)
  );
}
