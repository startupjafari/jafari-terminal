import { describe, expect, it } from 'vitest';

import { testApi } from '../test/render';
import type { FakeTeamApi } from './fake-api';
import { MOCK_PASSWORD, MOCK_TOTP } from './seed';

/** Signs the same fake in as somebody else: one shared state, like one server. */
async function as(api: FakeTeamApi, login: string) {
  await api.logout();
  const req = {
    email: `${login}@acme.example`,
    password: MOCK_PASSWORD,
    totp: MOCK_TOTP,
    login: null,
  };
  const answer = await api.loginLocal(req);
  if (answer.status !== 'ok') throw new Error(`cannot sign in as ${login}: ${answer.status}`);
  return api;
}

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1wZ2l0aHViLWJyZWFrLWdsYXNzLXRlc3Qta2V5MDE safe';

describe('fake access requests follow the server', () => {
  it('shows a named approver the requests of others, never their own', async () => {
    const daniyar = testApi({ signedInAs: 'm-daniyar' });
    const inbox = await daniyar.accessRequestsToDecide();
    expect(inbox.map((r) => r.memberLogin)).toContain('alice');
    expect(inbox.every((r) => r.memberId !== 'm-daniyar')).toBe(true);
  });

  it('refuses a decision on your own request with 403', async () => {
    const api = testApi({ signedInAs: 'm-daniyar' });
    const own = api.data.phase2.accessRequests.find(
      (r) => r.memberId === 'm-daniyar' && r.status === 'pending',
    )!;
    await expect(
      api.decideAccessRequest(own.id, { approve: true, comment: '' }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    // Even the owner: nobody decides their own request.
    const olga = testApi({ signedInAs: 'm-olga' });
    olga.data.phase2.accessRequests[0]!.memberId = 'm-olga';
    await expect(
      olga.decideAccessRequest(olga.data.phase2.accessRequests[0]!.id, {
        approve: true,
        comment: '',
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('answers 404 to a member who is not an approver', async () => {
    const api = testApi({ signedInAs: 'm-alice' });
    const other = api.data.phase2.accessRequests.find(
      (r) => r.memberId !== 'm-alice' && r.status === 'pending',
    )!;
    await expect(
      api.decideAccessRequest(other.id, { approve: false, comment: '' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('approves into a running grant that an admin can end', async () => {
    const api = testApi({ signedInAs: 'm-daniyar' });
    const [request] = (await api.accessRequestsToDecide()).filter((r) => r.memberLogin === 'alice');
    const approved = await api.decideAccessRequest(request!.id, { approve: true, comment: 'ok' });
    expect(approved).toMatchObject({ status: 'approved', decidedByLogin: 'daniyar' });
    expect(approved.grantExpiresAt).toBeGreaterThan(approved.decidedAt!);

    await expect(api.revokeAccessGrant(approved.id, '')).rejects.toMatchObject({ status: 403 });
    const admin = await as(api, 'timur');
    const revoked = await admin.revokeAccessGrant(approved.id, 'done');
    expect(revoked.status).toBe('revoked');
    await expect(admin.revokeAccessGrant(approved.id, '')).rejects.toMatchObject({ status: 409 });
  });
});

describe('fake pending changes follow the server', () => {
  it('answers 202 with a pending change when four-eyes is on', async () => {
    const api = testApi({ signedInAs: 'm-timur', fourEyes: true });
    const [policy] = await api.listPolicies();
    const result = await api.updatePolicy(policy!.id, { ...policy!, ttlSecs: 3600 });
    expect(result.status).toBe('pending');
    // Not applied.
    expect((await api.listPolicies())[0]!.ttlSecs).toBe(policy!.ttlSecs);
  });

  it('lets a second admin approve, never the author, and only the author cancel', async () => {
    const timur = testApi({ signedInAs: 'm-timur', fourEyes: true });
    const [policy] = await timur.listPolicies();
    const result = await timur.updatePolicy(policy!.id, { ...policy!, ttlSecs: 3600 });
    if (result.status !== 'pending') throw new Error('expected a pending change');
    const id = result.change.id;

    await expect(timur.approvePendingChange(id, '')).rejects.toMatchObject({ status: 403 });

    const auditor = await as(timur, 'aigerim');
    await expect(auditor.approvePendingChange(id, '')).rejects.toMatchObject({ status: 403 });
    expect((await auditor.listPendingChanges()).some((c) => c.id === id)).toBe(true);

    const olga = await as(timur, 'olga');
    await expect(olga.cancelPendingChange(id)).rejects.toMatchObject({ status: 403 });
    const approved = await olga.approvePendingChange(id, 'fine');
    expect(approved).toMatchObject({ status: 'approved', decidedByLogin: 'olga' });
    expect((await olga.listPolicies()).find((p) => p.id === policy!.id)?.ttlSecs).toBe(3600);
    await expect(olga.approvePendingChange(id, '')).rejects.toMatchObject({ status: 409 });
  });

  it('lets the author cancel their own change', async () => {
    const timur = testApi({ signedInAs: 'm-timur', fourEyes: true });
    const own = (await timur.listPendingChanges('pending')).find(
      (c) => c.authorMemberId === 'm-timur',
    )!;
    expect((await timur.cancelPendingChange(own.id)).status).toBe('cancelled');
  });
});

const WHY = { justification: 'IdP outage, ticket OPS-9' };

describe('fake secrets are shown once', () => {
  it('answers the break-glass certificate only from issue, owner only', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const issued = await api.issueBreakGlass({
      ...WHY,
      publicKey: KEY,
      label: 'safe-9',
      ttlDays: 30,
    });
    expect(issued.certificate).toMatch(/^ssh-ed25519-cert-v01@openssh\.com /);
    const listed = (await api.listBreakGlass()).find((c) => c.label === 'safe-9')!;
    expect(listed).toBeDefined();
    expect(JSON.stringify(listed)).not.toContain(issued.certificate);
    expect(listed).not.toHaveProperty('certificate');

    await expect(
      api.issueBreakGlass({ ...WHY, publicKey: KEY, label: 'safe-9', ttlDays: 30 }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      api.issueBreakGlass({ ...WHY, publicKey: KEY, label: 'safe-10', ttlDays: 91 }),
    ).rejects.toMatchObject({ status: 400 });
    // Phase 3: the justification is required, 1–500 characters, no control characters.
    for (const justification of [undefined, '', '   ', 'x'.repeat(501), 'line\nbreak']) {
      await expect(
        api.issueBreakGlass({ publicKey: KEY, label: 'safe-11', ttlDays: 30, justification }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid' });
    }
    expect(listed.justification).toBe(WHY.justification);
    const record = api.data.audit.findLast((r) => r.kind === 'breakglass.issued')!;
    expect(record.details.justification).toBe(WHY.justification);
    const admin = testApi({ signedInAs: 'm-timur' });
    await expect(
      admin.issueBreakGlass({ ...WHY, publicKey: KEY, label: 'x', ttlDays: 1 }),
    ).rejects.toMatchObject({ status: 403 });
    expect((await admin.listBreakGlass()).length).toBeGreaterThan(0);
  });

  it('answers the SCIM token only when created; status never carries it', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const { token } = await api.createScimToken();
    expect(token).toMatch(/^jtscim_/);
    const status = await api.scimStatus();
    expect(status.enabled).toBe(true);
    expect(JSON.stringify(status)).not.toContain(token);
    const second = await api.createScimToken();
    expect(second.token).not.toBe(token);

    const admin = testApi({ signedInAs: 'm-timur' });
    await expect(admin.createScimToken()).rejects.toMatchObject({ status: 403 });
    await expect(admin.scimStatus()).resolves.toBeDefined();
    await api.deleteScimToken();
    expect((await api.scimStatus()).enabled).toBe(false);
  });
});

describe('fake security settings follow the server', () => {
  it('is owner-only to change, admin to read; four-eyes makes it a proposal', async () => {
    const admin = testApi({ signedInAs: 'm-timur' });
    const settings = await admin.getSecuritySettings();
    await expect(admin.saveSecuritySettings(settings)).rejects.toMatchObject({ status: 403 });
    const auditor = testApi({ signedInAs: 'm-aigerim' });
    await expect(auditor.getSecuritySettings()).rejects.toMatchObject({ status: 403 });

    const owner = testApi({ signedInAs: 'm-olga', fourEyes: true });
    const on = await owner.getSecuritySettings();
    const result = await owner.saveSecuritySettings({ ...on, fourEyes: false });
    expect(result.status).toBe('pending');
    expect((await owner.getSecuritySettings()).fourEyes).toBe(true);
  });

  it('never answers the webhook token', async () => {
    const owner = testApi({ signedInAs: 'm-olga' });
    const s = await owner.getSecuritySettings();
    await owner.saveSecuritySettings({
      ...s,
      notifyWebhook: { url: 'https://hooks.example.com/x', token: 'secret-token' },
    });
    const after = await owner.getSecuritySettings();
    expect(after.notifyWebhook?.url).toBe('https://hooks.example.com/x');
    expect(JSON.stringify(after)).not.toContain('secret-token');
  });
});

describe('fake enrolment', () => {
  it('answers a multi-line install command with the token on stdin', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const servers = await api.listServers();
    const target = servers.find((s) => !s.agent.enrolled)!;
    const token = await api.enrollServer(target.id);
    expect(token.installCommand.split('\n').length).toBeGreaterThan(1);
    expect(token.installCommand).toContain(token.token);
    expect(token.installCommand).toMatch(/--token-stdin/);
  });
});
