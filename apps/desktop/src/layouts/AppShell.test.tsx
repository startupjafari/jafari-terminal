import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setOsForTesting } from '../app/platform';
import { useHistory } from '../features/connections/history';
import { useGroups } from '../stores/groups';
import { useLayout } from '../stores/layout';
import { useProfiles } from '../stores/profiles';
import { useTunnels } from '../stores/tunnels';
import { useUi } from '../stores/ui';
import { AppShell } from './AppShell';
import { resetWindowChromeForTesting, useWindowChrome } from './windowChrome';

vi.mock('@tauri-apps/api/menu', () => import('../test/nativeMenu'));

function seed() {
  localStorage.clear();
  mockIPC(() => []);
  useProfiles.setState({ profiles: [], loaded: true });
  useGroups.setState({ groups: [], loaded: true });
  useTunnels.setState({ tunnels: [], statuses: {} });
  useHistory.setState({ rows: [], loadedAt: 0 });
  useLayout.setState({
    layout: {
      tabs: [
        {
          id: 't1',
          kind: 'terminal',
          title: 'Один',
          color: null,
          pinned: false,
          root: { type: 'leaf', paneId: 'p1' },
          activePane: 'p1',
        },
      ],
      activeTab: 't1',
      panes: { p1: { id: 'p1', spec: { type: 'local', shellId: null }, sessionId: null } },
    },
    starting: {},
  });
  useUi.setState({ view: 'terminals' });
}

const shell = () =>
  render(
    <AppShell>
      <p>Содержимое</p>
    </AppShell>,
  );
const slot = (c: HTMLElement, name: string) =>
  c.querySelector<HTMLElement>(`[data-slot="${name}"]`);

