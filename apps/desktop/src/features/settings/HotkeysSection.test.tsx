import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setOsForTesting } from '../../app/platform';
import { useShortcuts } from '../shortcuts/store';
import { HotkeysSection } from './HotkeysSection';

function Harness({ onSave }: { onSave: (v: Record<string, string>) => void }) {
  const [v, setV] = useState<Record<string, string>>({});
  return (
    <HotkeysSection
      value={v}
      onChange={(n) => {
        setV(n);
        onSave(n);
      }}
    />
  );
}

afterEach(() => setOsForTesting(null));

describe('hotkeys settings', () => {
  it('rebinds an action, refuses conflicts and shell keys, resets', async () => {
    const saved: Record<string, string>[] = [];
    render(<Harness onSave={(v) => saved.push(v)} />);
    const row = screen.getByRole('listitem', { name: 'Новый терминал' });
    expect(row).toHaveTextContent('Ctrl+Shift+T');
    const user = userEvent.setup();
    await user.click(within(row).getByRole('button', { name: 'Изменить' }));
    const capture = within(row).getByLabelText('Новое сочетание для «Новый терминал»');
    // Ctrl+K belongs to the shell.
    fireEvent.keyDown(capture, { code: 'KeyK', key: 'k', ctrlKey: true });
    expect(within(row).getByRole('alert')).toHaveTextContent('Ctrl+K');
    // Taken by "Закрыть панель".
    fireEvent.keyDown(capture, { code: 'KeyW', key: 'W', ctrlKey: true, shiftKey: true });
    expect(within(row).getByRole('alert')).toHaveTextContent('Закрыть панель');
    fireEvent.keyDown(capture, { code: 'KeyN', key: 'n', ctrlKey: true, altKey: true });
    expect(saved.at(-1)).toEqual({ newTerminal: 'Ctrl+Alt+N' });
    expect(row).toHaveTextContent('Ctrl+Alt+N');
    await user.click(
      within(row).getByRole('button', { name: 'Вернуть по умолчанию: Новый терминал' }),
    );
    expect(saved.at(-1)).toEqual({});
    await user.click(
      within(row).getByRole('button', { name: 'Убрать сочетание: Новый терминал' }),
    );
    expect(saved.at(-1)).toEqual({ newTerminal: 'none' });
    expect(row).toHaveTextContent('не назначено');
  });

  it('on macOS shows ⌘ chords and takes ⌘ when capturing', async () => {
    setOsForTesting('macos');
    const saved: Record<string, string>[] = [];
    render(<Harness onSave={(v) => saved.push(v)} />);
    const row = screen.getByRole('listitem', { name: 'Новый терминал' });
    expect(row).toHaveTextContent('⌘T');
    // Ctrl+Tab stays next to ⇧⌘].
    const next = screen.getByRole('listitem', { name: 'Следующая вкладка' });
    expect(next).toHaveTextContent('⇧⌘]');
    expect(next).toHaveTextContent('⌃⇥');
    const user = userEvent.setup();
    await user.click(within(row).getByRole('button', { name: 'Изменить' }));
    const capture = within(row).getByLabelText('Новое сочетание для «Новый терминал»');
    // ⌃K still belongs to the shell.
    fireEvent.keyDown(capture, { code: 'KeyK', key: 'k', ctrlKey: true });
    expect(within(row).getByRole('alert')).toHaveTextContent('⌃K');
    // macOS keeps ⌘Q.
    fireEvent.keyDown(capture, { code: 'KeyQ', key: 'q', metaKey: true });
    expect(within(row).getByRole('alert')).toHaveTextContent('macOS');
    // Taken by "Закрыть панель".
    fireEvent.keyDown(capture, { code: 'KeyW', key: 'w', metaKey: true });
    expect(within(row).getByRole('alert')).toHaveTextContent('⌘W уже занято: «Закрыть панель»');
    fireEvent.keyDown(capture, { code: 'KeyN', key: 'n', metaKey: true, shiftKey: true });
    expect(saved.at(-1)).toEqual({ newTerminal: 'Shift+Meta+N' });
    expect(row).toHaveTextContent('⇧⌘N');
  });

  it('comes into view with its first row focused when asked, once', () => {
    const scrolled: Element[] = [];
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
    ) {
      scrolled.push(this);
    });
    try {
      // Asked before the section exists (Settings still loading).
      useShortcuts.setState({ revealHotkeys: true });
      const { container } = render(<HotkeysSection value={{}} onChange={() => {}} />);
      const anchor = container.querySelector('#hotkeys');
      expect(anchor).toHaveAttribute('data-section', 'hotkeys');
      expect(scrolled).toEqual([anchor]);
      expect(document.activeElement).toBe(container.querySelector('[data-rebind]'));
      expect(useShortcuts.getState().revealHotkeys).toBe(false);
      // Asked again while on screen.
      (document.activeElement as HTMLElement).blur();
      act(() => useShortcuts.setState({ revealHotkeys: true }));
      expect(scrolled).toEqual([anchor, anchor]);
      expect(document.activeElement).toBe(container.querySelector('[data-rebind]'));
    } finally {
      scroll.mockRestore();
    }
  });

  it("takes an action's own default back (Ctrl+W, Ctrl+H) though new Ctrl+letter chords are refused", async () => {
    setOsForTesting('linux');
    const saved: Record<string, string>[] = [];
    render(<Harness onSave={(v) => saved.push(v)} />);
    const row = screen.getByRole('listitem', { name: 'Закрыть вкладку' });
    expect(row).toHaveTextContent('Ctrl+W');
    const user = userEvent.setup();
    // Moved off Ctrl+W (the key goes back to the shell)…
    await user.click(within(row).getByRole('button', { name: 'Изменить' }));
    let capture = within(row).getByLabelText('Новое сочетание для «Закрыть вкладку»');
    fireEvent.keyDown(capture, { code: 'KeyW', key: 'W', ctrlKey: true, altKey: true });
    expect(saved.at(-1)).toEqual({ closeTab: 'Ctrl+Alt+W' });
    // The row's button takes the focus back on the next frame.
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    // …and pressed again: its default, no «Нужен Ctrl+Shift…».
    await user.click(within(row).getByRole('button', { name: 'Изменить' }));
    capture = within(row).getByLabelText('Новое сочетание для «Закрыть вкладку»');
    fireEvent.keyDown(capture, { code: 'KeyW', key: 'w', ctrlKey: true });
    expect(within(row).queryByRole('alert')).toBeNull();
    expect(saved.at(-1)).toEqual({});
    expect(row).toHaveTextContent('Ctrl+W');

    // Another action cannot take a Ctrl+letter; Esc cancels and clears the message.
    const home = screen.getByRole('listitem', { name: 'Домой' });
    expect(home).toHaveTextContent('Ctrl+H');
    expect(home).toHaveTextContent('Ctrl+1');
    const term = screen.getByRole('listitem', { name: 'Новый терминал' });
    await user.click(within(term).getByRole('button', { name: 'Изменить' }));
    capture = within(term).getByLabelText('Новое сочетание для «Новый терминал»');
    fireEvent.keyDown(capture, { code: 'KeyH', key: 'h', ctrlKey: true });
    expect(within(term).getByRole('alert')).toHaveTextContent('Ctrl+H');
    fireEvent.keyDown(capture, { code: 'Escape', key: 'Escape' });
    expect(within(term).queryByRole('alert')).toBeNull();
    expect(within(term).queryByLabelText('Новое сочетание для «Новый терминал»')).toBeNull();
  });

  it('ignores a binding saved on another OS', () => {
    setOsForTesting('linux');
    render(<HotkeysSection value={{ newTerminal: 'Meta+N' }} onChange={() => {}} />);
    const row = screen.getByRole('listitem', { name: 'Новый терминал' });
    expect(row).toHaveTextContent('Ctrl+Shift+T');
    expect(
      within(row).getByRole('button', { name: 'Вернуть по умолчанию: Новый терминал' }),
    ).toBeDisabled();
  });

  it('filters by name, keys and category; marks chords two actions share', async () => {
    setOsForTesting('linux');
    // «Новый терминал» saved on «Закрыть панель»'s chord (an old or hand-edited config).
    render(<HotkeysSection value={{ newTerminal: 'Ctrl+Shift+W' }} onChange={() => {}} />);
    const user = userEvent.setup();
    expect(screen.getByText(/срабатывает только первое/)).toBeInTheDocument();
    const term = screen.getByRole('listitem', { name: 'Новый терминал' });
    expect(term).toHaveTextContent('Конфликт: «Закрыть панель»');
    expect(screen.getByRole('listitem', { name: 'Закрыть панель' })).toHaveTextContent(
      'Конфликт: «Новый терминал»',
    );
    const search = screen.getByRole('searchbox', { name: 'Найти действие или клавиши' });
    await user.type(search, 'новый терм');
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual([
      'Новый терминал',
    ]);
    // By the keys as shown.
    await user.clear(search);
    await user.type(search, 'ctrl+shift+w');
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['Новый терминал', 'Закрыть панель']),
    );
    await user.clear(search);
    await user.type(search, 'qqqzzz');
    expect(screen.getByText('Ничего не найдено')).toBeInTheDocument();
  });
});
