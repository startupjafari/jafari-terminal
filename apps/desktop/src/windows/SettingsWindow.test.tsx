import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type { Settings, ShellSpec } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AUX_PANE_EVENT } from '../app/auxWindows';
import { setOsForTesting } from '../app/platform';
import { useShortcuts } from '../features/shortcuts/store';
import { CORE_EVENT } from '../ipc/events';
import { resetWindowChromeForTesting, type WindowChromeInfo } from '../layouts/windowChrome';
import { useProfiles } from '../stores/profiles';
import { useSettings } from '../stores/settings';
import { SETTINGS_PANE_KEY, SettingsWindow } from './SettingsWindow';

const SETTINGS: Settings = {
  theme: 'dark',
  uiDensity: 'compact',
  windowChrome: 'integrated',
  useSystemAccent: false,
  restoreOnStartup: true,
  confirmCloseWithSessions: true,
  runInBackground: false,
  systemNotifications: true,
  terminal: {
    fontSize: 13,
    fontFamily: '',
    scrollback: 5000,
    cursorBlink: true,
    copyOnSelect: false,
    confirmMultilinePaste: true,
    defaultShell: '',
    renderer: 'auto',
  },
  sessionLogging: { autoLog: false, stripAnsi: true, maxFileMib: 10, keepFiles: 5 },
  keybindings: {},
  // ── s7d ──
  monitoring: { intervals: {}, thresholds: {} },
  // ── s7b ──
  smartViz: { enabled: true, muted: [] },
  // ── end s7b ──
};

/** The core as the Settings window sees it (its capability's commands only). */
function core() {
  let settings = structuredClone(SETTINGS);
  let chrome: WindowChromeInfo = { chrome: 'integrated', live: true };
  let shells: ShellSpec[] = [];
  const calls: { cmd: string; args: unknown }[] = [];
  mockWindows('settings');
  mockIPC(
    (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'settings_get':
          return settings;
        case 'settings_save':
          settings = (args as { settings: Settings }).settings;
          return settings;
        case 'shells_list':
          return shells;
        case 'session_logs':
        case 'known_hosts_list':
          return [];
        case 'secrets_status':
          return {
            keychainAvailable: true,
            keychainError: null,
            vaultExists: false,
            vaultUnlocked: false,
            active: 'keychain',
          };
        case 'app_window_chrome':
          return chrome;
        case 'plugin:window|set_title':
        case 'plugin:window|close':
          return null;
        default:
          throw new Error(`not in the settings capability: ${cmd}`);
      }
    },
    { shouldMockEvents: true },
  );
  return {
    calls,
    settings: () => settings,
    setSettings: (s: Settings) => {
      settings = s;
    },
    setShells: (list: ShellSpec[]) => {
      shells = list;
    },
    /** What the main windows have (macOS: `live: false`). */
    setChrome: (c: WindowChromeInfo) => {
      chrome = c;
    },
    titles: () =>
      calls
        .filter((c) => c.cmd === 'plugin:window|set_title')
        .map((c) => (c.args as { value: string }).value),
  };
}

const tablist = () => screen.getByRole('tablist', { name: 'Разделы настроек' });
const tab = (name: string) => within(tablist()).getByRole('tab', { name });

