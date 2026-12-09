import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type { Settings, ShellSpec } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AUX_PANE_EVENT } from '../app/auxWindows';
import { setOsForTesting } from '../app/platform';
import { resetSaveStatusForTesting } from '../features/settings/saveStatus';
import { useShortcuts } from '../features/shortcuts/store';
import { CORE_EVENT } from '../ipc/events';
import { resetWindowChromeForTesting, type WindowChromeInfo } from '../layouts/windowChrome';
import { useProfiles } from '../stores/profiles';
import { useSettings } from '../stores/settings';
import { SETTINGS_PANE_KEY, SettingsWindow } from './SettingsWindow';

const SETTINGS: Settings = {
  theme: 'dark',
  uiDensity: 'compact',
  uiScale: 100,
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
  updates: { checkAutomatically: true, skippedVersion: '' },
  // ── end s7b ──
};

/** The core as the Settings window sees it (its capability's commands only). */
function core() {
  let settings = structuredClone(SETTINGS);
  let chrome: WindowChromeInfo = { chrome: 'integrated', live: true };
  let shells: ShellSpec[] = [];
  // What a native confirmation answers.
  let pressed = 'Отмена';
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
        case 'plugin:dialog|message':
          return pressed;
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
    press: (label: string) => {
      pressed = label;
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
    resetSaveStatusForTesting();
    setOsForTesting(null);
    resetWindowChromeForTesting();
    delete (window as unknown as Record<string, unknown>).__JAFARI_TERMINAL_AUX_PANE__;
    delete document.documentElement.dataset.density;
    localStorage.clear();
  });

  it('panes listed on the left in groups, the pane named over its content', async () => {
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
      'Внешний вид',
      'Горячие клавиши',
      'Обновления',
      'Аккаунт',
      'Терминал',
      'Мониторинг',
      'Безопасность',
      'Журналы',
    ]);
    expect(tab('Общие')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Общие' })).toBeInTheDocument();
    expect(
      await screen.findByRole('switch', { name: 'Восстанавливать вкладки и панели' }),
    ).toBeInTheDocument();
    await userEvent.setup().click(tab('Безопасность'));
    expect(screen.getByRole('heading', { level: 1, name: 'Безопасность' })).toBeInTheDocument();
    expect(await screen.findByText('Доверенные SSH-ключи')).toBeInTheDocument();
    expect(screen.getByText('Хранение паролей')).toBeInTheDocument();
    expect(screen.getByText('Защита приложения')).toBeInTheDocument();
    // The version sits at the bottom of the sidebar.
    expect(
      screen.getByRole('navigation', { name: 'Настройки: разделы и поиск' }),
    ).toHaveTextContent('Jafari Terminal');
  });

  it('one scroll container beside a fixed sidebar; nothing scrolls sideways', async () => {
    setOsForTesting('windows');
    core();
    render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    const panel = screen.getByRole('tabpanel');
    // The sidebar (its search, the panes) stays put: it is not inside what scrolls.
    expect(panel).not.toContainElement(tablist());
    expect(panel).not.toContainElement(
      screen.getByRole('searchbox', { name: 'Поиск по настройкам' }),
    );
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
    expect(await screen.findByText(/«fish» не найдена/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Оболочка по умолчанию' })).toHaveTextContent(
      'fish (не найдена)',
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
    expect(await screen.findByText('Запись сессий')).toBeInTheDocument();
  });

  it('macOS: the same sidebar, and the pane as the window title', async () => {
    setOsForTesting('macos');
    const c = core();
    render(<SettingsWindow />);
    expect(tablist()).toHaveAttribute('aria-orientation', 'vertical');
    expect(screen.getByRole('heading', { level: 1, name: 'Общие' })).toBeInTheDocument();
    await waitFor(() => expect(c.titles()).toEqual(['Общие']));
    await userEvent.setup().click(tab('Внешний вид'));
    await waitFor(() => expect(c.titles()).toEqual(['Общие', 'Внешний вид']));
    // Arrow keys move along the list.
    fireEvent.keyDown(tab('Внешний вид'), { key: 'ArrowDown' });
    expect(tab('Горячие клавиши')).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(tab('Горячие клавиши'));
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
    expect(tab('Горячие клавиши')).toHaveAttribute('aria-selected', 'true');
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
    expect(tab('Горячие клавиши')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('#hotkeys [data-rebind]')),
    );
    // Unknown panes are ignored.
    await act(() => emit(AUX_PANE_EVENT, 'nope'));
    expect(tab('Горячие клавиши')).toHaveAttribute('aria-selected', 'true');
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

  it('the search finds a setting on another pane, opens it and focuses its control', async () => {
    setOsForTesting('linux');
    core();
    render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по настройкам' }), 'прокрутк');
    const hits = screen.getByRole('list', { name: 'Найденные настройки' });
    await user.click(within(hits).getByRole('button', { name: /Строк прокрутки/ }));
    // The hits stay in the sidebar; the pane they lead to is open.
    expect(screen.getByRole('heading', { level: 1, name: 'Терминал' })).toBeInTheDocument();
    const row = await waitFor(() => {
      const el = document.querySelector('[data-setting="scrollback"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => expect(row).toHaveAttribute('data-found'));
    expect(row).toContainElement(document.activeElement as HTMLElement);
    // Nothing matches: said so.
    await user.clear(screen.getByRole('searchbox', { name: 'Поиск по настройкам' }));
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по настройкам' }), 'qqqzzz');
    expect(screen.getByText('Ничего не найдено по запросу «qqqzzz»')).toBeInTheDocument();
    // The filtered empty state resets the search back to the list of sections.
    await user.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(screen.getByRole('searchbox', { name: 'Поиск по настройкам' })).toHaveValue('');
  });

  it('the search finds a setting by its description and lights the words', async () => {
    setOsForTesting('linux');
    core();
    render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по настройкам' }), 'моноширинный');
    const hits = screen.getByRole('list', { name: 'Найденные настройки' });
    const hit = within(hits).getByRole('button', { name: /Шрифт/ });
    // The description it was found by is shown under the name, the word lit.
    expect(hit.querySelector('[data-hit-hint]')).toHaveTextContent(/моноширинный набор/);
    expect(hit.querySelector('mark')).toHaveTextContent('моноширинный');
    await user.click(hit);
    expect(screen.getByRole('heading', { level: 1, name: 'Терминал' })).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector('[data-setting="fontFamily"]')).toHaveAttribute('data-found'),
    );
  });

  it('a 44 px title row of its own, and no connection status bar', async () => {
    setOsForTesting('windows');
    core();
    const { container } = render(<SettingsWindow />);
    await screen.findByRole('switch', { name: 'Системные уведомления' });
    const header = container.querySelector('[data-slot="settings-header"]')!;
    expect(header.className).toContain('h-(--h-header)');
    expect(container.querySelector('[data-slot="settings-sidebar"]')!.className).toContain(
      'w-[220px]',
    );
    expect(screen.queryByRole('region', { name: /Строка состояния/ })).toBeNull();
    expect(screen.queryByLabelText(/Строка состояния/)).toBeNull();
  });

  it('a failed save: a short message in the header, details and «Повторить» on click', async () => {
    setOsForTesting('linux');
    const c = core();
    render(<SettingsWindow />);
    const toggle = await screen.findByRole('switch', { name: 'Системные уведомления' });
    const user = userEvent.setup();
    // The core refuses the next save.
    let refuse = true;
    mockIPC(
      (cmd, args) => {
        if (cmd === 'settings_save' && refuse)
          throw { code: 'storage.failure', message: 'disk full' };
        if (cmd === 'settings_save') {
          c.setSettings((args as { settings: Settings }).settings);
          return c.settings();
        }
        if (cmd === 'settings_get') return c.settings();
        return null;
      },
      { shouldMockEvents: true },
    );
    await user.click(toggle);
    const problem = await screen.findByRole('button', { name: /Настройка не сохранена/ });
    await user.click(problem);
    expect(await screen.findByText(/Код ошибки: storage\.failure/)).toBeInTheDocument();
    refuse = false;
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => expect(c.settings().systemNotifications).toBe(false));
    // Saved: the problem is gone, the header says so.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Настройка не сохранена/ })).toBeNull(),
    );
    expect(screen.getByRole('status')).toHaveTextContent('Сохранено');
  });

  it('«Сбросить раздел» asks first, then puts only that pane back', async () => {
    setOsForTesting('linux');
    const c = core();
    c.setSettings({ ...SETTINGS, systemNotifications: false, theme: 'light' });
    render(<SettingsWindow />);
    const user = userEvent.setup();
    const reset = await screen.findByRole('button', { name: 'Сбросить раздел' });
    expect(reset).toBeEnabled();
    // «Отмена»: nothing changes.
    await user.click(reset);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(c.settings().systemNotifications).toBe(false);
    c.press('Сбросить');
    await user.click(reset);
    await waitFor(() => expect(c.settings().systemNotifications).toBe(true));
    // Another pane's setting stays as it was.
    expect(c.settings().theme).toBe('light');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Сбросить раздел' })).toBeDisabled(),
    );
    // The header says it was saved.
    expect(screen.getByRole('status')).toHaveTextContent('Сохранено');
  });

  it('interface scale is saved and applied', async () => {
    setOsForTesting('linux');
    const c = core();
    localStorage.setItem(SETTINGS_PANE_KEY, 'appearance');
    render(<SettingsWindow />);
    const scale = await screen.findByRole('radiogroup', { name: 'Масштаб интерфейса' });
    await userEvent.setup().click(within(scale).getByRole('radio', { name: '125%' }));
    await waitFor(() => expect(c.settings().uiScale).toBe(125));
    await waitFor(() => expect(localStorage.getItem('jafari-terminal.uiScale')).toBe('125'));
  });

  it('theme thumbnails are a radio group', async () => {
    setOsForTesting('linux');
    const c = core();
    localStorage.setItem(SETTINGS_PANE_KEY, 'appearance');
    render(<SettingsWindow />);
    const themes = await screen.findByRole('radiogroup', { name: 'Тема' });
    expect(within(themes).getByRole('radio', { name: 'Тёмная' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await userEvent.setup().click(within(themes).getByRole('radio', { name: 'Как в системе' }));
    await waitFor(() => expect(c.settings().theme).toBe('system'));
  });
});
