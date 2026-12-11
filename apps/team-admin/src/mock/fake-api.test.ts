import { describe, expect, it } from 'vitest';

import { testApi } from '../test/render';
import { MOCK_PASSWORD, MOCK_TOTP } from './seed';

/**
 * The fake must refuse what the real Team Server refuses
 * (crates/jafari-team-server/src/http): these are the rules the screens rely on.
 */
describe('fake API follows the server', () => {
  it('lets an admin read the settings but only the owner save them', async () => {
    const admin = testApi({ signedInAs: 'm-timur' });
    const settings = await admin.getSettings();
    await expect(admin.saveSettings(settings)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    });
    const owner = testApi({ signedInAs: 'm-olga' });
    await expect(owner.saveSettings(settings)).resolves.toMatchObject({ sessionTtlSecs: 43_200 });
  });

  it('keeps the session lifetime between 15 minutes and 30 days', async () => {
    const owner = testApi({ signedInAs: 'm-olga' });
    const settings = await owner.getSettings();
    for (const sessionTtlSecs of [899, 30 * 86_400 + 1]) {
      await expect(owner.saveSettings({ ...settings, sessionTtlSecs })).rejects.toMatchObject({
        status: 400,
        code: 'invalid',
      });
    }
  });

  it('lets only the owner create, change or reset owners and admins', async () => {
    const admin = testApi({ signedInAs: 'm-timur' });
    const input = {
      login: 'newadmin',
      email: 'newadmin@acme.example',
      displayName: '',
      role: 'admin' as const,
      initialPassword: 'initial-1',
    };
    await expect(admin.createMember(input)).rejects.toMatchObject({ status: 403 });
    await expect(
      admin.patchMember('m-alice', { displayName: null, role: 'admin', active: null }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      admin.resetMemberCredentials('m-olga', { initialPassword: 'initial-1' }),
    ).rejects.toMatchObject({ status: 403 });
    // Plain members are within an admin's reach.
    await expect(admin.createMember({ ...input, role: 'member' })).resolves.toMatchObject({
      login: 'newadmin',
      role: 'member',
    });
  });

  it('refuses changing your own role or deactivating yourself', async () => {
    const owner = testApi({ signedInAs: 'm-olga' });
    await expect(
      owner.patchMember('m-olga', { displayName: null, role: 'member', active: null }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      owner.patchMember('m-olga', { displayName: null, role: null, active: false }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('resets credentials to an initial password without a second factor', async () => {
    const owner = testApi({ signedInAs: 'm-olga' });
    await expect(
      owner.resetMemberCredentials('m-alice', { initialPassword: 'short' }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid' });
    await owner.resetMemberCredentials('m-alice', { initialPassword: 'temporary-1' });
    await owner.logout();
    await expect(
      owner.loginLocal({
        email: 'alice@acme.example',
        password: 'temporary-1',
        totp: null,
        login: null,
      }),
    ).resolves.toMatchObject({ status: 'password_change_required', csrfToken: null });
  });

  it('answers the sign-in steps and locks after five failures', async () => {
    const api = testApi();
    const req = { email: 'alice@acme.example', password: MOCK_PASSWORD, totp: null, login: null };
    await expect(api.loginLocal(req)).resolves.toMatchObject({ status: 'totp_required' });
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    const ok = await api.loginLocal({ ...req, totp: MOCK_TOTP });
    expect(ok.status).toBe('ok');
    expect(ok.csrfToken).toBeTruthy();
    await api.logout();

    for (let i = 0; i < 5; i += 1) {
      await expect(api.loginLocal({ ...req, password: 'wrong' })).rejects.toMatchObject({
        status: 401,
        code: 'unauthorized',
      });
    }
    await expect(api.loginLocal(req)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('defaults a group principal and keeps groups in the grp- namespace', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    await expect(api.createGroup({ name: 'Data Science', principal: null })).resolves.toMatchObject(
      {
        principal: 'grp-data-science',
      },
    );
    await expect(api.createGroup({ name: 'Sneaky', principal: 'env-prod' })).rejects.toMatchObject({
      status: 400,
      code: 'invalid',
    });
  });

  it('refuses to delete a group that policies still grant', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const group = await api.createGroup({ name: 'Temp', principal: null });
    const [policy] = await api.listPolicies();
    await api.updatePolicy(policy!.id, { ...policy!, groupIds: [...policy!.groupIds, group.id] });
    await expect(api.deleteGroup(group.id)).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
  });

  it('answers device approve and disable with the device, idempotently', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    await expect(api.approveDevice('d-alice-home')).resolves.toMatchObject({ status: 'active' });
    await expect(api.approveDevice('d-alice-home')).resolves.toMatchObject({ status: 'active' });
    await expect(api.disableDevice('d-alice-home')).resolves.toMatchObject({ status: 'disabled' });
    await expect(api.disableDevice('d-alice-home')).resolves.toMatchObject({ status: 'disabled' });
    await expect(api.approveDevice('d-alice-home')).rejects.toMatchObject({ status: 409 });
  });

  it('pages the audit log like the server: default 100, at most 500, kind exact or prefix*', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const all = await api.audit({ limit: 100_000 });
    expect(all.items.length).toBeLessThanOrEqual(500);
    const exact = await api.audit({ kind: 'sshd.accepted' });
    expect(exact.items.every((r) => r.kind === 'sshd.accepted')).toBe(true);
    const prefix = await api.audit({ kind: 'sshd.*' });
    expect(prefix.items.some((r) => r.kind === 'sshd.accepted.bypass')).toBe(true);
    expect(prefix.items.every((r) => r.kind.startsWith('sshd.'))).toBe(true);
    await expect(api.audit({ cursor: 'abc' })).rejects.toMatchObject({ status: 400 });
  });

  it('lets the auditor read audit and presence and nothing else', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    await expect(api.presence()).resolves.toBeInstanceOf(Array);
    await expect(api.verifyAudit()).resolves.toMatchObject({ ok: true });
    await expect(api.listMembers()).rejects.toMatchObject({ status: 403 });
    await expect(api.getSettings()).rejects.toMatchObject({ status: 403 });
  });
});
