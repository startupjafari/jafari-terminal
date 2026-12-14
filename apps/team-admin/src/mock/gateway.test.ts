import { describe, expect, it } from 'vitest';

import { isApiError } from '../api/errors';
import { parseCast } from '../lib/asciicast';
import { sha256Hex } from '../lib/sha256';
import { testApi } from '../test/render';
import { gatewayPrincipal } from './seed-gateway';

async function expectError(p: Promise<unknown>, status: number, message?: RegExp) {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(isApiError(error), String(error)).toBe(true);
  if (isApiError(error)) {
    expect(error.status).toBe(status);
    if (message) expect(error.message).toMatch(message);
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('mock gateway API: role gates like the server', () => {
  it('lets the auditor read gateways, settings, sessions and recordings, and change nothing', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    expect((await api.listGateways()).map((g) => g.name)).toContain('gw-fra-1');
    expect((await api.getGatewaySettings()).recordInput).toBe(false);
    expect((await api.getServerGateway('s-billing-1')).settings.access).toBe('gateway');
    expect((await api.listGatewaySessions()).items.length).toBeGreaterThan(5);
    expect((await api.listRecordings()).items.every((s) => s.recorded)).toBe(true);

    await expectError(
      api.createGateway({ name: 'x', address: 'x.example', egressAddresses: ['192.0.2.1'] }),
      403,
    );
    await expectError(api.terminateGatewaySession('gs-live-ops', 'why'), 403);
    await expectError(
      api.saveServerGateway('s-dev-1', { access: 'both', recordSessions: true, allowSftp: false }),
      403,
    );
    await expectError(api.saveGatewaySettings(await api.getGatewaySettings()), 403);
  });

  it('keeps the gateway settings of the space to the owner', async () => {
    const admin = testApi({ signedInAs: 'm-timur' });
    const settings = await admin.getGatewaySettings();
    await expectError(admin.saveGatewaySettings({ ...settings, retentionDays: 30 }), 403);

    const owner = testApi({ signedInAs: 'm-olga' });
    await expectError(owner.saveGatewaySettings({ ...settings, retentionDays: 0 }), 400);
    await expectError(owner.saveGatewaySettings({ ...settings, idleTimeoutSecs: 30 }), 400);
    const saved = await owner.saveGatewaySettings({ ...settings, idleTimeoutSecs: 0 });
    expect(saved.idleTimeoutSecs).toBe(0);
    expect(owner.data.audit.at(-1)).toMatchObject({
      kind: 'gateway.settings.update',
      details: { by: 'olga' },
    });
  });

  it('answers members with 403', async () => {
    const api = testApi({ signedInAs: 'm-alice' });
    await expectError(api.listGateways(), 403);
    await expectError(api.listGatewaySessions(), 403);
    await expectError(api.openRecordingCast('gs-qa-closed'), 403);
  });
});

describe('mock gateways', () => {
  it('validates the input as the server does', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    await expectError(
      api.createGateway({ name: 'gw-x', address: 'bad host', egressAddresses: ['192.0.2.1'] }),
      400,
      /host\[:port\]/,
    );
    await expectError(
      api.createGateway({ name: 'gw-x', address: 'gw-x.example', egressAddresses: [] }),
      400,
      /1–32 egress/,
    );
    await expectError(
      api.createGateway({
        name: 'gw-x',
        address: 'gw-x.example',
        egressAddresses: ['192.0.2.300'],
      }),
      400,
    );
    await expectError(
      api.createGateway({
        name: 'gw-fra-1',
        address: 'gw-x.example',
        egressAddresses: ['192.0.2.1'],
      }),
      409,
    );
    const g = await api.createGateway({
      name: 'gw-x',
      address: 'gw-x.example:2222',
      egressAddresses: ['192.0.2.1', '198.51.100.0/24'],
    });
    expect(g).toMatchObject({ enrolled: false, hostCertificate: false, liveSessions: 0 });
  });

  it('issues an enrolment token whose install command reads it from stdin', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const token = await api.enrollGateway('gw-new');
    expect(token.token).toMatch(/^jtw_/);
    expect(token.installCommand.split('\n')).toEqual([
      expect.stringContaining('jafari-team-gateway enroll --server'),
      token.token,
      'JAFARI_TEAM_GATEWAY_TOKEN',
    ]);
    expect(api.data.audit.at(-1)?.kind).toBe('gateway.enroll_token.create');
  });

  it('ends the live sessions of a deleted gateway', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    await api.deleteGateway('gw-fra');
    const s = await api.getGatewaySession('gs-live-ops');
    expect(s).toMatchObject({ status: 'terminated', endReason: 'gateway_removed' });
  });
});

