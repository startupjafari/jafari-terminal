import { describe, expect, it } from 'vitest';
import type { PolicyInput } from '@jafari-terminal/shared-types/team';

import { setLocale } from '../i18n';
import { isCidr, policySummary, ttlValid, type PolicyContext } from './policy-summary';

const ctx: PolicyContext = {
  members: [
    { id: 'm-alice', login: 'alice' },
    { id: 'm-bob', login: 'bob' },
  ],
  groups: [
    { id: 'g-billing', name: 'Billing' },
    { id: 'g-web', name: 'Web' },
  ],
};

const base: PolicyInput = {
  name: 'p',
  subjects: { memberIds: [], roles: [], idpGroups: [] },
  environments: [],
  groupIds: [],
  ttlSecs: 8 * 3600,
  permitPortForwarding: false,
  permitAgentForwarding: false,
  sourceAddresses: [],
  enabled: true,
};

describe('policy summary line', () => {
  it('says who gets access to what and for how long', () => {
    const text = policySummary(
      {
        ...base,
        subjects: { memberIds: ['m-alice'], roles: ['admin'], idpGroups: ['devops'] },
        environments: ['staging', 'production'],
        groupIds: ['g-billing'],
        ttlSecs: 2 * 3600,
        sourceAddresses: ['198.51.100.0/24'],
      },
      ctx,
    );
    expect(text).toBe(
      'Access for: admins, alice, and IdP group «devops». To: PROD and STAGE environments and server groups «Billing». ' +
        'Certificate lifetime: 2 h. No port or agent forwarding. Connections are accepted only from 198.51.100.0/24.',
    );
  });

  it('spells out forwarding and an open source', () => {
    const text = policySummary(
      {
        ...base,
        subjects: { memberIds: [], roles: ['member'], idpGroups: [] },
        environments: ['development'],
        ttlSecs: 90 * 60,
        permitPortForwarding: true,
      },
      ctx,
    );
    expect(text).toContain('Access for: everyone with the Member role. To: DEV environments.');
    expect(text).toContain('Certificate lifetime: 1 h 30 min.');
    expect(text).toContain('Port forwarding is allowed, agent forwarding is not.');
    expect(text).toContain('Connections are accepted from any address.');
  });

  it('warns when nobody matches', () => {
    expect(policySummary({ ...base, environments: ['production'] }, ctx)).toBe(
      'Nobody matches this policy: pick roles, members or IdP groups.',
    );
  });

  it('warns when subjects get nothing', () => {
    expect(
      policySummary({ ...base, subjects: { memberIds: ['m-bob'], roles: [], idpGroups: [] } }, ctx),
    ).toBe('No access to anything: no environments or server groups are picked for «bob».');
  });

  it('leads with the disabled state', () => {
    const text = policySummary(
      {
        ...base,
        enabled: false,
        subjects: { memberIds: [], roles: ['owner'], idpGroups: [] },
        groupIds: ['g-web'],
      },
      ctx,
    );
    expect(
      text.startsWith('The policy is disabled and grants nothing right now. Access for: owners.'),
    ).toBe(true);
  });

  it('names members and groups that no longer exist instead of hiding them', () => {
    const text = policySummary(
      {
        ...base,
        subjects: { memberIds: ['m-gone'], roles: [], idpGroups: [] },
        groupIds: ['g-gone'],
      },
      ctx,
    );
    expect(text).toContain('a deleted member (m-gone)');
    expect(text).toContain('a deleted group (g-gone)');
  });

  it('is available in Russian', () => {
    setLocale('ru');
    const text = policySummary(
      {
        ...base,
        subjects: { memberIds: [], roles: ['admin'], idpGroups: [] },
        environments: ['production'],
        ttlSecs: 3600,
      },
      ctx,
    );
    expect(text).toBe(
      'Доступ получают: администраторы. К чему: окружения PROD. Срок сертификата — 1 ч. ' +
        'Проброс портов и SSH-агента запрещён. Подключаться можно с любого адреса.',
    );
  });
});

describe('policy field checks', () => {
  it('accepts lifetimes from 15 minutes to 12 hours', () => {
    expect(ttlValid(15 * 60)).toBe(true);
    expect(ttlValid(12 * 3600)).toBe(true);
    expect(ttlValid(14 * 60)).toBe(false);
    expect(ttlValid(12 * 3600 + 1)).toBe(false);
    expect(ttlValid(0)).toBe(false);
  });

  it('recognises addresses and CIDRs', () => {
    for (const ok of ['198.51.100.0/24', '203.0.113.7', '2001:db8::/32', 'fe80::1']) {
      expect(isCidr(ok), ok).toBe(true);
    }
    for (const bad of ['198.51.100.0/33', '300.1.1.1', 'office', '198.51.100/24', '']) {
      expect(isCidr(bad), bad).toBe(false);
    }
  });
});
