import { beforeEach, describe, expect, it } from 'vitest';

import { installFakeCore } from '../test/fakeCore';
import { accessRequest, requestableAccess, signedInStatus } from '../test/fakeTeam';
import { useTeam } from './team';
import { useTeamAccess } from './teamAccess';

const status = () =>
  signedInStatus({
    capabilities: { openAdmin: false, approveAccess: true, requestAccess: true },
  });

describe('team access store', () => {
  beforeEach(() => {
    useTeam.setState({ status: null, catalog: null, catalogPhase: 'idle', catalogError: null });
    useTeamAccess.getState().reset();
  });

  it('reads a list only when asked; a refresh re-reads only the lists already read', async () => {
    const core = installFakeCore([], {
      team: {
        status: status(),
        requestable: requestableAccess(),
        requests: [accessRequest({ id: 'a' })],
      },
    });
    const called = (cmd: string) => core.calls.filter((c) => c.cmd === cmd).length;
    expect(called('team_access_requests')).toBe(0);

    await useTeamAccess.getState().loadMine();
    expect(useTeamAccess.getState().mine.items?.map((r) => r.id)).toEqual(['a']);

    await useTeamAccess.getState().refresh();
    expect(called('team_access_requests')).toBe(2);
    // Never read, so not re-read: each read is a Team Server request.
    expect(called('team_access_inbox')).toBe(0);
    expect(called('team_access_requestable')).toBe(0);
  });

  it('a failed re-read keeps the list on screen and says why', async () => {
    const core = installFakeCore([], {
      team: { status: status(), requests: [accessRequest({ id: 'a' })] },
    });
    await useTeamAccess.getState().loadMine();
    core.team.failNext('team_access_requests', 'team.unreachable');
    await useTeamAccess.getState().loadMine();
    const mine = useTeamAccess.getState().mine;
    expect(mine.items?.map((r) => r.id)).toEqual(['a']);
    expect(mine.error?.code).toBe('team.unreachable');
  });

  it('a phase 1 Team Server is remembered as «unsupported»', async () => {
    installFakeCore([], { team: { status: status(), accessSupported: false } });
    await useTeamAccess.getState().loadRequestable();
    expect(useTeamAccess.getState().unsupported).toBe(true);
    expect(useTeamAccess.getState().requestable.phase).toBe('error');
  });

  it('a decision taken elsewhere meanwhile: the inbox is re-read', async () => {
    const core = installFakeCore([], {
      team: { status: status(), inbox: [accessRequest({ id: 'b', memberId: 'm2' })] },
    });
    await useTeamAccess.getState().loadInbox();
    core.team.failNext('team_access_decide', 'team.conflict');
    core.team.setInbox([]);
    await expect(useTeamAccess.getState().decide('b', true, '')).rejects.toMatchObject({
      code: 'team.conflict',
    });
    await expect.poll(() => useTeamAccess.getState().inbox.items).toEqual([]);
  });
});
