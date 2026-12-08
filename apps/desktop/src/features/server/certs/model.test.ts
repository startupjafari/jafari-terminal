import { describe, expect, it } from 'vitest';
import type { CertCandidate, CertFile, CertInfo } from '@jafari-terminal/shared-types';

import { aliasOk } from './KeystoreView';
import {
  chainOrdered,
  conversionNeeds,
  conversionsFor,
  filterFiles,
  isAbsPath,
  suggestOutput,
  validityTone,
  viewFor,
} from './model';
import { parsePort } from './TlsTab';

const cert = (cn: string): CertInfo => ({ commonName: cn }) as CertInfo;

const file = (over: Partial<CertFile>): CertFile => ({
  path: '/etc/ssl/a.pem',
  kind: 'pem',
  size: 1,
  certificates: [],
  chain: { order: [], complete: false, unrelated: [] },
  errors: [],
  privateKeys: 0,
  encryptedKeys: 0,
  truncated: false,
  ...over,
});

describe('validityTone', () => {
  it('maps every state to a badge tone', () => {
    expect(validityTone('valid')).toBe('success');
    expect(validityTone('expiring')).toBe('warning');
    expect(validityTone('expired')).toBe('destructive');
    expect(validityTone('notYetValid')).toBe('secondary');
  });
});

describe('viewFor', () => {
  it('shows certificates when there are any (or parse errors)', () => {
    expect(viewFor(file({ certificates: [cert('a')] }))).toEqual({ kind: 'certificates' });
    expect(viewFor(file({ kind: 'der', errors: ['bad'] }))).toEqual({ kind: 'certificates' });
    expect(viewFor(file({ kind: 'bundle' }))).toEqual({
      kind: 'state',
      message: 'certs.state.noCertificates',
    });
  });
  it('opens key stores with the right tool', () => {
    expect(viewFor(file({ kind: 'pkcs12' }))).toEqual({ kind: 'keystore', type: 'pkcs12' });
    for (const kind of ['jks', 'jceks', 'truststore'] as const) {
      expect(viewFor(file({ kind }))).toEqual({ kind: 'keystore', type: 'jks' });
    }
  });
  it('explains files it cannot show, suggesting sudo only when denied', () => {
    expect(viewFor(file({ kind: 'denied' }))).toMatchObject({ sudoHint: true });
    expect(viewFor(file({ kind: 'missing' }))).not.toHaveProperty('sudoHint');
    expect(viewFor(file({ kind: 'key' }))).toMatchObject({ message: 'certs.state.privateKey' });
    expect(viewFor(file({ kind: 'derKey' }))).toMatchObject({ message: 'certs.state.privateKey' });
    expect(viewFor(file({ kind: 'unknown' }))).toMatchObject({ message: 'certs.state.unknown' });
  });
});

describe('chainOrdered', () => {
  const certs = [cert('root'), cert('leaf'), cert('mid'), cert('stray')];
  it('puts the chain first, then the rest in file order', () => {
    expect(chainOrdered(certs, [1, 2, 0]).map((c) => c.commonName)).toEqual([
      'leaf',
      'mid',
      'root',
      'stray',
    ]);
  });
  it('ignores bad and repeated indexes', () => {
    expect(chainOrdered(certs, [9, 1, 1]).map((c) => c.commonName)).toEqual([
      'leaf',
      'root',
      'mid',
      'stray',
    ]);
  });
});

describe('filterFiles', () => {
  const files: CertCandidate[] = [
    { path: '/etc/ssl/certs/ca.pem', size: 1, modified: 0, kind: 'pem' },
    { path: '/opt/app/keystore.jks', size: 1, modified: 0, kind: 'jks' },
  ];
  it('matches path or kind, case-insensitively', () => {
    expect(filterFiles(files, '  ')).toHaveLength(2);
    expect(filterFiles(files, 'SSL').map((f) => f.kind)).toEqual(['pem']);
    expect(filterFiles(files, 'jks').map((f) => f.kind)).toEqual(['jks']);
    expect(filterFiles(files, 'nope')).toEqual([]);
  });
});

describe('conversions', () => {
  it('offers what the file kind allows', () => {
    expect(conversionsFor('pem')).toEqual(['pemToDer', 'pemToPkcs12']);
    expect(conversionsFor('der')).toEqual(['derToPem']);
    expect(conversionsFor('pkcs12')).toEqual(['pkcs12ToPem']);
    expect(conversionsFor('jks')).toEqual(['jksToPkcs12']);
    expect(conversionsFor('key')).toEqual([]);
  });
  it('suggests an output next to the input, never the input itself', () => {
    expect(suggestOutput('/etc/ssl/a.pem', 'pemToDer')).toBe('/etc/ssl/a.der');
    expect(suggestOutput('/etc/ssl/a.pem', 'pemToPkcs12')).toBe('/etc/ssl/a.p12');
    expect(suggestOutput('/etc/ssl/a.pem', 'derToPem')).toBe('/etc/ssl/a.converted.pem');
    expect(suggestOutput('/etc/v.d/cert', 'pemToDer')).toBe('/etc/v.d/cert.der');
  });
  it('asks for the secrets each conversion needs', () => {
    expect(conversionNeeds('pemToDer')).toEqual({
      key: false,
      password: 'none',
      keyPassword: false,
    });
    expect(conversionNeeds('pemToPkcs12')).toMatchObject({ key: true, password: 'output' });
    expect(conversionNeeds('pkcs12ToPem').password).toBe('source');
    expect(conversionNeeds('jksToPkcs12').password).toBe('source');
  });
  it('accepts only absolute paths', () => {
    expect(isAbsPath('/etc/a.pem')).toBe(true);
    expect(isAbsPath('etc/a.pem')).toBe(false);
    expect(isAbsPath('')).toBe(false);
  });
});

describe('aliasOk', () => {
  it('accepts the aliases keytool takes safely', () => {
    expect(aliasOk('my-ca')).toBe(true);
    expect(aliasOk('Корневой УЦ 2024')).toBe(true);
    expect(aliasOk('')).toBe(false);
    expect(aliasOk('-rm')).toBe(false);
    expect(aliasOk('a;b')).toBe(false);
    expect(aliasOk('x'.repeat(129))).toBe(false);
  });
});

describe('parsePort', () => {
  it('takes 1..65535 only', () => {
    expect(parsePort('443')).toBe(443);
    expect(parsePort('0')).toBeNull();
    expect(parsePort('70000')).toBeNull();
    expect(parsePort('4.5')).toBeNull();
  });
});
