import { lazy, Suspense, useEffect } from 'react';

import { reportToCore } from '../boot';
import { api } from '../ipc/api';

import { DebugGrid } from '../components/DebugGrid';
import { Toasts } from '../components/Toasts';
import { ConnectionEditors } from '../features/connections/editors';
import { HistoryPanel } from '../features/connections/HistoryPanel';
import { HomeView } from '../features/home/HomeView';
import { startMetricsPolling } from '../features/metrics/store';
import { useCapabilities } from '../features/server/capabilities';
import { serverFilesView } from '../features/server/files';
import { useMonitor } from '../features/server/monitor';
// ── s7d ──
import { startPageActivity } from '../features/server/perf/activity';
// ── end s7d ──
import { useServerEditor } from '../features/files/editor/store';
import { ConfirmOperationHost } from '../features/server/ConfirmOperation';
import { useOperations } from '../features/server/operations';
import { TunnelsView } from '../features/connections/TunnelsView';
import { ServersView } from '../features/servers/ServersView';
// ── teams: team mode (docs/teams/CLIENT_IPC.md) ──
import { offerModeChoice } from '../features/team/firstRun';
import { FirstRunDialog } from '../features/team/FirstRunDialog';
import { PersonalServersOff } from '../features/team/personal';
import { TeamDialogs } from '../features/team/TeamDialogs';
import { TeamSignInDialog } from '../features/team/TeamSignInDialog';
import { TeamView } from '../features/team/TeamView';
import { inTeam, personalServersBlocked, useTeam } from '../stores/team';
// ── end teams ──
import { BroadcastDialog } from '../features/broadcast/Broadcast';
import { CommandPalette } from '../features/palette/CommandPalette';
import { ShortcutsDialog } from '../features/shortcuts/ShortcutsDialog';
import { SnippetPicker } from '../features/snippets/SnippetPicker';
import { SnippetRunDialog } from '../features/snippets/SnippetRunDialog';
import { LogConfirm } from '../features/terminal/LogConfirm';
import {
  setInputRouter,
  setRendererPreference,
  setSoftwareGlHint,
} from '../features/terminal/registry';
import { routeInput, useBroadcast } from '../stores/broadcast';
import { useSnippets } from '../stores/snippets';
import { useFiles } from '../stores/files';
import { useTunnels } from '../stores/tunnels';
import { allTerms } from '../features/terminal/registry';
import { TERMINAL_THEMES, DEFAULT_FONT_STACK } from '../features/terminal/theme';
import { TerminalView } from '../features/terminal/TerminalView';
import { onCoreEvent } from '../ipc/events';
import { describeError } from '../ipc/errors';
import { AppShell } from '../layouts/AppShell';
import { useGroups } from '../stores/groups';
import { useProfiles } from '../stores/profiles';
import { restoreLastSession, startAutosave, useLayout } from '../stores/layout';
import { setAppChordFilter, useSessions } from '../stores/sessions';
import { useSettings } from '../stores/settings';
import { toast } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { AboutDialog } from './About';
import { UpdateDialog } from '../features/updates/UpdateDialog';
import { startAutoUpdateCheck } from '../features/updates/store';
import { runActionFrom } from './actions';
import { CloseConfirm } from './CloseConfirm';
import { cachedTheme } from './appearance';
import { startCloseGuard } from './closeGuard';
import { startNativeMenu } from './menu';
import { setNotificationGate, startNotifications } from './notify';
import { appShortcutDef, setCustomBindings } from './shortcuts';
import { applyTheme } from './theme';
import { startWindowTitle } from './windowTitle';
import { isFirstWindow, isPrimaryWindow, openWindowContent, startWindows } from './windows';
// ── s7c: automation (ADR-0032) ──
import { AutomationHost } from '../features/automation/host';
import { useAutomationRuns } from '../features/automation/runs';
const AutomationView = lazy(() => import('../features/automation/AutomationView'));
// ── end s7c ──

