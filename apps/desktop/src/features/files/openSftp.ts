/**
 * SFTP lives in a tab bound to an SSH session (no separate «Файлы» screen).
 * `openSftpTab` is the one way in: the tab bar, the server list, the palette.
 */
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { useFiles } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { t as tr } from '../../shared/i18n';
import { sftpBlocked } from '../team/gateway';
import { findTab, type LayoutState, type Pane, type SftpTab } from '../workspace/layout';

export type SftpTarget = { sessionId: string } | { profileId: string };

const LIVE = ['connected', 'connecting', 'reconnecting'];

/** SSH sessions to a profile that are up or on their way, connected first. */
export function liveSessionsOf(
  profileId: string,
  sessions: Record<string, SessionInfo> = useSessions.getState().sessions,
): SessionInfo[] {
  const order = (s: SessionInfo) => LIVE.indexOf(s.state);
  return Object.values(sessions)
    .filter(
      (s) => s.kind.type === 'ssh' && s.kind.profileId === profileId && LIVE.includes(s.state),
    )
    .sort((a, b) => order(a) - order(b));
}

/** The terminal pane that runs an SSH session, if one does. */
export function hostPaneOf(layout: LayoutState, sessionId: string | null): Pane | undefined {
  return sessionId ? Object.values(layout.panes).find((p) => p.sessionId === sessionId) : undefined;
}

/** The tab showing a session's terminal, so its SFTP tab can sit next to it. */
function hostTab(sessionId: string): string | undefined {
  const { layout } = useLayout.getState();
  const pane = hostPaneOf(layout, sessionId);
  return pane && findTab(layout, pane.id)?.id;
}

function sftpTabs(): SftpTab[] {
  return useLayout.getState().layout.tabs.filter((t): t is SftpTab => t.kind === 'sftp');
}

/**
 * Runs `f` once the session is connected; gives up when it ends or closes.
 * An `error` state is not the end: a password or host key prompt answered in
 * the terminal tab reconnects the same session.
 */
export function whenConnected(sessionId: string, f: () => void): void {
  const settled = () => {
    const s = useSessions.getState().sessions[sessionId];
    if (s?.state === 'connected') f();
    return !s || s.state === 'connected' || s.state === 'disconnected';
  };
  if (settled()) return;
  const stop = useSessions.subscribe(() => {
    if (settled()) stop();
  });
}

/**
 * Opens SFTP for an SSH session, or for a server profile.
 *
 * Focuses the SFTP tab already showing that session (or profile); otherwise
 * adds one next to the terminal tab of the session it rides on (the active tab
 * when no tab shows that session). A profile without a live session connects
 * first in a terminal tab — the host key and password prompts live there — and
 * the SFTP tab takes the focus once the login is through.
 */
export async function openSftpTab(target: SftpTarget): Promise<void> {
  useUi.getState().setView('terminals');
  const store = useLayout.getState();

  if ('sessionId' in target) {
    const session = useSessions.getState().sessions[target.sessionId];
    if (session?.kind.type !== 'ssh') {
      toast.error('SFTP открывается только поверх SSH-сессии');
      return;
    }
    // Through the team's gateway without the right to move files: the core would
    // refuse (`team.sftp_not_allowed`) — say why instead of opening a dead tab.
    if (sftpBlocked(session)) {
      toast.error(tr('team.error.sftp_not_allowed'));
      return;
    }
    const existing = sftpTabs().find((t) => t.sessionId === session.id);
    if (existing) return store.activateTab(existing.id);
    store.addSftpTab(
      { profileId: session.kind.profileId, sessionId: session.id },
      { after: hostTab(session.id) },
    );
    return;
  }

  const { profileId } = target;
  const tabs = sftpTabs().filter((t) => t.profileId === profileId);
  // An unbound tab picks up a live session (or offers to connect) once shown.
  const existing = tabs.find((t) => t.sessionId !== null) ?? tabs[0];
  if (existing) return store.activateTab(existing.id);
  const live = liveSessionsOf(profileId)[0];
  if (live) {
    store.addSftpTab({ profileId, sessionId: live.id }, { after: hostTab(live.id) });
    return;
  }
  await connectSftp(profileId);
}

/**
 * Connects to the profile in a new terminal tab and binds the SFTP tab
 * `tabId` (a new one next to the terminal when omitted) to that session; the
 * SFTP tab is shown once connected, unless the user went to another tab.
 */
export async function connectSftp(profileId: string, tabId?: string): Promise<void> {
  useUi.getState().setView('terminals');
  const ids = () => new Set(liveSessionsOf(profileId).map((s) => s.id));
  const before = ids();
  await useLayout.getState().newTab({ type: 'ssh', profileId });
  // A failed start was already reported by the session store.
  const fresh = [...ids()].find((id) => !before.has(id));
  if (!fresh) return;
  const store = useLayout.getState();
  const terminalTab = store.layout.activeTab;
  let sftpTab = tabId && sftpTabs().some((t) => t.id === tabId) ? tabId : null;
  if (sftpTab) store.bindSftp(sftpTab, fresh);
  else
    sftpTab = store.addSftpTab(
      { profileId, sessionId: fresh },
      { after: terminalTab, activate: false },
    );
  const target = sftpTab;
  whenConnected(fresh, () => {
    const now = useLayout.getState();
    if (now.layout.activeTab === terminalTab) now.activateTab(target);
  });
}

/**
 * Shows the transfer queue: the SFTP tab with the latest running transfer
 * (else the latest transfer, else any SFTP tab), its queue unfolded.
 */
export function showTransfers(): void {
  useUi.getState().setView('terminals');
  const { views, transfers } = useFiles.getState();
  const tabs = sftpTabs();
  const owner = (browserId: string) => tabs.find((t) => views[t.id]?.browser?.id === browserId)?.id;
  const latest = Object.values(transfers).reverse();
  const running = latest.filter((t) => t.state === 'running' || t.state === 'queued');
  const tabId =
    running.map((t) => owner(t.browserId)).find(Boolean) ??
    latest.map((t) => owner(t.browserId)).find(Boolean) ??
    tabs[0]?.id;
  if (!tabId) {
    toast.info('SFTP открывается во вкладке: «Открыть SFTP» в меню SSH-вкладки или сервера');
    return;
  }
  useLayout.getState().activateTab(tabId);
  useFiles.getState().setTransfersOpen(true);
}
