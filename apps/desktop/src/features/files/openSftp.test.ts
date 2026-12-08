import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { useFiles } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useToasts } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { installFakeCore } from '../../test/fakeCore';
import { EMPTY, addTab, type SftpTab } from '../workspace/layout';
import { openSftpTab, showTransfers } from './openSftp';

const ssh = (id: string, state: SessionInfo['state'], profileId = 'p1'): SessionInfo => ({
  id,
  kind: {
    type: 'ssh',
    profileId,
    profileName: 'web',
    host: 'web1',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  title: id,
  state,
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
});

/** Two terminal tabs (the first active) and the given sessions. */
function setup(sessions: SessionInfo[] = []) {
  let layout = addTab(EMPTY, {
    id: 'pa',
    spec: { type: 'ssh', profileId: 'p1' },
    sessionId: 's1',
  });
  layout = addTab(layout, { id: 'pb', spec: { type: 'local', shellId: null }, sessionId: 'sl' });
  layout = { ...layout, activeTab: layout.tabs[0]!.id };
  useLayout.setState({ layout, starting: {} });
  useSessions.setState({
    sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
    remoteTitles: {},
  });
  useUi.setState({ view: 'servers' });
  return layout.tabs.map((t) => t.id);
}

const sftpTabs = () =>
  useLayout.getState().layout.tabs.filter((t): t is SftpTab => t.kind === 'sftp');
const activeId = () => useLayout.getState().layout.activeTab;

describe('openSftpTab', () => {
  beforeEach(() => {
    useFiles.setState({ views: {}, transfers: {} });
    useToasts.setState({ toasts: [] });
  });

  it('adds an SFTP tab for the session next to the active tab, then reuses it', async () => {
    const [first, second] = setup([ssh('s1', 'connected')]);
    await openSftpTab({ sessionId: 's1' });
    const tabs = useLayout.getState().layout.tabs;
    expect(tabs.map((t) => t.kind)).toEqual(['terminal', 'sftp', 'terminal']);
    expect(tabs[0]!.id).toBe(first);
    expect(tabs[2]!.id).toBe(second);
    expect(tabs[1]).toMatchObject({ profileId: 'p1', sessionId: 's1', title: null });
    expect(activeId()).toBe(tabs[1]!.id);
    expect(useUi.getState().view).toBe('terminals');

    useLayout.getState().activateTab(second!);
    await openSftpTab({ sessionId: 's1' });
    expect(sftpTabs()).toHaveLength(1);
    expect(activeId()).toBe(tabs[1]!.id);
  });

  it('refuses a session that is not SSH', async () => {
    setup([{ ...ssh('sl', 'connected'), kind: { type: 'local', shellId: 'sh', shellName: 'sh' } }]);
    await openSftpTab({ sessionId: 'sl' });
    expect(sftpTabs()).toHaveLength(0);
    expect(useToasts.getState().toasts[0]?.text).toContain('только поверх SSH-сессии');
  });

  it('for a profile: reuses its SFTP tab, else rides on a live session', async () => {
    setup([ssh('s1', 'connected'), ssh('s2', 'connecting', 'p2')]);
    await openSftpTab({ profileId: 'p2' });
    expect(sftpTabs()[0]).toMatchObject({ profileId: 'p2', sessionId: 's2' });
    const tabId = sftpTabs()[0]!.id;
    useLayout.getState().activateTab(useLayout.getState().layout.tabs[0]!.id);
    await openSftpTab({ profileId: 'p2' });
    expect(sftpTabs()).toHaveLength(1);
    expect(activeId()).toBe(tabId);
  });

  it('connects a profile without a session first, then shows SFTP once logged in', async () => {
    const core = installFakeCore();
    setup();
    await openSftpTab({ profileId: 'p9' });
    expect(core.calls.filter((c) => c.cmd === 'session_open_ssh')).toHaveLength(1);
    const tabs = useLayout.getState().layout.tabs;
    // The terminal tab (with any login prompts) is shown; SFTP waits right after it.
    expect(tabs.map((t) => t.kind)).toEqual(['terminal', 'terminal', 'terminal', 'sftp']);
    const terminal = tabs[2]!;
    const sftp = tabs[3] as SftpTab;
    expect(activeId()).toBe(terminal.id);
    const fresh = Object.values(useSessions.getState().sessions).find(
      (s) => s.kind.type === 'ssh' && s.kind.profileId === 'p9',
    )!;
    expect(sftp).toMatchObject({ profileId: 'p9', sessionId: fresh.id });

    useSessions.getState().applyEvent({
      type: 'sessionChanged',
      session: { ...fresh, state: 'connected', revision: fresh.revision + 1 },
    });
    expect(activeId()).toBe(sftp.id);
  });

  it('once logged in, SFTP does not steal the focus from a tab the user moved to', async () => {
    installFakeCore();
    const [first] = setup();
    await openSftpTab({ profileId: 'p9' });
    const fresh = Object.values(useSessions.getState().sessions)[0]!;
    useLayout.getState().activateTab(first!);
    useSessions.getState().applyEvent({
      type: 'sessionChanged',
      session: { ...fresh, state: 'connected', revision: fresh.revision + 1 },
    });
    expect(activeId()).toBe(first);
  });
});

describe('showTransfers', () => {
  it('shows the SFTP tab whose transfer is running, with the queue unfolded', async () => {
    setup([ssh('s1', 'connected')]);
    await openSftpTab({ sessionId: 's1' });
    const tabId = sftpTabs()[0]!.id;
    useLayout.getState().activateTab(useLayout.getState().layout.tabs[0]!.id);
    useFiles.setState((s) => ({
      transfersOpen: false,
      views: {
        ...s.views,
        [tabId]: {
          sessionId: 's1',
          browser: { id: 'b7', sessionId: 's1', home: '/' },
          opening: false,
          disconnected: false,
          error: null,
          local: { path: '', entries: [], selected: [], cursor: null, loading: false, error: null },
          remote: {
            path: '',
            entries: [],
            selected: [],
            cursor: null,
            loading: false,
            error: null,
          },
        },
      },
      transfers: {
        t1: {
          id: 't1',
          browserId: 'b7',
          direction: 'upload',
          localPath: '/a',
          remotePath: '/srv/a',
          size: 1,
          transferred: 0,
          state: 'running',
          policy: 'ask',
          error: null,
          errorCode: null,
          bytesPerSec: 0,
          attempts: 0,
          resumedFrom: 0,
        },
      },
    }));
    useUi.setState({ view: 'servers' });
    showTransfers();
    expect(activeId()).toBe(tabId);
    expect(useFiles.getState().transfersOpen).toBe(true);
    expect(useUi.getState().view).toBe('terminals');
  });

  it('without SFTP tabs it explains where SFTP lives', () => {
    setup();
    useToasts.setState({ toasts: [] });
    showTransfers();
    expect(useToasts.getState().toasts[0]?.text).toContain('Открыть SFTP');
  });
});