describe('AppShell', () => {
  beforeEach(seed);
  afterEach(() => vi.restoreAllMocks());

  it('shows the sidebar: 220–320 px, remembered, a double click puts 240 back', () => {
    shell();
    const sidebar = screen.getByRole('complementary', { name: 'Боковая панель' });
    expect(within(sidebar).getByRole('tree', { name: 'Серверы и туннели' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('searchbox')).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent('Содержимое');

    const edge = within(sidebar).getByRole('separator', { name: 'Ширина боковой панели' });
    expect(edge).toHaveAttribute('aria-valuenow', '240');
    expect(edge).toHaveAttribute('aria-valuemin', '200');
    expect(edge).toHaveAttribute('aria-valuemax', '360');
    fireEvent.keyDown(edge, { key: 'ArrowRight' });
    expect(sidebar).toHaveStyle({ width: '256px' });
    expect(localStorage.getItem('jafari-terminal.sidebar.width')).toBe('256');
    fireEvent.keyDown(edge, { key: 'Home' });
    expect(edge).toHaveAttribute('aria-valuenow', '200');
    fireEvent.keyDown(edge, { key: 'End' });
    expect(edge).toHaveAttribute('aria-valuenow', '360');
    fireEvent.doubleClick(edge);
    expect(sidebar).toHaveStyle({ width: '240px' });
    expect(localStorage.getItem('jafari-terminal.sidebar.width')).toBe('240');
  });

  it('collapses to a rail and back, remembered (ТЗ §3)', () => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть боковую панель' }));
    const rail = screen.getByRole('complementary', { name: 'Боковая панель' });
    expect(rail).toHaveAttribute('data-collapsed');
    expect(within(rail).queryByRole('tree')).toBeNull();
    expect(localStorage.getItem('jafari-terminal.sidebar.collapsed')).toBe('1');
    // The content keeps going.
    expect(screen.getByRole('main')).toHaveTextContent('Содержимое');
    fireEvent.click(within(rail).getByRole('button', { name: 'Показать боковую панель' }));
    expect(
      within(screen.getByRole('complementary', { name: 'Боковая панель' })).getByRole('tree'),
    ).toBeInTheDocument();
    expect(localStorage.getItem('jafari-terminal.sidebar.collapsed')).toBe('0');
  });

  it('a stored width outside the range comes back inside it', () => {
    localStorage.setItem('jafari-terminal.sidebar.width', '400');
    shell();
    expect(screen.getByRole('complementary', { name: 'Боковая панель' })).toHaveStyle({
      width: '360px',
    });
  });

  it('two columns: the tab row, the content and the status bar in the main one', () => {
    const { container } = shell();
    const sidebar = screen.getByRole('complementary', { name: 'Боковая панель' });
    const column = slot(container, 'main-column')!;
    expect(sidebar.nextElementSibling).toBe(column);
    // The system title bar: the shell heads the main column with the tab row itself.
    const main = screen.getByRole('main');
    expect(main.parentElement).toBe(column);
    const tablist = within(column).getByRole('tablist');
    expect(main.contains(tablist)).toBe(false);
    expect(tablist.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Lines across the window: header ↔ tab row (--h-header), footer ↔ status bar (--h-status).
    expect(slot(container, 'sidebar-header')!.className).toContain('h-(--h-header)');
    const footer = slot(container, 'sidebar-footer')!;
    expect(footer.className).toContain('h-(--h-status)');
    // Its own: Настройки and the version at the bottom of the sidebar, no
    // connection needed — and no status bar without one.
    expect(sidebar.contains(footer)).toBe(true);
    expect(within(footer).getByRole('button', { name: 'Настройки' })).toBeInTheDocument();
    expect(screen.queryByRole('contentinfo', { name: 'Строка состояния' })).toBeNull();
    expect(container.querySelectorAll('[data-tauri-drag-region]')).toHaveLength(0);
  });
});

describe('AppShell with the integrated title bar (ADR-0019)', () => {
  beforeEach(() => {
    seed();
    resetWindowChromeForTesting({ chrome: 'integrated', live: true });
  });
  afterEach(() => {
    setOsForTesting(null);
    resetWindowChromeForTesting();
    vi.restoreAllMocks();
  });

  it('macOS: the traffic lights over the sidebar header, the tabs atop the main column', () => {
    setOsForTesting('macos');
    const { container } = shell();
    const header = slot(container, 'sidebar-header')!;
    const corner = slot(container, 'window-corner')!;
    expect(header.firstElementChild).toBe(corner);
    expect(corner.style.width).toBe('68px');
    expect(header).toHaveAttribute('data-tauri-drag-region', 'true');
    // macOS keeps its menus in the menu bar: no «≡», only the collapse button.
    expect(
      within(header)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Свернуть боковую панель']);
    const bar = slot(container, 'title-bar')!;
    expect(bar.parentElement).toBe(slot(container, 'main-column'));
    expect(bar.style.height).toBe('var(--h-header)');
    expect(bar.nextElementSibling).toBe(screen.getByRole('main'));
    expect(within(bar).getByRole('tablist')).toBeInTheDocument();
    // One tab row.
    expect(screen.getAllByRole('tablist')).toHaveLength(1);
  });

  it('Windows: the buttons at the row’s end; the sidebar header drags the window', () => {
    setOsForTesting('windows');
    useWindowChrome.setState({ controls: { start: [], end: ['minimize', 'maximize', 'close'] } });
    const { container } = shell();
    const bar = slot(container, 'title-bar')!;
    expect(
      within(bar)
        .getAllByRole('button')
        .slice(-3)
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Свернуть', 'Развернуть', 'Закрыть']);
    const header = slot(container, 'sidebar-header')!;
    expect(slot(container, 'window-corner')).toBeNull();
    expect(header).toHaveAttribute('data-tauri-drag-region', 'true');
    expect(within(header).getByText('Jafari Terminal')).toHaveAttribute(
      'data-tauri-drag-region',
      'true',
    );
    expect(within(header).getByRole('button', { name: 'Главное меню' })).not.toHaveAttribute(
      'data-tauri-drag-region',
    );
  });

  it('Linux: left-hand buttons in the corner widen the sidebar; a 1 px outline', () => {
    setOsForTesting('linux');
    useWindowChrome.setState({ controls: { start: ['close'], end: ['minimize'] } });
    const { container } = shell();
    const header = slot(container, 'sidebar-header')!;
    expect(
      within(header).getByRole('group', { name: 'Кнопки окна' }).querySelectorAll('button'),
    ).toHaveLength(1);
    const sidebar = screen.getByRole('complementary', { name: 'Боковая панель' });
    const edge = within(sidebar).getByRole('separator', { name: 'Ширина боковой панели' });
    expect(edge).toHaveAttribute('aria-valuemin', '236');
    expect(sidebar).toHaveStyle({ width: '240px' });
    expect(
      within(slot(container, 'title-bar')!)
        .getByRole('group', { name: 'Кнопки окна' })
        .querySelectorAll('button'),
    ).toHaveLength(1);
    expect(slot(container, 'window-outline')).not.toBeNull();
  });

  it('macOS in full screen: the lights are gone, so is their room', async () => {
    setOsForTesting('macos');
    mockWindows('main');
    mockIPC((cmd) => {
      if (cmd === 'plugin:window|is_fullscreen') return true;
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'app_window_chrome') return { chrome: 'integrated', live: false };
      return [];
    });
    const { container } = shell();
    expect(slot(container, 'window-corner')).not.toBeNull();
    await waitFor(() => expect(slot(container, 'window-corner')).toBeNull());
    expect(container.querySelectorAll('[data-tauri-drag-region]')).toHaveLength(0);
  });

  it('switches live: the system title bar puts the tab row at the top of the main column', () => {
    setOsForTesting('windows');
    const { container } = shell();
    expect(slot(container, 'title-bar')).not.toBeNull();
    act(() => resetWindowChromeForTesting({ chrome: 'native', live: true }));
    expect(slot(container, 'title-bar')).toBeNull();
    const column = slot(container, 'main-column')!;
    expect(column.firstElementChild!.contains(within(column).getByRole('tablist'))).toBe(true);
    expect(within(screen.getByRole('main')).queryByRole('tablist')).toBeNull();
    expect(container.querySelectorAll('[data-tauri-drag-region]')).toHaveLength(0);
  });
});
