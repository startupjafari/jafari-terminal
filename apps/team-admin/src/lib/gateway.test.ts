import { describe, expect, it } from 'vitest';

import { KNOWN_AUDIT_KINDS, LABELLED_AUDIT_KINDS, isSecurityEvent } from './audit';
import {
  DEFAULT_GATEWAY_SETTINGS,
  gatewayAuditLinks,
  gatewayHealth,
  gatewaySettingsErrors,
  isGatewayAddress,
  isIpOrCidr,
  principalsFileCommands,
  recordingIntegrity,
  sshdConfigLines,
} from './gateway';

describe('addresses', () => {
  it('accepts IP addresses and CIDRs like the server', () => {
    for (const ok of [
      '192.0.2.10',
      '198.51.100.0/28',
      '0.0.0.0/0',
      '2001:db8::1',
      '2001:db8::/48',
    ]) {
      expect(isIpOrCidr(ok), ok).toBe(true);
    }
    for (const bad of [
      '192.0.2',
      '192.0.2.256',
      '192.0.2.0/33',
      'gw.example',
      '192.0.02.1',
      '::/129',
      '',
    ]) {
      expect(isIpOrCidr(bad), bad).toBe(false);
    }
  });

  it('accepts host[:port] gateway addresses', () => {
    for (const ok of [
      'gw.example.com',
      'gw.example.com:22',
      '192.0.2.5:2222',
      '[2001:db8::5]:22',
    ]) {
      expect(isGatewayAddress(ok), ok).toBe(true);
    }
    for (const bad of ['', 'gw example', 'gw.example.com:0', 'gw.example.com:70000', 'a:b:c']) {
      expect(isGatewayAddress(bad), bad).toBe(false);
    }
  });
});

describe('gateway settings', () => {
  it('checks the server ranges', () => {
    expect(gatewaySettingsErrors(DEFAULT_GATEWAY_SETTINGS)).toEqual([]);
    expect(
      gatewaySettingsErrors({
        recordInput: true,
        retentionDays: 0,
        maxRecordingBytes: 1000,
        maxSessionSecs: 100,
        idleTimeoutSecs: 30,
        unreachableGraceSecs: 601,
      }),
    ).toEqual([
      'retentionDays',
      'maxRecordingBytes',
      'maxSessionSecs',
      'idleTimeoutSecs',
      'unreachableGraceSecs',
    ]);
    expect(gatewaySettingsErrors({ ...DEFAULT_GATEWAY_SETTINGS, idleTimeoutSecs: 0 })).toEqual([]);
  });
});

describe('gateway health', () => {
  const g = {
    id: 'g',
    name: 'g',
    address: 'g',
    egressAddresses: ['192.0.2.1'],
    enrolled: true,
    hostCertificate: true,
    createdAt: 0,
    lastSeenAt: 1000,
    version: '1.0.0',
    liveSessions: 0,
  };
  it('flags a silent gateway, a missing enrolment or host certificate', () => {
    expect(gatewayHealth(g, 1060)).toBe('online');
    expect(gatewayHealth(g, 1200)).toBe('stale');
    expect(gatewayHealth({ ...g, enrolled: false }, 1000)).toBe('notEnrolled');
    expect(gatewayHealth({ ...g, hostCertificate: false }, 1000)).toBe('noHostCertificate');
  });
});

describe('agentless server lines', () => {
  const gw = [{ user: 'deploy', principals: ['gw-56898acebd11aa24-deploy'] }];
  const catalog = [{ user: 'deploy', principals: ['env-prod', 'grp-billing'] }];

  it('writes only the gateway principal for gateway-only access', () => {
    expect(principalsFileCommands('gateway', gw, catalog)).toBe(
      "printf '%s\\n' 'gw-56898acebd11aa24-deploy' > /etc/ssh/jafari-team/principals/deploy",
    );
  });

  it('adds the catalog principals for both', () => {
    expect(principalsFileCommands('both', gw, catalog)).toContain(
      "'gw-56898acebd11aa24-deploy' 'env-prod' 'grp-billing'",
    );
  });

  it('gives the sshd_config lines of the admin guide', () => {
    expect(sshdConfigLines().split('\n')).toEqual([
      'HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub',
      'TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub',
      'AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u',
    ]);
  });
});

describe('phase 3 audit records', () => {
  it('labels every new kind and offers the families as filters', () => {
    for (const kind of [
      'gateway.create',
      'gateway.session.refused',
      'gateway.session.denied_request',
      'server.gateway.update',
      'server.host_certificate.sign',
      'recording.download',
      'recording.purged',
    ]) {
      expect(LABELLED_AUDIT_KINDS).toContain(kind);
    }
    expect(KNOWN_AUDIT_KINDS).toEqual(
      expect.arrayContaining(['gateway.*', 'gateway.session.*', 'recording.*']),
    );
    expect(isSecurityEvent({ kind: 'gateway.session.refused' })).toBe(true);
    expect(isSecurityEvent({ kind: 'recording.download' })).toBe(true);
    expect(isSecurityEvent({ kind: 'gateway.session.started' })).toBe(false);
  });

  it('links a record to its session, recording and gateway', () => {
    expect(
      gatewayAuditLinks({
        kind: 'gateway.session.ended',
        details: { sessionId: 's 1', gatewayId: 'gw-fra', recordingSha256: 'ab' },
      }).map((l) => l.path),
    ).toEqual(['/sessions?id=s%201', '/recordings?id=s%201', '/gateways?id=gw-fra']);
    expect(
      gatewayAuditLinks({ kind: 'gateway.session.started', details: { sessionId: 'x' } }).map(
        (l) => l.kind,
      ),
    ).toEqual(['session']);
    expect(gatewayAuditLinks({ kind: 'member.login', details: {} })).toEqual([]);
  });

  it('reads the chain agreement from the end-of-session record', () => {
    expect(recordingIntegrity({ details: { gatewayAgrees: true } })).toEqual({ state: 'agrees' });
    expect(
      recordingIntegrity({ details: { gatewayAgrees: false, gatewayChunks: 3 } }),
    ).toMatchObject({ state: 'differs', gatewayChunks: 3 });
    expect(recordingIntegrity({ details: { recordingBroken: 4 } })).toEqual({
      state: 'broken',
      seq: 4,
    });
    expect(recordingIntegrity(undefined)).toEqual({ state: 'unknown' });
  });
});
