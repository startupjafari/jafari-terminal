import type { AuditRecord, PendingChange } from '@jafari-terminal/shared-types/team';
import { beforeAll, describe, expect, it } from 'vitest';

import { hasMessage, setLocale } from '../i18n';
import {
  auditFacts,
  isSecurityEvent,
  KNOWN_AUDIT_KINDS,
  LABELLED_AUDIT_KINDS,
  refusalReasonKey,
  revokedVia,
} from './audit';
import { changeDiff } from './change-diff';
import { preparePlanCommand } from './gateway';

beforeAll(() => setLocale('en'));

const change = (over: Partial<PendingChange>): PendingChange => ({
  id: 'pc',
  kind: 'policy.update',
  summary: 's',
  targetId: 'p-1',
  authorMemberId: 'm-1',
  authorLogin: 'timur',
  createdAt: 0,
  expiresAt: 10,
  status: 'pending',
  decidedByMemberId: null,
  decidedByLogin: null,
  decidedAt: null,
  comment: '',
  change: {},
  ...over,
});

describe('before/after diff of a pending change', () => {
  it('compares with the server’s snapshot, field by field, and lists only what differs', () => {
    const diff = changeDiff(
      change({
        change: { name: 'DevOps', ttlSecs: 7200, enabled: true, environments: ['production'] },
        before: { id: 'p-1', name: 'DevOps', ttlSecs: 3600, enabled: false, environments: [] },
      }),
      // What the console reads today disagrees: the snapshot wins.
      { policies: [{ id: 'p-1', ttlSecs: 60 } as never] },
    );
    expect(diff.source).toBe('snapshot');
    expect(diff.rows.map((r) => [r.field, r.before, r.after])).toEqual([
      ['ttlSecs', '1 h', '2 h'],
      ['enabled', 'no', 'yes'],
      ['environments', '—', 'Production'],
    ]);
  });

  it('falls back to the current value without a snapshot, and to the proposal alone without either', () => {
    const proposal = { change: { ttlSecs: 7200 } };
    for (const before of [undefined, null]) {
      const current = changeDiff(change({ ...proposal, before }), {
        policies: [{ id: 'p-1', ttlSecs: 3600 } as never],
      });
      expect(current).toMatchObject({
        source: 'current',
        rows: [{ field: 'ttlSecs', before: '1 h', after: '2 h' }],
      });
    }
    const alone = changeDiff(change(proposal), {});
    expect(alone.source).toBe('none');
    expect(alone.rows).toEqual([{ field: 'ttlSecs', label: 'Certificate lifetime', after: '2 h' }]);
  });

  it('reads a role change and a credentials reset from their snapshots', () => {
    const role = changeDiff(
      change({
        kind: 'member.role',
        change: { memberId: 'm-2', login: 'alice', role: 'admin', previousRole: 'member' },
        before: { login: 'alice', role: 'member' },
      }),
      {},
    );
    expect(role.rows).toMatchObject([{ field: 'role', before: 'Member', after: 'Admin' }]);

    const reset = changeDiff(
      change({
        kind: 'member.credentials.reset',
        change: { memberId: 'm-2', login: 'alice', password: true, totp: false, full: false },
        before: { login: 'alice', role: 'member', passwordSet: true, totpEnabled: true },
      }),
      {},
    );
    expect(reset.rows).toMatchObject([
      { field: 'password', before: 'set', after: 'a new initial password' },
    ]);
  });
});

const record = (kind: string, details: Record<string, unknown>) =>
  ({ kind, details }) as Pick<AuditRecord, 'kind' | 'details'>;

describe('audit kinds of phase 3 (client side)', () => {
  it('labels the gateway refusals in both languages and offers their family as a filter', () => {
    for (const kind of ['gateway.login.refused', 'gateway.login.refused.suppressed']) {
      expect(LABELLED_AUDIT_KINDS).toContain(kind);
      expect(hasMessage(`audit.kindLabel.${kind}`), kind).toBe(true);
      expect(isSecurityEvent({ kind })).toBe(true);
    }
    expect(KNOWN_AUDIT_KINDS).toContain('gateway.login.*');
  });

  it('puts a refusal into words, translating the reasons a gateway gives', () => {
    const facts = auditFacts(
      record('gateway.login.refused', {
        gatewayId: 'gw-1',
        gateway: 'gw-fra-1',
        clientAddress: '203.0.113.45',
        username: 'root',
        reason: 'password',
        fingerprint: '',
        keyId: '',
        count: 14,
        firstAt: 1_800_000_000,
      }),
    );
    expect(facts.map((f) => f.id)).toEqual([
      'gateway',
      'clientAddress',
      'username',
      'reason',
      'count',
      'firstAt',
    ]);
    expect(facts.find((f) => f.id === 'reason')).toMatchObject({
      value: 'audit.refusal.password',
      format: 'message',
    });
    for (const reason of [
      'password',
      'keyboard-interactive',
      'none',
      'plain key',
      'not a user certificate',
      'not signed by a user CA of this space, or not valid now',
      'too many attempts',
      'gateway disabled',
    ]) {
      expect(hasMessage(refusalReasonKey(reason)!), reason).toBe(true);
    }
    // A reason this console does not know stays as the gateway wrote it.
    expect(refusalReasonKey('something new')).toBeUndefined();
    expect(auditFacts(record('gateway.login.refused', { reason: 'something new' }))).toMatchObject([
      { id: 'reason', value: 'something new', format: 'text' },
    ]);
  });

  it('puts the suppressed summary into words', () => {
    const facts = auditFacts(
      record('gateway.login.refused.suppressed', {
        gatewayId: 'gw-1',
        gateway: 'gw-fra-1',
        suppressed: 1730,
        windowStart: 1_800_000_000,
        windowSecs: 600,
      }),
    );
    expect(facts.map((f) => [f.id, f.value, f.format])).toEqual([
      ['gateway', 'gw-fra-1', 'text'],
      ['suppressed', 1730, 'text'],
      ['windowStart', 1_800_000_000, 'time'],
      ['windowSecs', 600, 'duration'],
    ]);
    for (const f of facts) expect(hasMessage(`audit.fact.${f.id}`), f.id).toBe(true);
  });

  it('says who ended a grant early (details.via), and nothing for an older record', () => {
    expect(revokedVia(record('access.request.revoked', { via: 'approver' }))).toBe('approver');
    expect(revokedVia(record('access.request.revoked', { via: 'admin' }))).toBe('admin');
    expect(revokedVia(record('access.request.revoked', {}))).toBeUndefined();
    expect(revokedVia(record('access.request.approved', { via: 'admin' }))).toBeUndefined();
    expect(auditFacts(record('access.request.revoked', { via: 'approver' }))).toEqual([
      { id: 'via', value: 'audit.via.approver', format: 'message' },
    ]);
    expect(auditFacts(record('breakglass.issued', { justification: 'IdP outage' }))).toEqual([
      { id: 'justification', value: 'IdP outage', format: 'text' },
    ]);
    expect(auditFacts(record('member.login', { method: 'local' }))).toEqual([]);
  });
});

describe('agentless preparation help', () => {
  it('prints the plan-only command, quoting a server name that needs it', () => {
    expect(preparePlanCommand('web-01')).toBe(
      'jafari team prepare <profile> --server web-01 --plan',
    );
    expect(preparePlanCommand("qa box's")).toBe(
      `jafari team prepare <profile> --server 'qa box'\\''s' --plan`,
    );
  });
});
