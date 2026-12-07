import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfirmHandlerForTesting } from '../app/confirm';
import {
  EMPTY,
  activePane,
  leaves,
  toWorkspaceLayout,
  type LayoutState,
  type TerminalTab,
} from '../features/workspace/layout';
import { installFakeCore } from '../test/fakeCore';
import { useFiles } from './files';
import { activeSessionId, restoreLastSession, useLayout } from './layout';
import { useSessions } from './sessions';

function term(layout: LayoutState, i = 0): TerminalTab {
  const t = layout.tabs[i];
  if (t?.kind !== 'terminal') throw new Error(`tab ${i} is not a terminal tab`);
  return t;
}

describe('layout store with the core', () => {
  beforeEach(() => {
    useLayout.setState({ layout: EMPTY, starting: {}, restored: false });
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    useFiles.setState({ views: {}, transfers: {} });
    setConfirmHandlerForTesting(null);
  });

  it('opens a tab, splits it and closes panes with their sessions', async () => {
    const core = installFakeCore();
    await useLayout.getState().newTab({ type: 'local', shellId: null });
    await useLayout.getState().split('row');
    const { layout } = useLayout.getState();
    expect(layout.tabs).toHaveLength(1);
    const ids = leaves(term(layout).root);
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => layout.panes[id]!.sessionId)).toBe(true);
    expect(core.calls.filter((c) => c.cmd === 'session_open_local')).toHaveLength(2);

    await useLayout.getState().closePane(ids[1]!);
    expect(core.calls.filter((c) => c.cmd === 'session_close')).toHaveLength(1);
    expect(leaves(term(useLayout.getState().layout).root)).toEqual([ids[0]]);
  });

  it('restores the autosave: local panes start, SSH panes wait for the user', async () => {
    const core = installFakeCore();
    core.setAutosave({
      version: 1,
      activeTab: 0,
      tabs: [
        {
          title: 'Работа',
          color: null,
          pinned: true,
          activePane: 0,
          root: {
            type: 'split',
            direction: 'row',
            sizes: [0.5, 0.5],
            children: [
              { type: 'leaf', spec: { type: 'local', shellId: null } },
              { type: 'leaf', spec: { type: 'ssh', profileId: 'p1' } },
            ],
          },
        },
      ],
    });
    await restoreLastSession(true);
    const { layout, restored } = useLayout.getState();
    expect(restored).toBe(true);
    const panes = Object.values(layout.panes);
    expect(panes.find((p) => p.spec.type === 'local')?.sessionId).toBeTruthy();
    expect(panes.find((p) => p.spec.type === 'ssh')?.sessionId).toBeNull();
    expect(core.calls.some((c) => c.cmd === 'session_open_ssh')).toBe(false);
    expect(layout.tabs[0]).toMatchObject({ title: 'Работа', pinned: true });
    expect(activePane(layout)?.spec.type).toBe('local');
    // Saved layout matches what was restored (no live ids inside).
    expect(toWorkspaceLayout(layout).tabs[0]!.root).toMatchObject({
      type: 'split',
      sizes: [0.5, 0.5],
    });
  });

  it('does not restore when the setting is off', async () => {
    const core = installFakeCore();
    core.setAutosave({ version: 1, activeTab: 0, tabs: [] });
    await restoreLastSession(false);
    expect(core.calls.some((c) => c.cmd === 'workspace_autosave_get')).toBe(false);
    expect(useLayout.getState().restored).toBe(true);
  });

  it('restores an SFTP tab without a channel and saves it back as one', async () => {
    const core = installFakeCore();
    core.setAutosave({
      version: 1,
      activeTab: 1,
      tabs: [
        {
          title: null,
          color: null,
          pinned: false,
          activePane: 0,
          root: { type: 'leaf', spec: { type: 'local', shellId: null } },
        },
        {
          title: 'Логи',
          color: null,
          pinned: false,
          kind: 'sftp',
          activePane: 0,
          root: { type: 'leaf', spec: { type: 'ssh', profileId: 'p1' } },
        },
      ],
    });
    await restoreLastSession(true);
    const { layout } = useLayout.getState();
    expect(layout.tabs[1]).toMatchObject({
      kind: 'sftp',
      profileId: 'p1',
      sessionId: null,
      title: 'Логи',
    });
    expect(layout.activeTab).toBe(layout.tabs[1]!.id);
    // An SFTP tab has no pane: terminal commands find no session to act on.
    expect(activePane(layout)).toBeUndefined();
    expect(activeSessionId()).toBeNull();
    // Nothing connects or opens SFTP until the tab is shown.
    expect(core.calls.some((c) => c.cmd === 'session_open_ssh' || c.cmd === 'sftp_open')).toBe(
      false,
    );
    expect(toWorkspaceLayout(layout).tabs).toEqual([
      {
        title: null,
        color: null,
        pinned: false,
        root: { type: 'leaf', spec: { type: 'local', shellId: null } },
        activePane: 0,
      },
      {
        title: 'Логи',
        color: null,
        pinned: false,
        kind: 'sftp',
        root: { type: 'leaf', spec: { type: 'ssh', profileId: 'p1' } },
        activePane: 0,
      },
    ]);
  });

  it('an SFTP tab outlives its SSH session and closes only its own channel', async () => {
    const core = installFakeCore();
    await useLayout.getState().newTab({ type: 'ssh', profileId: 'p1' });
    const sid = activeSessionId()!;
    const tabId = useLayout.getState().addSftpTab({ profileId: 'p1', sessionId: sid });
    await useFiles.getState().open(tabId, sid);
    expect(useFiles.getState().views[tabId]?.browser?.id).toBe('b1');

    // The SSH session ends: the tab stays, unbound, its channel closed.
    useSessions.getState().applyEvent({ type: 'sessionClosed', id: sid });
    const sftp = useLayout.getState().layout.tabs.find((t) => t.id === tabId);
    expect(sftp).toMatchObject({ kind: 'sftp', sessionId: null });
    await vi.waitFor(() => expect(core.calls.some((c) => c.cmd === 'sftp_close')).toBe(true));
    expect(useFiles.getState().views[tabId]?.browser).toBeNull();

    // Closing the tab drops its browser state; no session is closed by it.
    const closes = core.calls.filter((c) => c.cmd === 'session_close').length;
    await useLayout.getState().closeTab(tabId);
    expect(useLayout.getState().layout.tabs.some((t) => t.id === tabId)).toBe(false);
    expect(useFiles.getState().views[tabId]).toBeUndefined();
    expect(core.calls.filter((c) => c.cmd === 'session_close')).toHaveLength(closes);
  });

  it('a tab moved to another window goes without ending its sessions', async () => {
    const core = installFakeCore();
    await useLayout.getState().newTab({ type: 'ssh', profileId: 'p1' });
    const sid = activeSessionId()!;
    const termTab = useLayout.getState().layout.activeTab!;
    const sftpTab = useLayout.getState().addSftpTab({ profileId: 'p1', sessionId: sid });
    await useFiles.getState().open(sftpTab, sid);

    expect(useLayout.getState().detachTab(termTab)).toEqual([sid]);
    const { layout } = useLayout.getState();
    expect(layout.tabs.map((t) => t.id)).toEqual([sftpTab]);
    expect(Object.keys(layout.panes)).toEqual([]);
    // The session runs on in the other window: not closed, just not shown here.
    expect(core.calls.some((c) => c.cmd === 'session_close')).toBe(false);
    expect(useSessions.getState().sessions[sid]).toBeUndefined();
    // The SFTP tab here waits for another connection; its channel is closed.
    expect(layout.tabs[0]).toMatchObject({ kind: 'sftp', sessionId: null });
    await vi.waitFor(() => expect(core.calls.some((c) => c.cmd === 'sftp_close')).toBe(true));
    // An SFTP tab itself does not move.
    expect(useLayout.getState().detachTab(sftpTab)).toEqual([]);
    expect(useLayout.getState().layout.tabs).toHaveLength(1);
  });

  it('asks before closing an SFTP tab with transfers in flight', async () => {
    installFakeCore();
    const tabId = useLayout.getState().addSftpTab({ profileId: 'p1', sessionId: 's1' });
    await useFiles.getState().open(tabId, 's1');
    useFiles.getState().applyTransfer({
      id: 't1',
      browserId: 'b1',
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
    });
    const asked: string[] = [];
    let answer = false;
    setConfirmHandlerForTesting((req) => {
      asked.push(`${req.title} ${req.message}`);
      return answer;
    });
    await useLayout.getState().closeTab(tabId);
    expect(asked[0]).toContain('Передачи этой вкладки (1) будут отменены');
    expect(useLayout.getState().layout.tabs).toHaveLength(1);
    answer = true;
    await useLayout.getState().closeTab(tabId);
    expect(useLayout.getState().layout.tabs).toHaveLength(0);
  });
});
