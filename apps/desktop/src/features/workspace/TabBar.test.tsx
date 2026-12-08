import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { setConfirmHandlerForTesting } from '../../app/confirm';
import { setCustomBindings } from '../../app/shortcuts';
import { resetWindowsForTesting, TAB_DRAG_TYPE, useMainWindows } from '../../app/windows';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import {
  chooseMenuItem,
  lastMenu,
  menuLabels,
  resetMenus,
  shownMenus,
} from '../../test/nativeMenu';
import { useFiles } from '../../stores/files';
import { TooltipProvider } from '../../shared/ui/tooltip';
import type { LayoutState, Pane, SftpTab, TerminalTab } from './layout';
import { TabBar } from './TabBar';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

const tab = (id: string, paneId: string, extra: Partial<TerminalTab> = {}): TerminalTab => ({
  id,
  kind: 'terminal',
  title: id.toUpperCase(),
  color: null,
  pinned: false,
  root: { type: 'leaf', paneId },
  activePane: paneId,
  ...extra,
});

const session = (id: string, over: Partial<SessionInfo>): SessionInfo => ({
  id,
  kind: { type: 'local', shellId: 'bash', shellName: 'Bash' },
  title: id,
  state: 'connected',
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
  ...over,
});

const SSH_KIND: SessionInfo['kind'] = {
  type: 'ssh',
  profileId: 'p1',
  profileName: 'web',
  host: 'web1',
  port: 22,
  username: 'deploy',
  viaJump: false,
};

const COLORS = [
  'Красный',
  'Оранжевый',
  'Зелёный',
  'Бирюзовый',
  'Голубой',
  'Синий',
  'Фиолетовый',
  'Розовый',
  'Серый',
];

/**
 * Домой · a (pinned, not started) · b (local shell, active) · c (SSH,
 * disconnected); the terminals view is shown.
 */
function setup() {
  const panes: Record<string, Pane> = {
    pa: { id: 'pa', spec: { type: 'local', shellId: null }, sessionId: null },
    pb: { id: 'pb', spec: { type: 'local', shellId: null }, sessionId: 'sb' },
    pc: { id: 'pc', spec: { type: 'ssh', profileId: 'p1' }, sessionId: 'sc' },
  };
  const layout: LayoutState = {
    tabs: [tab('a', 'pa', { pinned: true }), tab('b', 'pb'), tab('c', 'pc')],
    activeTab: 'b',
    panes,
  };
  useLayout.setState({ layout, starting: {} });
  useSessions.setState({
    sessions: {
      sb: session('sb', {}),
      sc: session('sc', { kind: SSH_KIND, state: 'disconnected' }),
    },
    remoteTitles: {},
  });
  useProfiles.setState({ profiles: [{ id: 'p1', name: 'web' } as never] });
  useUi.setState({ view: 'terminals' });
  // AppShell mounts the one TooltipProvider; the tabs' tooltips need it.
  render(<TabBar />, { wrapper: TooltipProvider });
}

const tabEl = (name: string) => screen.getByRole('tab', { name });

/** jsdom has no DragEvent: a mouse event with the drag's data and position. */
function dragEnd(el: Element, dataTransfer: unknown, clientX: number, clientY: number) {
  const e = new MouseEvent('dragend', { bubbles: true, clientX, clientY });
  Object.defineProperty(e, 'dataTransfer', { value: dataTransfer });
  act(() => {
    el.dispatchEvent(e);
  });
}

const EMPTY = { path: '', entries: [], selected: [], cursor: null, loading: false, error: null };

