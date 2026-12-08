import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TAB_DRAG_TYPE } from '../app/windows';
import { TabBar } from '../features/workspace/TabBar';
import type { LayoutState, TerminalTab } from '../features/workspace/layout';
import { useLayout } from '../stores/layout';
import { useSessions } from '../stores/sessions';
import { useUi } from '../stores/ui';
import { TooltipProvider } from '../shared/ui/tooltip';
import { menuLabels, resetMenus, shownMenus } from '../test/nativeMenu';
import { TitleBar, WindowCorner } from './TitleBar';
import {
  DEFAULT_CONTROLS,
  resetWindowChromeForTesting,
  titleBarPlan,
  type WindowFrame,
} from './windowChrome';

vi.mock('@tauri-apps/api/menu', () => import('../test/nativeMenu'));

const tab = (id: string): TerminalTab => ({
  id,
  kind: 'terminal',
  title: id.toUpperCase(),
  color: null,
  pinned: false,
  root: { type: 'leaf', paneId: `p${id}` },
  activePane: `p${id}`,
});

const FRAME: WindowFrame = { maximized: false, fullscreen: false, focused: true };

/**
 * Tauri's own rule (tauri 2.13 `src/window/scripts/drag.js`): walking up from
 * the pressed element, a clickable element without the attribute stops the
 * drag; a bare/"true" attribute drags only when it is the pressed element.
 */
function wouldDrag(target: Element): boolean {
  const clickable = (el: Element) =>
    ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY'].includes(el.tagName) ||
    (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') ||
    ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option'].includes(
      el.getAttribute('role') ?? '',
    );
  for (let el: Element | null = target; el; el = el.parentElement) {
    const attr = el.getAttribute('data-tauri-drag-region');
    if (clickable(el) && attr === null) return false;
    if (attr === null) continue;
    if (attr === 'false') return false;
    if (attr === 'deep') return true;
    return el === target;
  }
  return false;
}

function setup(os: 'windows' | 'linux' | 'macos', frame: WindowFrame = FRAME) {
  const layout: LayoutState = {
    tabs: [tab('a'), tab('b')],
    activeTab: 'b',
    panes: {
      pa: { id: 'pa', spec: { type: 'local', shellId: null }, sessionId: null },
      pb: { id: 'pb', spec: { type: 'local', shellId: null }, sessionId: null },
    },
  };
  useLayout.setState({ layout, starting: {} });
  const plan = titleBarPlan({
    os,
    integrated: true,
    frame,
    controls: DEFAULT_CONTROLS[os],
  });
  const view = render(
    <TitleBar os={os} plan={plan} frame={frame}>
      <TabBar place="titlebar" />
    </TitleBar>,
    // AppShell mounts the one TooltipProvider; the tabs' tooltips need it.
    { wrapper: TooltipProvider },
  );
  const bar = view.container.querySelector<HTMLElement>('[data-slot="title-bar"]')!;
  return { ...view, bar, plan };
}

