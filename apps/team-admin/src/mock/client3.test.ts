import { describe, expect, it } from 'vitest';

import { TeamApiError } from '../api/errors';
import { readAdminCounts } from '../lib/counts';
import { testApi } from '../test/render';

/** The fake follows `crates/jafari-team-server/src/http/client3.rs` and `access.rs` (phase 3). */
describe('fake admin counts', () => {
  it('answers the same numbers as the lists, per caller', async () => {
    const olga = testApi({ signedInAs: 'm-olga' });
    const counts = await olga.adminCounts();
    const pending = await olga.listPendingChanges('pending');
    expect(counts).toEqual({
      pendingChanges: pending.length,
      changesAwaitingMe: pending.filter((c) => c.authorMemberId !== 'm-olga').length,
      unreadNotifications: (await olga.listNotifications({ unread: true })).length,
      approvalInbox: (await olga.accessRequestsToDecide()).length,
    });
    expect(counts.changesAwaitingMe).toBeLessThan(counts.pendingChanges);

    // An auditor reads the counters but decides no change.
    const auditor = await testApi({ signedInAs: 'm-aigerim' }).adminCounts();
    expect(auditor.pendingChanges).toBe(counts.pendingChanges);
    expect(auditor.changesAwaitingMe).toBe(0);
    expect(auditor.approvalInbox).toBe(0);
  });

  it('refuses a member with 403, like every admin read', async () => {
    await expect(testApi({ signedInAs: 'm-alice' }).adminCounts()).rejects.toMatchObject({
      status: 403,
    });
  });

  it('is counted from the lists on a server without the route (404), not on other errors', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const real = await api.adminCounts();
    api.adminCounts = () => Promise.reject(new TeamApiError(404, 'not_found', 'HTTP 404'));
    // The fake's clock is fixed in the past for the browser's own clock, so
    // only the numbers that do not depend on «now» are compared.
    const fallback = await readAdminCounts(api, { id: 'm-timur', role: 'admin' });
    expect(fallback.unreadNotifications).toBe(real.unreadNotifications);
    expect(fallback.approvalInbox).toBe(real.approvalInbox);
    api.adminCounts = () => Promise.reject(new TeamApiError(500, 'internal', 'boom'));
    await expect(readAdminCounts(api, { id: 'm-timur', role: 'admin' })).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe('fake approver routes (TD-040)', () => {
  it('tells who is an approver', async () => {
    expect(await testApi({ signedInAs: 'm-olga' }).accessCapabilities()).toEqual({
      approver: true,
    });
    expect(await testApi({ signedInAs: 'm-daniyar' }).accessCapabilities()).toEqual({
      approver: true,
    });
    expect(await testApi({ signedInAs: 'm-alice' }).accessCapabilities()).toEqual({
      approver: false,
    });
  });

  it('lets a named approver end a running grant of somebody else, with via = approver', async () => {
    const api = testApi({ signedInAs: 'm-daniyar' });
    const granted = await api.accessGrantsToEnd();
    expect(granted.map((r) => r.id)).toEqual(['ar-19']);
    const ended = await api.endAccessGrant('ar-19', 'incident closed');
    expect(ended).toMatchObject({ status: 'revoked', comment: 'incident closed' });
    const record = api.data.audit[api.data.audit.length - 1]!;
    expect(record).toMatchObject({ kind: 'access.request.revoked', memberLogin: 'daniyar' });
    expect(record.details.via).toBe('approver');
    expect(await api.accessGrantsToEnd()).toEqual([]);
    // No longer running.
    await expect(api.endAccessGrant('ar-19', '')).rejects.toMatchObject({ status: 409 });
  });

  it('refuses the requester with 403 and an outsider with 404', async () => {
    const alice = testApi({ signedInAs: 'm-alice' });
    expect(await alice.accessGrantsToEnd()).toEqual([]);
    await expect(alice.endAccessGrant('ar-19', '')).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    });
    // The auditor is no approver of the policy: the request "does not exist".
    await expect(
      testApi({ signedInAs: 'm-aigerim' }).endAccessGrant('ar-19', ''),
    ).rejects.toMatchObject({ status: 404 });
    expect(alice.data.phase2.accessRequests.find((r) => r.id === 'ar-19')!.status).toBe('approved');
  });

  it('writes via = admin for the administrators’ revoke', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    await api.revokeAccessGrant('ar-19', '');
    expect(api.data.audit[api.data.audit.length - 1]!.details.via).toBe('admin');
  });
});

describe('fake pending changes carry a snapshot (PendingChange.before)', () => {
  it('keeps the target as it was when the change was proposed; null for a creation', async () => {
    const api = testApi({ signedInAs: 'm-timur', fourEyes: true });
    const policy = api.data.policies.find((p) => p.id === 'p-devops-prod')!;
    const { id, ...input } = policy;
    const ttl = policy.ttlSecs;
    const outcome = await api.updatePolicy(id, { ...input, ttlSecs: ttl + 60 });
    expect(outcome.status).toBe('pending');
    if (outcome.status !== 'pending') return;
    expect(outcome.change.before).toMatchObject({ id, ttlSecs: ttl });
    // The snapshot does not follow later edits of the target.
    policy.ttlSecs = 1;
    const [listed] = await api.listPendingChanges('pending');
    expect(listed!.before).toMatchObject({ ttlSecs: ttl });

    const created = await api.createPolicy({ ...input, name: 'Another production policy' });
    expect(created.status === 'pending' && created.change.before).toBeNull();
  });
});

describe('fake agentless preparation bundle', () => {
  it('answers public material for a server without an agent, to admins only', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const plan = await api.serverPreparation('s-qa-1');
    expect(plan).toMatchObject({ serverId: 's-qa-1', krlVersion: api.data.krlVersion });
    expect(plan.userCas.length).toBeGreaterThan(0);
    expect(plan.userCas.every((k) => k.startsWith('ssh-ed25519 '))).toBe(true);
    expect(plan.principals.length).toBeGreaterThan(0);
    expect(JSON.stringify(plan)).not.toMatch(/PRIVATE|token/i);

    const enrolled = api.data.servers.find((s) => s.agent.enrolled)!;
    await expect(api.serverPreparation(enrolled.id)).rejects.toMatchObject({ status: 409 });
    await expect(api.serverPreparation('nope')).rejects.toMatchObject({ status: 404 });
    await expect(
      testApi({ signedInAs: 'm-aigerim' }).serverPreparation('s-qa-1'),
    ).rejects.toMatchObject({ status: 403 });
  });
});
