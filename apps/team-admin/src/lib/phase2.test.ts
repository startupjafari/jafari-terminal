import { describe, expect, it } from 'vitest';
import type {
  Notification,
  PendingChange,
  PolicyInput,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { hasMessage } from '../i18n';
import { testApi } from '../test/render';
import { isBreakGlass, isUnverified, KNOWN_AUDIT_KINDS, LABELLED_AUDIT_KINDS } from './audit';
import { caState, isTrusted, openRotation, retireBlockers } from './ca';
import { changeActions, diffChange } from './change-diff';
import { enforcementGap, enforcementState } from './enforcement';
import { agentHealth } from './health';
import {
  NOTIFICATION_KINDS,
  notificationLinks,
  notificationTitle,
  unreadCount,
  unreadCritical,
} from './notifications';
import { policySummary } from './policy-summary';

const note = (over: Partial<Notification>): Notification =>
  ({
    id: 'n',
    at: 1,
    kind: 'agent.error',
    severity: 'warning',
    title: 't',
    memberId: null,
    serverId: null,
    details: {},
    read: false,
    readAt: null,
    readByLogin: null,
    delivery: 'none',
    ...over,
  }) as Notification;

describe('notifications', () => {
  it('counts unread, and unread critical ones separately', () => {
    const list = [
      note({ id: 'a', severity: 'critical' }),
      note({ id: 'b', severity: 'critical', read: true }),
      note({ id: 'c', severity: 'warning' }),
      note({ id: 'd', severity: 'info', read: true }),
    ];
    expect(unreadCount(list)).toBe(2);
    expect(unreadCritical(list).map((n) => n.id)).toEqual(['a']);
    expect(unreadCount([])).toBe(0);
  });

  it('read-all brings the unread count of the fake to zero, for admins only', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    expect(unreadCount(await api.listNotifications())).toBeGreaterThan(0);
    const auditor = testApi({ signedInAs: 'm-aigerim' });
    await expect(auditor.readAllNotifications()).rejects.toMatchObject({ status: 403 });
    await api.readAllNotifications();
    expect(unreadCount(await api.listNotifications())).toBe(0);
    expect(await api.listNotifications({ unread: true })).toEqual([]);
  });

  it('links a notification to its server, audit trail and request', () => {
    const links = notificationLinks(
      note({ kind: 'access.production_granted', serverId: 's-1', details: { requestId: 'ar-1' } }),
    );
    const targets = links.map((l) => l.target);
    expect(targets).toContain('server');
    expect(targets).toContain('audit');
    expect(links.find((l) => l.target === 'server')?.to).toBe('/servers?id=s-1');
  });

  it('has a title for every kind the server raises', () => {
    for (const kind of NOTIFICATION_KINDS.filter((k) => !k.endsWith('*'))) {
      expect(hasMessage(`notification.kind.${kind}`), kind).toBe(true);
    }
    expect(notificationTitle({ kind: 'something.new' })).toBe('something.new');
  });
});

describe('CA rotation states', () => {
  it('reads signing, trust-only and retired from the seed, with blockers', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const cas = await api.cas();
    const user = cas.filter((c) => c.kind === 'user');
    expect(user.map(caState).sort()).toEqual(['retired', 'signing', 'trust-only']);
    const previous = user.find((c) => caState(c) === 'trust-only')!;
    expect(isTrusted(previous)).toBe(true);
    expect(retireBlockers(previous).join(' ')).toMatch(/break-glass/);
    expect(openRotation(cas, 'user')?.id).toBe(previous.id);
    expect(openRotation(cas, 'host')).toBeUndefined();
    expect(isTrusted(user.find((c) => caState(c) === 'retired')!)).toBe(false);
  });

  it('refuses to retire while blocked and to start a second rotation', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const previous = (await api.cas()).find((c) => c.state === 'trust-only')!;
    await expect(api.retireCa(previous.id!)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/still needed/),
    });
    await expect(api.rotateCa('user')).rejects.toMatchObject({ status: 409 });
    const admin = testApi({ signedInAs: 'm-timur' });
    await expect(admin.rotateCa('host')).rejects.toMatchObject({ status: 403 });
  });

  it('starts a host rotation: the old CA becomes trust-only', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const before = (await api.cas()).find((c) => c.kind === 'host' && c.state === 'signing')!;
    await api.rotateCa('host');
    const after = await api.cas();
    expect(after.find((c) => c.id === before.id)?.state).toBe('trust-only');
    expect(after.filter((c) => c.kind === 'host' && c.state === 'signing')).toHaveLength(1);
  });
});

