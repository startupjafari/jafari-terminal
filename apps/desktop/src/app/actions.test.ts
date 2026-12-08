import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it } from 'vitest';

import { usePaletteMode } from '../features/palette/mode';
import { useShortcuts } from '../features/shortcuts/store';
import { useSnippetsPane } from '../features/snippets/paneStore';
import { useStatusBar } from '../layouts/statusBarStore';
import { useSettings } from '../stores/settings';
import { useToasts } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { installFakeCore } from '../test/fakeCore';
import { useAbout } from './About';
import { FONT_SIZE_DEFAULT, runAction, zoomedFontSize } from './actions';
import { resetWindowsForTesting, useMainWindows } from './windows';

describe('actions', () => {
  beforeEach(() => {
    useSettings.setState({ settings: null });
    useUi.setState({ view: 'terminals' });
  });

  it('clamps the terminal font size to what the core accepts', () => {
    expect(zoomedFontSize(13, 1)).toBe(14);
    expect(zoomedFontSize(13, -1)).toBe(12);
    expect(zoomedFontSize(32, 1)).toBe(32);
    expect(zoomedFontSize(8, -1)).toBe(8);
    expect(zoomedFontSize(20, 0)).toBe(FONT_SIZE_DEFAULT);
  });

  it('zooms the terminal font through the settings save path', async () => {
    const core = installFakeCore();
    await useSettings.getState().load();
    const start = useSettings.getState().settings!.terminal.fontSize;
    // Two quick presses step twice, not once.
    await Promise.all([
      runAction({ type: 'fontZoom', delta: 1 }),
      runAction({ type: 'fontZoom', delta: 1 }),
    ]);
    expect(useSettings.getState().settings!.terminal.fontSize).toBe(start + 2);
    expect(core.settings().terminal.fontSize).toBe(start + 2);
    await runAction({ type: 'fontZoom', delta: 0 });
    expect(core.settings().terminal.fontSize).toBe(FONT_SIZE_DEFAULT);
  });

  it('opens Settings and Diagnostics in their own windows; the main view stays', async () => {
    const calls: { cmd: string; args: unknown }[] = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return null;
    });
    await runAction({ type: 'settings' });
    await runAction({ type: 'diagnostics' });
    expect(calls.map((c) => c.args)).toEqual([
      { kind: 'settings', pane: null, dark: true },
      { kind: 'diagnostics', pane: null, dark: true },
    ]);
    expect(calls.every((c) => c.cmd === 'app_open_window')).toBe(true);
    expect(useUi.getState().view).toBe('terminals');
  });

  it('reports a window that cannot be opened', async () => {
    useToasts.setState({ toasts: [] });
    mockIPC(() => {
      throw { code: 'internal', message: 'cannot open the window' };
    });
    await runAction({ type: 'settings' });
    expect(useToasts.getState().toasts.map((t) => t.kind)).toEqual(['error']);
  });

  it('shows and hides the status bar', async () => {
    const before = useStatusBar.getState().visible;
    await runAction({ type: 'toggleStatusBar' });
    expect(useStatusBar.getState().visible).toBe(!before);
    await runAction({ type: 'toggleStatusBar' });
    expect(useStatusBar.getState().visible).toBe(before);
  });

  it('opens the palette narrowed for Подключиться… and Открыть workspace…', async () => {
    useUi.setState({ palette: false });
    await runAction({ type: 'connect' });
    expect(useUi.getState().palette).toBe(true);
    expect(usePaletteMode.getState().mode).toBe('connect');
    await runAction({ type: 'openWorkspace' });
    expect(usePaletteMode.getState().mode).toBe('workspaces');
    await runAction({ type: 'palette' });
    expect(usePaletteMode.getState().mode).toBe('all');
  });

  it('closes, quits, minimizes and toggles full screen through the window API', async () => {
    const calls: string[] = [];
    mockWindows('main');
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === 'plugin:window|is_fullscreen') return false;
      return null;
    });
    // Close and Quit ask the shell to close (CloseRequested → close question),
    // never `destroy` directly.
    await runAction({ type: 'closeWindow' });
    await runAction({ type: 'quit' });
    expect(calls.filter((c) => c === 'plugin:window|close')).toHaveLength(2);
    expect(calls).not.toContain('plugin:window|destroy');
    await runAction({ type: 'minimize' });
    expect(calls).toContain('plugin:window|minimize');
    await runAction({ type: 'toggleFullscreen' });
    expect(calls.slice(-2)).toEqual([
      'plugin:window|is_fullscreen',
      'plugin:window|set_fullscreen',
    ]);
  });

  it('opens a new window; with several windows «Выход» asks once and quits the app', async () => {
    const calls: { cmd: string; args: unknown }[] = [];
    mockWindows('main');
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'sessions_list') return [];
      return cmd === 'app_new_window' ? 'main-2' : null;
    });
    await runAction({ type: 'newWindow' });
    expect(calls[0]).toMatchObject({ cmd: 'app_new_window', args: { tab: null, atCursor: false } });
    // Two windows: quitting is not closing this one.
    useMainWindows.setState({ windows: ['main', 'main-2'] });
    calls.length = 0;
    await runAction({ type: 'quit' });
    expect(calls.map((c) => c.cmd)).toEqual(['sessions_list', 'app_quit']);
    resetWindowsForTesting();
  });

  it('opens About and the shortcuts window', async () => {
    useAbout.setState({ open: false });
    await runAction({ type: 'about' });
    expect(useAbout.getState().open).toBe(true);
    // The shortcuts window opens over whatever is on screen.
    useShortcuts.setState({ open: false });
    await runAction({ type: 'showShortcuts' });
    expect(useShortcuts.getState().open).toBe(true);
    expect(useUi.getState().view).toBe('terminals');
  });

  it('renames the tab where the tab bar is visible', async () => {
    useUi.setState({ view: 'settings', renameRequest: 0 });
    await runAction({ type: 'renameTab' });
    expect(useUi.getState()).toMatchObject({ view: 'terminals', renameRequest: 1 });
  });

  it('shows and hides the snippets pane next to the terminals', async () => {
    useSnippetsPane.setState({ open: false, pendingNew: false });
    await runAction({ type: 'toggleSnippetsPane' });
    expect(useSnippetsPane.getState().open).toBe(true);
    await runAction({ type: 'toggleSnippetsPane' });
    expect(useSnippetsPane.getState().open).toBe(false);
    // «Новый сниппет» opens the pane's form, not a section.
    useUi.setState({ view: 'settings', pendingCreate: null });
    await runAction({ type: 'create', what: 'snippet' });
    expect(useUi.getState()).toMatchObject({ view: 'terminals', pendingCreate: null });
    expect(useSnippetsPane.getState()).toMatchObject({ open: true, pendingNew: true });
  });

  it('opens sections; the old Connections name opens the servers', async () => {
    await runAction({ type: 'nav', view: 'tunnels' });
    expect(useUi.getState().view).toBe('tunnels');
    await runAction({ type: 'nav', view: 'history' });
    expect(useUi.getState().view).toBe('history');
    useUi.getState().setView('connections');
    expect(useUi.getState().view).toBe('servers');
  });

  it('asks for the server, tunnel and group dialogs without leaving the view', async () => {
    useUi.setState({ view: 'terminals', pendingCreate: null });
    await runAction({ type: 'create', what: 'server' });
    expect(useUi.getState()).toMatchObject({ view: 'terminals', pendingCreate: 'server' });
    useUi.setState({ pendingCreate: null });
  });
});