describe('integrated title bar', () => {
  beforeEach(() => {
    resetMenus();
    resetWindowChromeForTesting({ chrome: 'integrated', live: true });
    useUi.setState({ view: 'terminals' });
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    mockWindows('main');
    mockIPC((cmd) => (cmd === 'shells_list' || cmd === 'workspaces_list' ? [] : null));
  });
  afterEach(() => resetWindowChromeForTesting());

  it('the empty parts of the tab row drag the window; tabs and buttons never do', () => {
    const { bar } = setup('windows');
    const tablist = screen.getByRole('tablist', { name: 'Вкладки' });
    expect(bar).toHaveAttribute('data-tauri-drag-region', 'true');
    expect(tablist).toHaveAttribute('data-tauri-drag-region', 'true');
    expect(wouldDrag(bar)).toBe(true);
    expect(wouldDrag(tablist)).toBe(true);
    // The space kept free before the window buttons.
    const spacer = bar.querySelector('[aria-hidden].w-10')!;
    expect(wouldDrag(spacer)).toBe(true);
    // Домой (ADR-0020) first, then the session tabs.
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual(['Домой', 'A', 'B']);
    for (const t of tabs) {
      expect(t).not.toHaveAttribute('data-tauri-drag-region');
      expect(wouldDrag(t)).toBe(false);
      // Домой is only an icon; a session tab's title text belongs to the tab.
      if (t.getAttribute('aria-label') === 'Домой') continue;
      expect(wouldDrag(within(t).getByText(t.getAttribute('aria-label')!))).toBe(false);
    }
    for (const b of within(bar).getAllByRole('button')) expect(wouldDrag(b)).toBe(false);
    // Windows: the three buttons at the end, after the tabs.
    const group = within(bar).getByRole('group', { name: 'Кнопки окна' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Свернуть', 'Развернуть', 'Закрыть']);
    expect(bar.lastElementChild).toBe(group);
    expect(bar.style.height).toBe('var(--h-header)');
  });

  it('right click on empty title space opens the window menu (Windows, Linux)', async () => {
    const { bar } = setup('windows', { ...FRAME, maximized: true });
    fireEvent.contextMenu(screen.getByRole('tablist'));
    await waitFor(() =>
      expect(menuLabels()).toEqual(['Свернуть', 'Восстановить', '---', 'Закрыть']),
    );
    // A tab keeps its own menu.
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'A' }));
    await waitFor(() => expect(menuLabels()[0]).toBe('Переименовать'));
    // Not over a button.
    const before = shownMenus.length;
    fireEvent.contextMenu(within(bar).getByRole('button', { name: 'Закрыть' }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(shownMenus.length).toBe(before);
  });

  it('macOS: the row beside the sidebar, no buttons or menu of ours', async () => {
    const { bar } = setup('macos');
    expect(bar.style.height).toBe('var(--h-header)');
    expect(within(bar).queryByRole('group', { name: 'Кнопки окна' })).toBeNull();
    fireEvent.contextMenu(screen.getByRole('tablist'));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(shownMenus).toHaveLength(0);
  });

  it('full screen: no window buttons, nothing drags', () => {
    const { bar } = setup('windows', { ...FRAME, fullscreen: true });
    expect(bar.querySelectorAll('[data-tauri-drag-region]')).toHaveLength(0);
    expect(within(bar).queryByRole('group', { name: 'Кнопки окна' })).toBeNull();
    // Домой and the two session tabs.
    expect(screen.getAllByRole('tab')).toHaveLength(3);
  });

  it('a tab still drags out to another window and reorders', () => {
    setup('linux');
    const setData = vi.fn();
    fireEvent.dragStart(screen.getByRole('tab', { name: 'A' }), {
      dataTransfer: { setData, effectAllowed: '' },
    });
    expect(setData).toHaveBeenCalledWith(TAB_DRAG_TYPE, expect.any(String));
    const over = new MouseEvent('dragover', { bubbles: true, cancelable: true });
    fireEvent(screen.getByRole('tab', { name: 'B' }), over);
    expect(over.defaultPrevented).toBe(true);
    fireEvent.drop(screen.getByRole('tab', { name: 'B' }));
    expect(useLayout.getState().layout.tabs.map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('the tabs stay in the title row in other views: none selected there, a click shows it', () => {
    setup('linux');
    expect(screen.getByRole('tab', { name: 'B' })).toHaveAttribute('aria-selected', 'true');
    act(() => useUi.getState().setView('servers'));
    for (const t of screen.getAllByRole('tab')) expect(t).toHaveAttribute('aria-selected', 'false');
    // The active tab is still the one Tab reaches.
    expect(screen.getByRole('tab', { name: 'B' })).toHaveAttribute('tabindex', '0');
    fireEvent.click(screen.getByRole('tab', { name: 'A' }));
    expect(useUi.getState().view).toBe('terminals');
    expect(useLayout.getState().layout.activeTab).toBe('a');
    expect(screen.getByRole('tab', { name: 'A' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('where the tab row renders', () => {
  beforeEach(() => {
    useLayout.setState({
      layout: {
        tabs: [tab('a')],
        activeTab: 'a',
        panes: { pa: { id: 'pa', spec: { type: 'local', shellId: null }, sessionId: null } },
      },
      starting: {},
    });
    mockIPC(() => []);
  });
  afterEach(() => resetWindowChromeForTesting());

  it('in the terminals view with the system title bar, in the title row with ours', () => {
    resetWindowChromeForTesting({ chrome: 'native', live: true });
    const { rerender } = render(
      <>
        <div data-testid="view">
          <TabBar />
        </div>
        <div data-testid="titlebar">
          <TabBar place="titlebar" />
        </div>
      </>,
      { wrapper: TooltipProvider },
    );
    expect(within(screen.getByTestId('view')).getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByTestId('titlebar')).toBeEmptyDOMElement();
    // The tab row is the plain bar of the view: no drag regions.
    expect(document.querySelectorAll('[data-tauri-drag-region]')).toHaveLength(0);

    act(() => resetWindowChromeForTesting({ chrome: 'integrated', live: true }));
    rerender(
      <>
        <div data-testid="view">
          <TabBar />
        </div>
        <div data-testid="titlebar">
          <TabBar place="titlebar" />
        </div>
      </>,
    );
    expect(screen.getByTestId('view')).toBeEmptyDOMElement();
    expect(within(screen.getByTestId('titlebar')).getByRole('tablist')).toBeInTheDocument();
  });
});

describe('window corner', () => {
  it('macOS: empty, draggable room under the traffic lights', () => {
    const { container } = render(
      <WindowCorner os="macos" corner={{ inset: 68, controls: [] }} drag frame={FRAME} />,
    );
    const room = container.querySelector<HTMLElement>('[data-slot="window-corner"]')!;
    expect(room.style.width).toBe('68px');
    expect(room).toHaveAttribute('data-tauri-drag-region', 'true');
    expect(wouldDrag(room)).toBe(true);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('Linux: the buttons the desktop puts on the left', () => {
    const { container } = render(
      <WindowCorner
        os="linux"
        corner={{ inset: 0, controls: ['close', 'minimize'] }}
        drag
        frame={FRAME}
      />,
    );
    expect(container.querySelector('[data-slot="window-corner"]')).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Закрыть',
      'Свернуть',
    ]);
  });
});