describe('settings window', () => {
  beforeEach(() => {
    localStorage.clear();
    useSettings.setState({ settings: null });
    useProfiles.setState({ secrets: null, knownHosts: [] });
    useShortcuts.setState({ revealHotkeys: false });
  });
  afterEach(() => {
    setOsForTesting(null);
    resetWindowChromeForTesting();
    delete (window as unknown as Record<string, unknown>).__JAFARI_TERMINAL_AUX_PANE__;
    delete document.documentElement.dataset.density;
    localStorage.clear();
  });

  it('Windows/Linux: panes listed on the left, the pane named over its content', async () => {
    setOsForTesting('linux');
    core();
    render(<SettingsWindow />);
    expect(tablist()).toHaveAttribute('aria-orientation', 'vertical');
    expect(
      within(tablist())
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual([
      'Общие',
      'Вид',
      'Терминал',
      'Клавиши',
      'Безопасность',
      // ── s7d ──
      'Мониторинг',
      // ── end s7d ──
      'Журналы',
    ]);
    expect(tab('Общие')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Общие' })).toBeInTheDocument();
    expect(
      await screen.findByRole('switch', { name: 'Восстанавливать вкладки и панели' }),
    ).toBeInTheDocument();
    await userEvent.setup().click(tab('Безопасность'));
    expect(screen.getByRole('heading', { level: 1, name: 'Безопасность' })).toBeInTheDocument();
    expect(await screen.findByText('Доверенные ключи хостов')).toBeInTheDocument();
    expect(screen.getByText('Хранилище паролей')).toBeInTheDocument();
  });

  it('one scroll container under a fixed pane title; nothing scrolls sideways', async () => {
    setOsForTesting('windows');
    core();
    render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    const panel = screen.getByRole('tabpanel');
    const title = screen.getByRole('heading', { level: 1, name: 'Общие' });
    // The title stays put: it is not inside what scrolls.
    expect(panel).not.toContainElement(title);
    expect(panel.className).toContain('overflow-y-auto');
    expect(panel.className).toContain('overflow-x-hidden');
    // Panes inside have no scroll containers of their own.
    expect(panel.querySelector('.overflow-auto, .overflow-y-auto')).toBeNull();
  });

  it('terminal pane: each change keeps the others; a shell that is gone is shown', async () => {
    setOsForTesting('linux');
    const c = core();
    c.setSettings({ ...SETTINGS, terminal: { ...SETTINGS.terminal, defaultShell: 'fish' } });
    c.setShells([{ id: 'bash', name: 'Bash', program: '/bin/bash', args: [] }]);
    localStorage.setItem(SETTINGS_PANE_KEY, 'terminal');
    render(<SettingsWindow />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Мигающий курсор' }));
    await user.click(screen.getByRole('switch', { name: 'Копировать при выделении' }));
    await user.click(screen.getByRole('button', { name: 'Размер шрифта: больше' }));
    await waitFor(() =>
      expect(c.settings().terminal).toEqual({
        ...SETTINGS.terminal,
        defaultShell: 'fish',
        cursorBlink: false,
        copyOnSelect: true,
        fontSize: 14,
      }),
    );
    // `shells_list` knows no fish: the field says so instead of going blank.
    expect(await screen.findByText(/«fish» не найден/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Shell по умолчанию' })).toHaveTextContent(
      'fish (не найден)',
    );
  });

  it('reopens on the pane viewed last', async () => {
    setOsForTesting('windows');
    core();
    const { unmount } = render(<SettingsWindow />);
    await userEvent.setup().click(tab('Журналы'));
    expect(localStorage.getItem(SETTINGS_PANE_KEY)).toBe('logs');
    unmount();
    render(<SettingsWindow />);
    expect(tab('Журналы')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Логи сессий')).toBeInTheDocument();
  });

  it('macOS: a toolbar of panes and the pane as the window title', async () => {
    setOsForTesting('macos');
    const c = core();
    render(<SettingsWindow />);
    expect(tablist()).toHaveAttribute('aria-orientation', 'horizontal');
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    await waitFor(() => expect(c.titles()).toEqual(['Общие']));
    await userEvent.setup().click(tab('Вид'));
    await waitFor(() => expect(c.titles()).toEqual(['Общие', 'Вид']));
    // Arrow keys move along the toolbar.
    fireEvent.keyDown(tab('Вид'), { key: 'ArrowRight' });
    expect(tab('Терминал')).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab('Терминал'));
  });

  it('elsewhere the title stays «Настройки»; arrows go up and down the list', async () => {
    setOsForTesting('linux');
    const c = core();
    render(<SettingsWindow />);
    fireEvent.keyDown(tab('Общие'), { key: 'ArrowUp' });
    expect(tab('Журналы')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('Журналы'), { key: 'Home' });
    expect(tab('Общие')).toHaveAttribute('aria-selected', 'true');
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(c.titles()).toEqual([]);
  });

  it('opened for the hotkeys pane: shows it and focuses its first row', async () => {
    setOsForTesting('linux');
    core();
    (window as unknown as Record<string, unknown>).__JAFARI_TERMINAL_AUX_PANE__ = 'hotkeys';
    render(<SettingsWindow />);
    expect(tab('Клавиши')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('#hotkeys [data-rebind]')),
    );
    expect(useShortcuts.getState().revealHotkeys).toBe(false);
  });

  it('an open window switches pane when asked again', async () => {
    setOsForTesting('linux');
    core();
    render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    await act(() => emit(AUX_PANE_EVENT, 'hotkeys'));
    expect(tab('Клавиши')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('#hotkeys [data-rebind]')),
    );
    // Unknown panes are ignored.
    await act(() => emit(AUX_PANE_EVENT, 'nope'));
    expect(tab('Клавиши')).toHaveAttribute('aria-selected', 'true');
  });

  it('saves at once; a save from the main window shows here too', async () => {
    setOsForTesting('linux');
    const c = core();
    render(<SettingsWindow />);
    const toggle = await screen.findByRole('switch', { name: 'Системные уведомления' });
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(c.settings().systemNotifications).toBe(false));
    // ⌘+ in the main window saved the terminal font; the core announced it.
    c.setSettings({ ...c.settings(), restoreOnStartup: false });
    await act(() => emit(CORE_EVENT, { type: 'settingsChanged' }));
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: 'Восстанавливать вкладки и панели' }),
      ).toHaveAttribute('aria-checked', 'false'),
    );
  });

  it('applies the interface density to <html> and remembers it', async () => {
    setOsForTesting('linux');
    const c = core();
    localStorage.setItem(SETTINGS_PANE_KEY, 'appearance');
    render(<SettingsWindow />);
    const comfortable = await screen.findByRole('radio', { name: 'Обычная' });
    expect(document.documentElement.dataset.density).toBe('compact');
    await userEvent.setup().click(comfortable);
    await waitFor(() => expect(c.settings().uiDensity).toBe('comfortable'));
    await waitFor(() => expect(document.documentElement.dataset.density).toBe('comfortable'));
    expect(localStorage.getItem('jafari-terminal.uiDensity')).toBe('comfortable');
  });

  it('«Заголовок окна»: Windows and Linux switch the open windows at once', async () => {
    setOsForTesting('linux');
    const c = core();
    localStorage.setItem(SETTINGS_PANE_KEY, 'appearance');
    render(<SettingsWindow />);
    const row = await screen.findByRole('radiogroup', { name: 'Заголовок окна' });
    expect(within(row).getByRole('radio', { name: 'Встроенный' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await userEvent.setup().click(within(row).getByRole('radio', { name: 'Системный' }));
    await waitFor(() => expect(c.settings().windowChrome).toBe('native'));
    expect(screen.getByText(/кнопки — по настройке среды/)).toBeInTheDocument();
    expect(screen.queryByText('Изменение вступит в силу после перезапуска')).toBeNull();
  });

  it('«Заголовок окна» on macOS: a change waits for the next start, and says so', async () => {
    setOsForTesting('macos');
    const c = core();
    c.setChrome({ chrome: 'integrated', live: false });
    localStorage.setItem(SETTINGS_PANE_KEY, 'appearance');
    render(<SettingsWindow />);
    const row = await screen.findByRole('radiogroup', { name: 'Заголовок окна' });
    const user = userEvent.setup();
    await user.click(within(row).getByRole('radio', { name: 'Системный' }));
    await waitFor(() => expect(c.settings().windowChrome).toBe('native'));
    expect(
      await screen.findByText('Изменение вступит в силу после перезапуска'),
    ).toBeInTheDocument();
    // Back to what the windows have: nothing waits.
    await user.click(within(row).getByRole('radio', { name: 'Встроенный' }));
    await waitFor(() =>
      expect(screen.queryByText('Изменение вступит в силу после перезапуска')).toBeNull(),
    );
  });

  it('closes with Ctrl+W (⌘W on macOS), not while a field took the key', async () => {
    setOsForTesting('linux');
    const c = core();
    render(<SettingsWindow />);
    const closes = () => c.calls.filter((x) => x.cmd === 'plugin:window|close').length;
    fireEvent.keyDown(window, { code: 'KeyW', key: 'w', metaKey: true });
    fireEvent.keyDown(window, { code: 'KeyW', key: 'W', ctrlKey: true, shiftKey: true });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(closes()).toBe(0);
    fireEvent.keyDown(window, { code: 'KeyW', key: 'w', ctrlKey: true });
    await waitFor(() => expect(closes()).toBe(1));
    const taken = new KeyboardEvent('keydown', { code: 'KeyW', ctrlKey: true, cancelable: true });
    taken.preventDefault();
    window.dispatchEvent(taken);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(closes()).toBe(1);
  });
});
