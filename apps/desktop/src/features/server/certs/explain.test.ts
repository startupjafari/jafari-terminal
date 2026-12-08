import { describe, expect, it } from 'vitest';
import type { CertInfo, VerifyReport } from '@jafari-terminal/shared-types';

import { VALIDITY_STATUS, elapsedShare, verifyCodeKey } from './explain';
import { verificationOf } from './FileViewer';
import { isSystemTrustStore } from './model';

const DAY = 86_400_000;

describe('certificate explanations', () => {
  it('maps validity to a status shape', () => {
    expect(VALIDITY_STATUS.valid).toBe('ok');
    expect(VALIDITY_STATUS.expiring).toBe('warning');
    expect(VALIDITY_STATUS.expired).toBe('error');
    expect(VALIDITY_STATUS.notYetValid).toBe('unknown');
  });

  it('measures the elapsed share of the validity period', () => {
    const c = { notBefore: 0, notAfter: 100 * DAY };
    expect(elapsedShare(c, 25 * DAY)).toBe(0.25);
    expect(elapsedShare(c, -DAY)).toBe(0);
    expect(elapsedShare(c, 200 * DAY)).toBe(1);
    expect(elapsedShare({ notBefore: 5, notAfter: 5 }, 5)).toBeNull();
  });

  it('explains OpenSSL verify codes, with a general sentence for the rest', () => {
    expect(verifyCodeKey(20)).toBe('ui3.security.certs.v.noLocalIssuer');
    expect(verifyCodeKey(10)).toBe('ui3.security.certs.v.expired');
    expect(verifyCodeKey(18)).toBe('ui3.security.certs.v.selfSigned');
    expect(verifyCodeKey(9999)).toBe('ui3.security.certs.v.other');
    expect(verifyCodeKey(null)).toBe('ui3.security.certs.v.other');
  });

  it('gives each certificate of a checked file its verification state', () => {
    const leaf = { validity: 'valid' } as CertInfo;
    const failed: VerifyReport = {
      state: 'failed',
      issues: [{ code: 20, depth: 0, message: 'unable to get local issuer', subject: null }],
      message: null,
    };
    expect(verificationOf(null, 0, leaf)).toBeUndefined();
    expect(verificationOf({ state: 'ok', issues: [], message: null }, 0, leaf)?.status).toBe('ok');
    expect(verificationOf(failed, 0, leaf)?.status).toBe('error');
    expect(verificationOf(failed, 1, leaf)?.status).toBe('warning');
    expect(verificationOf({ state: 'noTool', issues: [], message: null }, 0, leaf)?.status).toBe(
      'unknown',
    );
  });

  it('recognises system trust stores', () => {
    expect(isSystemTrustStore('/etc/ssl/certs/java/cacerts')).toBe(true);
    expect(isSystemTrustStore('/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem')).toBe(true);
    expect(isSystemTrustStore('/usr/lib/jvm/java-17/lib/security/cacerts')).toBe(true);
    expect(isSystemTrustStore('/opt/app/keystore.p12')).toBe(false);
  });
});