export function App() {
  const view = useUi((s) => s.view);
  const settings = useSettings((s) => s.settings);
  // ── teams ──
  const teamStatus = useTeam((s) => s.status);
  const team = inTeam(teamStatus);
  // The space forbids personal servers: their pages say so instead of listing them.
  const personalOff = personalServersBlocked(teamStatus);
  // «Команда» exists only in team mode: signing out leaves the page.
  useEffect(() => {
    if (!team && view === 'team') useUi.getState().setView('home');
  }, [team, view]);
  // ── end teams ──
  // Until settings arrive: what index.html paints (no flash for saved choices).
  const theme = settings?.theme ?? cachedTheme();

  // "system" switches with the OS while the app runs: terminals follow too.
  useEffect(
    () =>
      applyTheme(theme, (resolved) => {
        for (const h of allTerms()) h.term.options.theme = TERMINAL_THEMES[resolved];
      }),
    [theme],
  );

  useEffect(() => setCustomBindings(settings?.keybindings), [settings?.keybindings]);

  // Host metrics of the active tab for the status bar (features/metrics).
  useEffect(() => startMetricsPolling(), []);

  // Application updates (ADR-0036): after start and once a day, if allowed.
  useEffect(() => startAutoUpdateCheck(isPrimaryWindow), []);

  // The last tab closed: back to Домой (the terminals view would be empty).
  useEffect(
    () =>
      useLayout.subscribe((s, prev) => {
        const ui = useUi.getState();
        if (prev.layout.tabs.length > 0 && s.layout.tabs.length === 0 && ui.view === 'terminals')
          ui.setView('home');
      }),
    [],
  );

  // Live-apply terminal settings to open terminals.
  useEffect(() => {
    const t = settings?.terminal;
    if (!t) return;
    for (const h of allTerms()) {
      h.term.options.fontSize = t.fontSize;
      h.term.options.fontFamily = t.fontFamily.trim() || DEFAULT_FONT_STACK;
      h.term.options.scrollback = t.scrollback;
      h.term.options.cursorBlink = t.cursorBlink;
      h.fit();
    }
    setRendererPreference(t.renderer);
  }, [settings?.terminal]);

  useEffect(() => {
    const fail = (e: unknown) => toast.error(describeError(e));
    // Several windows (windows.ts): only the primary one autosaves; the first
    // window of a run restores the previous tabs, any other opens with the
    // tab it was made for or one local terminal.
    const first = isFirstWindow();
    const stopAutosave = startAutosave(isPrimaryWindow);
    setInputRouter(routeInput);
    const content = (restore: boolean) =>
      first ? restoreLastSession(restore) : openWindowContent();
    useSettings
      .getState()
      .load()
      .then(
        () => content(useSettings.getState().settings?.restoreOnStartup ?? true),
        (e) => {
          fail(e);
          return content(false);
        },
      )
      .finally(() => useLayout.setState({ restored: true }))
      // Started by `jafari workspace open` (ADR-0010).
      .then(() => (first ? api.appTakeStartupWorkspace() : null))
      .then((id) => (id ? openRequestedWorkspace(id) : undefined))
      .catch(fail);
    // WebViews mask the GPU name; the core knows whether GL is software.
    api.appInfo().then((info) => setSoftwareGlHint(info.softwareGl), fail);
    // Operations already running (another window started them).
    useOperations.getState().load().catch(fail);
    const initial = [
      useGroups.getState().load().catch(fail),
      useProfiles.getState().load().catch(fail),
    ];
    // ── teams: the team state (local, no network in the personal mode), then the
    // first start's one question — only on a fresh installation, in the first window.
    const teamLoaded = useTeam.getState().load().catch(fail);
    if (first)
      void Promise.all([api.historyList(1), teamLoaded, ...initial]).then(
        ([history]) => {
          // An unread list is not an empty one: nothing is asked on a failed start.
          if (!useProfiles.getState().loaded || !useGroups.getState().loaded) return;
          offerModeChoice({
            profiles: useProfiles.getState().profiles.length,
            groups: useGroups.getState().groups.length,
            history: Array.isArray(history) ? history.length : 0,
            team: useTeam.getState().status,
          });
        },
        () => {
          // The history could not be read: ask nothing.
        },
      );
    // ── end teams ──
    // Startup mark for the cold-start benchmark (Phase 8): the first frame
    // after the initial data is on screen. Local log only.
    void Promise.allSettled(initial).then(() =>
      requestAnimationFrame(() => markReady(performance.now())),
    );
    const unlisten = onCoreEvent((event) => {
      switch (event.type) {
        case 'groupsChanged':
          useGroups.getState().load().catch(fail);
          break;
        case 'settingsChanged':
          useSettings.getState().load().catch(fail);
          break;
        case 'sessionChanged':
          useSessions.getState().applyEvent(event);
          if (event.session.state !== 'connected') useBroadcast.getState().drop(event.session.id);
          // Server Workspace: what the server can do, once per connection (ТЗ §25).
          else if (event.session.kind.type === 'ssh')
            void useCapabilities.getState().ensure(event.session.id);
          break;
        case 'sessionClosed':
          useSessions.getState().applyEvent(event);
          useBroadcast.getState().drop(event.id);
          useCapabilities.getState().drop(event.id);
          // The server's own file browser and editor tabs end with the session.
          void useFiles.getState().close(serverFilesView(event.id), { forget: true });
          useServerEditor.getState().forget(event.id);
          useMonitor.getState().forget(event.id);
          break;
        case 'operationChanged':
          useOperations.getState().apply(event.operation);
          break;
        case 'snippetsChanged':
          useSnippets.getState().load().catch(fail);
          break;
        case 'profilesChanged':
          useProfiles.getState().load().catch(fail);
          break;
        case 'knownHostsChanged':
          useProfiles.getState().loadKnownHosts().catch(fail);
          break;
        case 'tunnelChanged':
          useTunnels.getState().applyStatus(event.status);
          break;
        case 'tunnelsChanged':
          useTunnels.getState().load().catch(fail);
          break;
        case 'transferChanged':
          useFiles.getState().applyTransfer(event.transfer);
          break;
        case 'secretsChanged':
          useProfiles.getState().loadSecrets().catch(fail);
          break;
        // ── s7c: automation (ADR-0032) ──
        case 'automationRunChanged':
          useAutomationRuns.getState().apply(event.run);
          break;
        // ── end s7c ──
        // ── teams ──
        case 'teamStatusChanged':
        case 'teamCatalogChanged':
          useTeam.getState().applyEvent(event);
          break;
        // ── end teams ──
        case 'workspaceOpenRequested':
          // Every window hears it; the primary one (brought forward) opens it.
          if (isPrimaryWindow()) openRequestedWorkspace(event.id).catch(fail);
          break;
      }
    });
    // App chords pass through xterm to the window listener below.
    setAppChordFilter((e) => appShortcutDef(e) !== null);
    // Taken here (preventDefault), an app chord does not reach the macOS menu
    // bar as well: WKWebView offers the menu only what the page left (menu.ts).
    const onKey = (e: KeyboardEvent) => {
      const def = appShortcutDef(e);
      if (!def) return;
      e.preventDefault();
      e.stopPropagation();
      void runActionFrom('keyboard', def);
    };
    window.addEventListener('keydown', onKey);
    const stopWindows = startWindows();
    const stopTitle = startWindowTitle();
    const stopCloseGuard = startCloseGuard();
    const stopMenu = startNativeMenu();
    setNotificationGate(isPrimaryWindow);
    const stopNotifications = startNotifications();
    // ── s7d: server monitors pause while nobody can see them ──
    const stopActivity = startPageActivity();
    // ── end s7d ──
    return () => {
      stopActivity();
      stopAutosave();
      stopWindows();
      stopTitle();
      stopCloseGuard();
      stopMenu();
      stopNotifications();
      window.removeEventListener('keydown', onKey);
      void unlisten.then((f) => f());
    };
  }, []);

  return (
    <AppShell>
      {/* Terminals stay mounted so switching sections never drops their layout. */}
      <div className={view === 'terminals' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
        <TerminalView />
      </div>
      {view === 'home' && <HomeView />}
      {/* ── teams: personal pages are off while the team space forbids personal servers ── */}
      {view === 'servers' && (personalOff ? <PersonalServersOff /> : <ServersView />)}
      {view === 'tunnels' && (personalOff ? <PersonalServersOff /> : <TunnelsView />)}
      {view === 'history' && (personalOff ? <PersonalServersOff /> : <HistoryPanel />)}
      {view === 'team' && team && <TeamView />}
      {/* ── end teams ── */}
      {/* ── s7c: automation (ADR-0032) ── */}
      {view === 'automation' && (
        <Suspense fallback={null}>
          <AutomationView />
        </Suspense>
      )}
      <AutomationHost />
      {/* ── end s7c ── */}
      <CommandPalette />
      <ConnectionEditors />
      <SnippetPicker />
      <SnippetRunDialog />
      <BroadcastDialog />
      <LogConfirm />
      <ConfirmOperationHost />
      <CloseConfirm />
      <AboutDialog />
      <UpdateDialog />
      {/* ── teams ── */}
      <TeamSignInDialog />
      <TeamDialogs />
      <FirstRunDialog />
      {/* ── end teams ── */}
      <ShortcutsDialog />
      <Toasts />
      <DebugGrid />
    </AppShell>
  );
}

let readyReported = false;
function markReady(ms: number) {
  if (readyReported) return;
  readyReported = true;
  reportToCore('info', `ui ready ${Math.round(ms)} ms after navigation start`);
}

/** Opens a saved workspace the CLI asked for (as the palette does). */
async function openRequestedWorkspace(id: string) {
  const ws = await api.workspaceOpen(id);
  useUi.getState().setView('terminals');
  await useLayout.getState().openWorkspace(ws);
}