describe('tab bar', () => {
  beforeEach(() => {
    resetMenus();
    mockIPC((cmd) => (cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null));
  });
  afterEach(() => {
    setConfirmHandlerForTesting(null);
    setCustomBindings({});
  });

  it('has a context menu with what applies to the tab', async () => {
    setup();
    fireEvent.contextMenu(tabEl('B'));
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Переименовать',
        'Закрепить',
        'Цвет ▸',
        '  ✓ Без цвета',
        ...COLORS.map((c) => `  ☐ ${c}`),
        '---',
        'Дублировать',
        'Записывать лог сессии…',
        'Активную панель — во вкладку ▸',
        '  «A»',
        '  «C»',
        'Переместить в новое окно',
        '---',
        'Закрыть',
        'Закрыть другие',
        'Закрыть вкладки справа',
      ]),
    );

    resetMenus();
    fireEvent.contextMenu(tabEl('C'));
    await waitFor(() => expect(menuLabels()).toContain('Переподключить'));
    // Disconnected: no SFTP; last tab: nothing to its right.
    expect(menuLabels()).not.toContain('Открыть SFTP');
    expect(menuLabels()).not.toContain('Закрыть вкладки справа');

    resetMenus();
    fireEvent.contextMenu(tabEl('A'));
    await waitFor(() => expect(menuLabels()).toContain('Открепить'));
    expect(menuLabels()).toContain('Запустить');
    expect(menuLabels()).not.toContain('Записывать лог сессии…');
  });

  it('colours, pins and closes the others after confirming', async () => {
    setup();
    fireEvent.contextMenu(tabEl('B'));
    await waitFor(() => expect(lastMenu()).toBeDefined());
    chooseMenuItem('Цвет', 'Красный');
    await waitFor(() =>
      expect(useLayout.getState().layout.tabs.find((t) => t.id === 'b')?.color).toBe('#ef4444'),
    );

    resetMenus();
    fireEvent.contextMenu(tabEl('A'));
    await waitFor(() => expect(lastMenu()).toBeDefined());
    const asked: string[] = [];
    let answer = false;
    setConfirmHandlerForTesting((req) => {
      asked.push(req.title);
      return answer;
    });
    chooseMenuItem('Закрыть другие');
    await waitFor(() => expect(asked).toEqual(['Закрыть другие вкладки (2)?']));
    expect(useLayout.getState().layout.tabs).toHaveLength(3);
    answer = true;
    chooseMenuItem('Закрыть другие');
    // The pinned tab stays.
    await waitFor(() => expect(useLayout.getState().layout.tabs.map((t) => t.id)).toEqual(['a']));
  });

  it('moves focus with arrows/Home/End, activates with Enter, opens the menu with Shift+F10', async () => {
    setup();
    const b = tabEl('B');
    b.focus();
    fireEvent.keyDown(b, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabEl('C'));
    // Past the last tab: Домой, the first of the row.
    fireEvent.keyDown(tabEl('C'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabEl('Домой'));
    fireEvent.keyDown(tabEl('Домой'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabEl('A'));
    fireEvent.keyDown(tabEl('A'), { key: 'End' });
    expect(document.activeElement).toBe(tabEl('C'));
    fireEvent.keyDown(tabEl('C'), { key: 'Home' });
    expect(document.activeElement).toBe(tabEl('Домой'));
    // Focus alone does not switch tabs (manual activation).
    expect(useLayout.getState().layout.activeTab).toBe('b');
    fireEvent.keyDown(tabEl('Домой'), { key: 'Enter' });
    expect(useUi.getState().view).toBe('home');
    expect(tabEl('Домой')).toHaveAttribute('aria-selected', 'true');
    expect(tabEl('B')).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(tabEl('A'), { key: 'Enter' });
    expect(useLayout.getState().layout.activeTab).toBe('a');
    expect(useUi.getState().view).toBe('terminals');

    fireEvent.keyDown(tabEl('C'), { key: 'F10', shiftKey: true });
    await waitFor(() => expect(menuLabels()).toContain('Переподключить'));
    // The WebView's echo of the key is swallowed: still one menu.
    fireEvent.contextMenu(tabEl('C'));
    await new Promise((r) => setTimeout(r, 0));
    expect(shownMenus).toHaveLength(1);
  });

  it('opens SFTP for a connected SSH tab in a tab next to it', async () => {
    setup();
    act(() =>
      useSessions.setState((s) => ({
        sessions: { ...s.sessions, sc: { ...s.sessions.sc!, state: 'connected' } },
      })),
    );
    fireEvent.contextMenu(tabEl('C'));
    await waitFor(() => expect(menuLabels()).toContain('Открыть SFTP'));
    chooseMenuItem('Открыть SFTP');
    await waitFor(() => expect(useLayout.getState().layout.tabs).toHaveLength(4));
    const { layout } = useLayout.getState();
    const sftp = layout.tabs[3]!;
    expect(sftp).toMatchObject({ kind: 'sftp', profileId: 'p1', sessionId: 'sc', title: null });
    expect(layout.activeTab).toBe(sftp.id);
    expect(tabEl('SFTP: web')).toHaveAttribute('aria-selected', 'true');

    // Asked again, the same session focuses that tab instead of adding one.
    useLayout.getState().activateTab('c');
    resetMenus();
    fireEvent.contextMenu(tabEl('C'));
    await waitFor(() => expect(menuLabels()).toContain('Открыть SFTP'));
    chooseMenuItem('Открыть SFTP');
    await waitFor(() => expect(useLayout.getState().layout.activeTab).toBe(sftp.id));
    expect(useLayout.getState().layout.tabs).toHaveLength(4);
  });

  it('an SFTP tab has its own menu; closing it closes the channel, not the session', async () => {
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      return cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null;
    });
    setup();
    const sftp: SftpTab = {
      id: 'f',
      kind: 'sftp',
      title: null,
      color: null,
      pinned: false,
      profileId: 'p1',
      sessionId: 'sc',
    };
    act(() => {
      useLayout.setState((s) => ({ layout: { ...s.layout, tabs: [...s.layout.tabs, sftp] } }));
      useFiles.setState({
        views: {
          f: {
            sessionId: 'sc',
            browser: { id: 'b9', sessionId: 'sc', home: '/' },
            opening: false,
            disconnected: true,
            error: null,
            local: EMPTY,
            remote: EMPTY,
          },
        },
        transfers: {},
      });
    });
    fireEvent.contextMenu(tabEl('SFTP: web'));
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Переименовать',
        'Закрепить',
        'Цвет ▸',
        '  ✓ Без цвета',
        ...COLORS.map((c) => `  ☐ ${c}`),
        '---',
        'Дублировать',
        'Переоткрыть SFTP',
        'Перейти к терминалу сервера',
        '---',
        'Закрыть',
        'Закрыть другие',
      ]),
    );
    chooseMenuItem('Перейти к терминалу сервера');
    await waitFor(() => expect(useLayout.getState().layout.activeTab).toBe('c'));

    fireEvent.click(screen.getByRole('button', { name: 'Закрыть «SFTP: web»' }));
    await waitFor(() =>
      expect(useLayout.getState().layout.tabs.map((t) => t.id)).toEqual(['a', 'b', 'c']),
    );
    await waitFor(() => expect(calls).toContain('sftp_close'));
    expect(calls).not.toContain('session_close');
    expect(useFiles.getState().views.f).toBeUndefined();
    expect(useSessions.getState().sessions.sc).toBeDefined();
  });

  it('keeps the close button visible on the active tab and follows rebinding', async () => {
    setup();
    const closeB = screen.getByRole('button', { name: 'Закрыть «B»' });
    const closeC = screen.getByRole('button', { name: 'Закрыть «C»' });
    expect(closeB.className).toContain('opacity-100');
    expect(closeB.className).not.toMatch(/(^|\s)opacity-0/);
    expect(closeC.className).toMatch(/(^|\s)opacity-0/);
    expect(closeB).toHaveAttribute('title', 'Закрыть (Ctrl+W)');
    act(() => setCustomBindings({ closeTab: 'Ctrl+Alt+W' }));
    expect(closeB).toHaveAttribute('title', 'Закрыть (Ctrl+Alt+W)');

    // The «…» button opens the same menu under itself.
    fireEvent.click(screen.getByRole('button', { name: 'Меню вкладки «B»' }));
    await waitFor(() => expect(menuLabels()[0]).toBe('Переименовать'));
    expect(lastMenu()?.at).toEqual({ x: 0, y: 0 });
    expect(useLayout.getState().layout.activeTab).toBe('b');
  });

  it('moves a terminal tab to another window from its menu', async () => {
    resetWindowsForTesting();
    const calls: { cmd: string; args: unknown }[] = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null;
    });
    useMainWindows.setState({
      others: [
        { label: 'main-2', title: 'prod-db' },
        { label: 'main-3', title: 'Jafari Terminal' },
      ],
    });
    setup();
    fireEvent.contextMenu(tabEl('B'));
    await waitFor(() => expect(menuLabels()).toContain('Переместить в окно ▸'));
    expect(menuLabels()).toEqual(
      expect.arrayContaining(['  prod-db', '  Jafari Terminal', 'Переместить в новое окно']),
    );
    chooseMenuItem('Переместить в окно', 'prod-db');
    await waitFor(() =>
      expect(useLayout.getState().layout.tabs.map((t) => t.id)).toEqual(['a', 'c']),
    );
    const cmds = calls.map((c) => c.cmd);
    expect(cmds).toContain('app_tab_detach');
    const send = calls.find((c) => c.cmd === 'app_send_tab')!.args as {
      to: string;
      tab: { sessions: string[] };
    };
    expect(send.to).toBe('main-2');
    expect(send.tab.sessions).toEqual(['sb']);
    // The session moved, it was not closed: no session_close.
    expect(cmds).not.toContain('session_close');
    expect(useSessions.getState().sessions.sb).toBeUndefined();
  });

  it('a tab dragged out of the window opens in a window of its own', async () => {
    resetWindowsForTesting();
    const calls: { cmd: string; args: unknown }[] = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'app_new_window') return 'main-2';
      return cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null;
    });
    setup();
    const data = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: 'all',
      dropEffect: 'none',
      types: [] as string[],
      setData: (type: string, value: string) => {
        data.set(type, value);
        dataTransfer.types.push(type);
      },
      getData: (type: string) => data.get(type) ?? '',
    };
    fireEvent.dragStart(tabEl('B'), { dataTransfer });
    expect(JSON.parse(data.get(TAB_DRAG_TYPE)!)).toEqual({ window: 'main', tab: 'b' });
    expect(data.has('text/plain')).toBe(false);
    // Released past the right edge, nothing took it.
    dragEnd(tabEl('B'), dataTransfer, window.innerWidth + 40, 10);
    await waitFor(() =>
      expect(useLayout.getState().layout.tabs.map((t) => t.id)).toEqual(['a', 'c']),
    );
    const open = calls.find((c) => c.cmd === 'app_new_window')!.args as {
      atCursor: boolean;
      tab: { payload: string; sessions: string[] };
    };
    expect(open.atCursor).toBe(true);
    expect(open.tab.sessions).toEqual(['sb']);
    expect(JSON.parse(open.tab.payload)).toMatchObject({ v: 1, from: 'main', tab: { title: 'B' } });
  });

  it('a drag that ends inside the window moves nothing', async () => {
    resetWindowsForTesting();
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      return cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null;
    });
    setup();
    const dataTransfer = {
      effectAllowed: 'all',
      dropEffect: 'none',
      types: [] as string[],
      setData: () => {},
      getData: () => '',
    };
    fireEvent.dragStart(tabEl('B'), { dataTransfer });
    dragEnd(tabEl('B'), dataTransfer, 50, 50);
    await act(async () => {});
    expect(calls).not.toContain('app_new_window');
    expect(useLayout.getState().layout.tabs).toHaveLength(3);
  });

  it('«Все вкладки» lists every open tab; a pick shows it (ТЗ §7)', async () => {
    mockIPC((cmd) => (cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null));
    setup();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Все вкладки (3)' }), { button: 0 });
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['A', 'Bоткрыта', 'C']);
    fireEvent.click(items[2]!);
    expect(useLayout.getState().layout.activeTab).toBe('c');
  });
});
