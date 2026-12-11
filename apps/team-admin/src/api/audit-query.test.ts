import { describe, expect, it } from 'vitest';

import {
  auditQueryString,
  EMPTY_AUDIT_FILTERS,
  filtersToQuery,
  hasAuditFilters,
  localInputToUnix,
} from './audit-query';

describe('audit filters → query string', () => {
  it('is empty without filters', () => {
    expect(auditQueryString(filtersToQuery(EMPTY_AUDIT_FILTERS))).toBe('');
    expect(hasAuditFilters(EMPTY_AUDIT_FILTERS)).toBe(false);
  });

  it('writes every AuditQuery field in camelCase, in a stable order', () => {
    const query = filtersToQuery(
      {
        memberId: 'm-alice',
        serverId: 's-web-1',
        kind: ' sshd.rejected ',
        source: 'agent',
        environment: 'production',
        from: '2026-12-01T00:00',
        to: '2026-12-09T23:59',
      },
      { cursor: 'abc', limit: 50 },
    );
    const from = Math.floor(new Date('2026-12-01T00:00').getTime() / 1000);
    const to = Math.floor(new Date('2026-12-09T23:59').getTime() / 1000);
    expect(auditQueryString(query)).toBe(
      `memberId=m-alice&serverId=s-web-1&kind=sshd.rejected&source=agent&environment=production&from=${from}&to=${to}&cursor=abc&limit=50`,
    );
  });

  it('leaves out empty and blank values', () => {
    const query = filtersToQuery(
      { ...EMPTY_AUDIT_FILTERS, kind: '   ', source: 'client' },
      { limit: 500 },
    );
    expect(query.kind).toBeNull();
    expect(auditQueryString(query)).toBe('source=client&limit=500');
  });

  it('escapes values', () => {
    expect(auditQueryString({ kind: 'a&b=c', cursor: 'x y' })).toBe('kind=a%26b%3Dc&cursor=x+y');
  });

  it('turns a datetime-local value into Unix seconds', () => {
    expect(localInputToUnix('')).toBeNull();
    expect(localInputToUnix('not a date')).toBeNull();
    expect(localInputToUnix('2026-12-09T10:30')).toBe(
      Math.floor(new Date(2026, 11, 9, 10, 30).getTime() / 1000),
    );
  });
});