describe('certificates-only enforcement', () => {
  const server = (wanted: boolean, said: string) =>
    ({
      enforceCertificatesOnly: wanted,
      agent: { enforcement: said, enforcementAt: 10 },
    }) as unknown as TeamServer;

  it('reads the agent statement against what the catalog wants', () => {
    expect(enforcementState(server(true, 'on')).kind).toBe('on');
    expect(enforcementState(server(false, 'off')).kind).toBe('off');
    expect(enforcementState(server(false, 'on')).kind).toBe('turningOff');
    const ex = enforcementState(server(true, 'on, with exceptions: line 131 sets it'));
    expect(ex).toMatchObject({ kind: 'exceptions', detail: 'line 131 sets it' });
    const pending = enforcementState(server(true, 'pending: no certificate login seen'));
    expect(pending).toMatchObject({ kind: 'pending', detail: 'no certificate login seen' });
    expect(enforcementGap(pending)).toBe(true);
    const nie = enforcementState(server(true, 'not in effect: cloud-init sets it'));
    expect(nie.kind).toBe('notInEffect');
    expect(enforcementGap(nie)).toBe(true);
    expect(enforcementState(server(true, '')).kind).toBe('unreported');
    expect(enforcementGap(enforcementState(server(true, 'on')))).toBe(false);
  });

  it('takes lag from the server, not from a client-side clock', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const servers = await api.listServers();
    const byId = (id: string) => servers.find((s) => s.id === id)!;
    expect(byId('s-billing-1').agent.lagging).toBe(false);
    expect(byId('s-billing-2').agent.lagging).toBe(true);
    expect(agentHealth(byId('s-billing-2'))).toBe('krlBehind');
    expect(agentHealth(byId('s-dev-1'))).toBe('error');
  });
});

describe('policy summary with approval', () => {
  const base: PolicyInput = {
    name: 'p',
    subjects: { memberIds: [], roles: [], idpGroups: ['backend'] },
    environments: ['production'],
    groupIds: [],
    ttlSecs: 3600,
    permitPortForwarding: false,
    permitAgentForwarding: false,
    sourceAddresses: [],
    enabled: true,
    requiresApproval: true,
    approverMemberIds: ['m-bob'],
    maxRequestSecs: 4 * 3600,
  };
  const ctx = { members: [{ id: 'm-bob', login: 'bob' }], groups: [] };

  it('says nothing is granted permanently, the longest request and who decides', () => {
    const text = policySummary(base, ctx);
    expect(text).toMatch(/Nothing is granted permanently/);
    expect(text).toMatch(/4 h/);
    expect(text).toMatch(/bob; nobody decides their own request/);
  });

  it('names only administrators when no approver is set', () => {
    const text = policySummary({ ...base, approverMemberIds: [] }, ctx);
    expect(text).toMatch(/Decided by administrators and the owner/);
  });
});

describe('audit kinds of phase 2', () => {
  it('labels every new kind in both languages', () => {
    for (const kind of LABELLED_AUDIT_KINDS) {
      expect(hasMessage(`audit.kindLabel.${kind}`), kind).toBe(true);
    }
    for (const kind of [
      'sshd.terminated',
      'sshd.revoked_active',
      'agent.enforcement',
      'breakglass.used',
      'change.approved',
      'access.request.approved',
      'scim.user.create',
    ]) {
      expect(LABELLED_AUDIT_KINDS, kind).toContain(kind);
    }
  });

  it('offers the new families in the kind filter', () => {
    for (const kind of ['scim.*', 'change.*', 'breakglass.*', 'access.*', 'agent.enforcement']) {
      expect(KNOWN_AUDIT_KINDS).toContain(kind);
    }
  });

  it('marks break-glass and unverified agent events', () => {
    expect(isBreakGlass({ kind: 'breakglass.used' })).toBe(true);
    expect(isBreakGlass({ kind: 'sshd.accepted' })).toBe(false);
    expect(isUnverified({ details: { unverified: true } })).toBe(true);
    expect(isUnverified({ details: {} })).toBe(false);
  });
});

describe('pending change gating', () => {
  const change = (over: Partial<PendingChange> = {}): PendingChange => ({
    id: 'pc',
    kind: 'policy.update',
    summary: 's',
    targetId: 'p-1',
    authorMemberId: 'm-timur',
    authorLogin: 'timur',
    createdAt: 0,
    expiresAt: 1000,
    status: 'pending',
    decidedByMemberId: null,
    decidedByLogin: null,
    decidedAt: null,
    comment: '',
    change: { ttlSecs: 7200 },
    ...over,
  });

  it('lets a second admin decide, the author only cancel, the auditor neither', () => {
    expect(changeActions(change(), { id: 'm-olga', role: 'owner' }, 10)).toEqual({
      decide: true,
      cancel: false,
    });
    expect(changeActions(change(), { id: 'm-timur', role: 'admin' }, 10)).toEqual({
      decide: false,
      cancel: true,
    });
    expect(changeActions(change(), { id: 'm-aigerim', role: 'auditor' }, 10)).toEqual({
      decide: false,
      cancel: false,
    });
    expect(
      changeActions(change({ status: 'approved' }), { id: 'm-olga', role: 'owner' }, 10).decide,
    ).toBe(false);
    expect(changeActions(change(), { id: 'm-olga', role: 'owner' }, 2000).decide).toBe(false);
  });

  it('shows what changes against the current value', () => {
    const rows = diffChange(change(), {
      policies: [{ id: 'p-1', ttlSecs: 3600 } as never],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ field: 'ttlSecs', before: '1 h', after: '2 h' });
  });
});