describe('mock per-server gateway settings and host certificates', () => {
  it('gives every OS user its gw- principal and username', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const info = await api.getServerGateway('s-billing-1');
    expect(info.agent).toBe(true);
    expect(info.usernames).toEqual(['deploy%billing-prod-1', 'root%billing-prod-1']);
    expect(info.principals[0]!.principals).toEqual([gatewayPrincipal('s-billing-1', 'deploy')]);
    expect(info.principals[0]!.principals[0]).toMatch(/^gw-[0-9a-f]{16}-deploy$/);
    const saved = await api.saveServerGateway('s-dev-1', {
      access: 'both',
      recordSessions: true,
      allowSftp: false,
    });
    expect(saved.settings.access).toBe('both');
    expect(api.data.audit.at(-1)).toMatchObject({
      kind: 'server.gateway.update',
      serverId: 's-dev-1',
    });
  });

  it('signs a host certificate only for a server without an agent', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    const key =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1wZ2l0aHViLWJyZWFrLWdsYXNzLXRlc3Qta2V5MDE root@qa-1';
    await expectError(
      api.signHostCertificate('s-billing-1', { hostPublicKey: key }),
      409,
      /this server has an agent/,
    );
    await expectError(api.signHostCertificate('s-qa-1', { hostPublicKey: 'ssh-rsa AAAA' }), 400);
    const issued = await api.signHostCertificate('s-qa-1', { hostPublicKey: key });
    expect(issued.certificate).toMatch(/^ssh-ed25519-cert-v01@openssh.com /);
    expect(issued.validBefore - 1_800_000_000).toBe(30 * 86_400);
  });
});

describe('mock sessions and recordings', () => {
  it('pages newest first with a cursor and filters', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const all = (await api.listGatewaySessions({ limit: 200 })).items;
    const first = await api.listGatewaySessions({ limit: 4 });
    expect(first.items).toHaveLength(4);
    expect(first.next).toBeTruthy();
    const second = await api.listGatewaySessions({ limit: 4, cursor: first.next! });
    expect([...first.items, ...second.items].map((s) => s.id)).toEqual(
      all.slice(0, 8).map((s) => s.id),
    );
    const starts = all.map((s) => s.startedAt);
    expect([...starts].sort((a, b) => b - a)).toEqual(starts);

    const live = await api.listGatewaySessions({ status: 'live' });
    expect(live.items.map((s) => s.id).sort()).toEqual(
      ['gs-live-etl', 'gs-live-ops', 'gs-live-web'].sort(),
    );
    const timur = await api.listGatewaySessions({ memberId: 'm-timur', recorded: true });
    expect(timur.items.every((s) => s.memberId === 'm-timur' && s.recorded)).toBe(true);
    await expectError(api.listGatewaySessions({ cursor: 'garbage' }), 400);
  });

  it('terminates only live sessions and only for an admin', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    await expectError(api.terminateGatewaySession('gs-qa-closed', 'x'), 409, /ended already/);
    const s = await api.terminateGatewaySession('gs-live-ops', 'Leaving the company');
    expect(s.terminateRequested).toBe(true);
    expect(api.data.audit.at(-1)).toMatchObject({
      kind: 'gateway.session.terminate_requested',
      memberLogin: 'timur',
      details: { sessionId: 'gs-live-ops', reason: 'Leaving the company', by: 'timur' },
    });
  });

  it('audits a download before streaming a cast whose SHA-256 is the one on record', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    const session = await api.getRecording('gs-qa-closed');
    const before = api.data.audit.length;
    const download = await api.openRecordingCast('gs-qa-closed');
    // On record before a single byte was read.
    expect(api.data.audit.length).toBe(before + 1);
    expect(api.data.audit.at(-1)).toMatchObject({
      kind: 'recording.download',
      details: { sessionId: 'gs-qa-closed', by: 'aigerim' },
    });
    const text = await readAll(download.stream);
    expect(sha256Hex(new TextEncoder().encode(text))).toBe(session.recordingSha256);
    const cast = parseCast(text);
    expect(cast.problem).toBeNull();
    expect(cast.header).toMatchObject({ version: 2, width: 100, height: 30 });
    // A long idle gap for «skip idle» to matter.
    const gaps = cast.events.slice(1).map((e, i) => e.time - cast.events[i]!.time);
    expect(Math.max(...gaps)).toBeGreaterThan(60);
  });

  it('records keystrokes only for sessions recorded with recordInput', async () => {
    const api = testApi({ signedInAs: 'm-olga' });
    const withInput = parseCast(
      await readAll((await api.openRecordingCast('gs-ops-input')).stream),
    );
    expect(withInput.hasInput).toBe(true);
    const without = parseCast(await readAll((await api.openRecordingCast('gs-qa-closed')).stream));
    expect(without.hasInput).toBe(false);
  });

  it('answers 404 for a purged recording and cuts off a broken chain', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    await expectError(api.openRecordingCast('gs-old-purged'), 404);
    await expectError(api.getRecording('gs-live-etl'), 404);
    const broken = await api.openRecordingCast('gs-broken');
    await expect(readAll(broken.stream)).rejects.toThrow(/chain broken/);
  });
});
