import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runAction } from '../../app/actions';
import { setOsForTesting } from '../../app/platform';
import { setCustomBindings } from '../../app/shortcuts';
import { useUi } from '../../stores/ui';
import { HotkeysSection } from '../settings/HotkeysSection';
import { ShortcutsDialog } from './ShortcutsDialog';
import { openShortcuts, useShortcuts } from './store';

/** The list item of the row labelled `label`. */
function row(label: string) {
  return screen.getByText(label, { selector: 'li > span' }).closest('li')!;
}

const headings = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);

async function openWindow() {
  await act(() => runAction({ type: 'showShortcuts' }));
  return screen.findByRole('dialog', { name: 'Сочетания клавиш' });
}

describe('shortcuts window', () => {
  beforeEach(() => {
    setOsForTesting('linux');
    setCustomBindings(undefined);
    useShortcuts.setState({ open: false, editAfterClose: false, revealHotkeys: false });
    useUi.setState({ view: 'terminals' });
  });
  afterEach(() => {
    setOsForTesting(null);
    setCustomBindings(undefined);
  });

  it('lists the commands grouped like the menu, then the fixed keys', async () => {
    render(<ShortcutsDialog />);
    const dialog = await openWindow();
    expect(headings()).toEqual([
      'Файл',
      'Правка',
      'Вид',
      'Сессия',
      'Окно',
      'Справка',
      'Прочее',
      'Полоса вкладок',
      'Панель файлов (SFTP)',
      'Меню и диалоги',
    ]);
    const file = within(dialog).getByRole('list', { name: 'Файл' });
    expect(within(file).getByText('Новый терминал').closest('li')).toHaveTextContent(
      'Ctrl+Shift+T',
    );
    // Alternates next to the main chord.
    expect(row('Шрифт терминала крупнее')).toHaveTextContent('Ctrl+=Ctrl+Shift+=');
    const sftp = within(dialog).getByRole('list', { name: 'Панель файлов (SFTP)' });
    expect(within(sftp).getByText('Удалить').closest('li')).toHaveTextContent('DelF8');
    // Typing searches straight away.
    expect(screen.getByRole('searchbox', { name: 'Поиск сочетаний' })).toHaveFocus();
  });

  it('filters by name or chord', async () => {
    render(<ShortcutsDialog />);
    await openWindow();
    const user = userEvent.setup();
    const search = screen.getByRole('searchbox', { name: 'Поиск сочетаний' });
    await user.type(search, 'ctrl shift w');
    expect(headings()).toEqual(['Файл']);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(row('Закрыть панель')).toHaveTextContent('Ctrl+Shift+W');
    await user.clear(search);
    await user.type(search, 'переим');
    expect(headings()).toEqual(['Сессия', 'Панель файлов (SFTP)']);
    // Enter in the field does not leave for Settings.
    await user.keyboard('{Enter}');
    expect(useShortcuts.getState().open).toBe(true);
    await user.clear(search);
    await user.type(search, 'zzz');
    expect(screen.getByRole('status')).toHaveTextContent('Ничего не найдено');
    // «Nothing found» (not «no data»): the reset brings every group back.
    await user.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(search).toHaveValue('');
    expect(headings().length).toBeGreaterThan(1);
  });

  it('shows the chord in force after a rebind', async () => {
    render(<ShortcutsDialog />);
    await openWindow();
    expect(row('Новый терминал')).toHaveTextContent('Ctrl+Shift+T');
    act(() => setCustomBindings({ newTerminal: 'Ctrl+Alt+N', closePane: 'none' }));
    expect(row('Новый терминал')).toHaveTextContent('Ctrl+Alt+N');
    expect(row('Новый терминал')).not.toHaveTextContent('Ctrl+Shift+T');
    // Unbound: no longer listed.
    expect(screen.queryByText('Закрыть панель', { selector: 'li > span' })).toBeNull();
  });

  it('closes with «Закрыть» or Esc and stays where it was', async () => {
    render(<ShortcutsDialog />);
    const user = userEvent.setup();
    await openWindow();
    await user.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openShortcuts());
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(useUi.getState().view).toBe('terminals');
    expect(useShortcuts.getState().revealHotkeys).toBe(false);
  });

  it('«Изменить сочетания…» opens the Settings window on Клавиши once this one is gone', async () => {
    const opened: { args: unknown; dialogOpen: boolean }[] = [];
    mockIPC((cmd, args) => {
      if (cmd === 'app_open_window')
        opened.push({ args, dialogOpen: screen.queryByRole('dialog') !== null });
      return null;
    });
    render(<ShortcutsDialog />);
    await openWindow();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Изменить сочетания…' }));
    await waitFor(() => expect(opened).toHaveLength(1));
    // Asked for after the window closed; the Settings window focuses the
    // first hotkeys row itself (it hears the `hotkeys` pane).
    expect(opened[0]).toEqual({
      args: { kind: 'settings', pane: 'hotkeys', dark: true },
      dialogOpen: false,
    });
    expect(useShortcuts.getState()).toMatchObject({
      open: false,
      editAfterClose: false,
      revealHotkeys: false,
    });
    expect(useUi.getState().view).toBe('terminals');
  });

  it('the Settings window takes the hotkeys reveal: its first row gets the focus', async () => {
    useShortcuts.setState({ revealHotkeys: true });
    render(<HotkeysSection value={{}} onChange={() => {}} />);
    const first = document.querySelector('#hotkeys [data-rebind]');
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(useShortcuts.getState().revealHotkeys).toBe(false);
  });
});
