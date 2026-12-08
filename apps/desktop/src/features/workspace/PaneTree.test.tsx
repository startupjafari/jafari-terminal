import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import { chooseMenuItem, menuLabels, resetMenus, shownMenus } from '../../test/nativeMenu';
import { getTerm, type TermHandle } from '../terminal/registry';
import type { LayoutState, Pane, TerminalTab } from './layout';
import { PaneTree, paneMenu } from './PaneTree';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

// A stand-in terminal: xterm needs a real canvas. Mounting adds the elements
// xterm would (`.xterm` with its helper textarea at the cursor).
vi.mock('../terminal/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal/registry')>()),
  getTerm: vi.fn(),
  mountTerm: (_h: unknown, container: HTMLElement) => {
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const input = document.createElement('textarea');
    input.className = 'xterm-helper-textarea';
    xterm.appendChild(input);
    container.appendChild(xterm);
  },
  unmountTerm: () => {},
}));

function fakeTerm(opts: { selection?: boolean; mouse?: boolean } = {}) {
  const term = {
    hasSelection: () => !!opts.selection,
    getSelection: () => (opts.selection ? 'text' : ''),
    selectAll: vi.fn(),
    clear: vi.fn(),
    focus: vi.fn(),
    modes: { mouseTrackingMode: opts.mouse ? 'vt200' : 'none' },
  };
  const search = {
    onDidChangeResults: () => ({ dispose: () => {} }),
    clearDecorations: () => {},
    findNext: () => false,
    findPrevious: () => false,
  };
  const handle = { sessionId: 's1', term, search, fit: () => null } as unknown as TermHandle;
  vi.mocked(getTerm).mockImplementation((id) => (id === 's1' ? handle : undefined));
  return term;
}

const session = (state: SessionInfo['state']): SessionInfo => ({
  id: 's1',
  kind: { type: 'local', shellId: 'bash', shellName: 'Bash' },
  title: 'bash',
  state,
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
});

function setLayout(pane: Pane): TerminalTab {
  const tab: TerminalTab = {
    id: 't1',
    kind: 'terminal',
    title: null,
    color: null,
    pinned: false,
    root: { type: 'leaf', paneId: pane.id },
    activePane: pane.id,
  };
  const layout: LayoutState = { tabs: [tab], activeTab: 't1', panes: { [pane.id]: pane } };
  useLayout.setState({ layout, starting: {} });
  return tab;
}

const SPLIT_CLOSE = ['Разделить вправо', 'Разделить вниз', 'Закрыть панель'];

describe('terminal pane context menu', () => {
  beforeEach(() => {
    resetMenus();
    vi.mocked(getTerm).mockReset();
    mockIPC(() => null);
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    useUi.setState({ search: null, view: 'terminals' });
  });

  it('Copy is disabled without a selection, Paste while disconnected', () => {
    setLayout({ id: 'p1', spec: { type: 'local', shellId: null }, sessionId: 's1' });
    useSessions.setState({ sessions: { s1: session('connected') } });
    fakeTerm();
    const describe = () =>
      paneMenu('p1').map((i) =>
        !i
          ? ''
          : i === 'separator'
            ? '---'
            : 'action' in i && i.enabled === false
              ? `${i.label} (off)`
              : i.label,
      );
    expect(describe()).toEqual([
      'Копировать (off)',
      'Вставить',
      'Выделить всё',
      '---',
      'Найти…',
      'Очистить',
      '---',
      // «Файлы сервера рядом» is for SSH panes only.
      '',
      ...SPLIT_CLOSE,
    ]);
    fakeTerm({ selection: true });
    useSessions.setState({ sessions: { s1: session('disconnected') } });
    expect(describe().slice(0, 2)).toEqual(['Копировать', 'Вставить (off)']);
  });

  it('a pane without a session offers to start it', () => {
    setLayout({ id: 'p2', spec: { type: 'ssh', profileId: 'x' }, sessionId: null });
    const labels = () => paneMenu('p2').map((i) => (i && i !== 'separator' ? i.label : i));
    expect(labels()).toEqual(['Подключить', 'separator', ...SPLIT_CLOSE]);
    useLayout.setState({ starting: { p2: true } });
    expect(labels()).toEqual([false, 'separator', ...SPLIT_CLOSE]);
  });

  it('right click opens it on the terminal; the commands act on this terminal', async () => {
    const tab = setLayout({ id: 'p1', spec: { type: 'local', shellId: null }, sessionId: 's1' });
    useSessions.setState({ sessions: { s1: session('connected') } });
    const term = fakeTerm();
    const { container } = render(<PaneTree tab={tab} />);
    const input = container.querySelector('.xterm-helper-textarea')!;
    fireEvent.contextMenu(input);
    await waitFor(() => expect(menuLabels()[0]).toBe('Копировать (off)'));
    chooseMenuItem('Выделить всё');
    chooseMenuItem('Очистить');
    chooseMenuItem('Найти…');
    await waitFor(() => expect(useUi.getState().search).toBe('s1'));
    expect(term.selectAll).toHaveBeenCalled();
    expect(term.clear).toHaveBeenCalled();
  });

  it('with mouse reporting the right click belongs to the program; Shift+right click still opens', async () => {
    const tab = setLayout({ id: 'p1', spec: { type: 'local', shellId: null }, sessionId: 's1' });
    useSessions.setState({ sessions: { s1: session('connected') } });
    fakeTerm({ mouse: true });
    const { container } = render(<PaneTree tab={tab} />);
    const input = container.querySelector('.xterm-helper-textarea')!;
    fireEvent.contextMenu(input);
    await new Promise((r) => setTimeout(r, 0));
    expect(shownMenus).toHaveLength(0);
    fireEvent.contextMenu(input, { shiftKey: true });
    await waitFor(() => expect(shownMenus).toHaveLength(1));
  });

  it('Shift+F10 opens it before xterm can turn the key into input', async () => {
    const tab = setLayout({ id: 'p1', spec: { type: 'local', shellId: null }, sessionId: 's1' });
    useSessions.setState({ sessions: { s1: session('connected') } });
    fakeTerm();
    const { container } = render(<PaneTree tab={tab} />);
    const input = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!;
    const xtermSaw = vi.fn();
    input.addEventListener('keydown', xtermSaw);
    fireEvent.keyDown(input, { key: 'F10', shiftKey: true });
    await waitFor(() => expect(shownMenus).toHaveLength(1));
    expect(xtermSaw).not.toHaveBeenCalled();
    // The WebView's own contextmenu that follows the key does not open a second menu.
    fireEvent.contextMenu(input);
    await new Promise((r) => setTimeout(r, 0));
    expect(shownMenus).toHaveLength(1);
    // Other keys still reach the terminal.
    fireEvent.keyDown(input, { key: 'a' });
    expect(xtermSaw).toHaveBeenCalledTimes(1);
  });

  it('the start screen of an empty pane has the menu too', async () => {
    const tab = setLayout({ id: 'p3', spec: { type: 'local', shellId: null }, sessionId: null });
    render(<PaneTree tab={tab} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Запустить' }));
    await waitFor(() => expect(menuLabels()).toEqual(['Запустить', '---', ...SPLIT_CLOSE]));
  });
});

describe('pane splitter and actions', () => {
  beforeEach(() => {
    vi.mocked(getTerm).mockReset();
    mockIPC(() => null);
    useSessions.setState({ sessions: {}, remoteTitles: {} });
    useUi.setState({ search: null, view: 'terminals' });
  });

  it('the splitter moves with the keys and evens out on Enter', () => {
    const pane = (id: string): Pane =>
      ({ id, spec: { type: 'local', shellId: null }, sessionId: null }) as Pane;
    const tab: TerminalTab = {
      id: 't1',
      kind: 'terminal',
      title: null,
      color: null,
      pinned: false,
      root: {
        type: 'split',
        direction: 'row',
        sizes: [0.5, 0.5],
        children: [
          { type: 'leaf', paneId: 'a' },
          { type: 'leaf', paneId: 'b' },
        ],
      },
      activePane: 'a',
    } as TerminalTab;
    useLayout.setState({
      layout: { tabs: [tab], activeTab: 't1', panes: { a: pane('a'), b: pane('b') } },
      starting: {},
    });
    const sizes = () => {
      const root = (useLayout.getState().layout.tabs[0] as TerminalTab).root;
      return root.type === 'split' ? root.sizes : [];
    };
    const { rerender } = render(<PaneTree tab={tab} />);
    const sep = () => screen.getByRole('separator', { name: 'Граница панелей' });
    expect(sep()).toHaveAttribute('aria-valuenow', '50');
    fireEvent.keyDown(sep(), { key: 'ArrowRight', shiftKey: true });
    expect(sizes()[0]).toBeCloseTo(0.58);
    fireEvent.keyDown(sep(), { key: 'Home' });
    expect(sizes()[0]).toBeCloseTo(0.1);
    rerender(<PaneTree tab={useLayout.getState().layout.tabs[0] as TerminalTab} />);
    fireEvent.keyDown(sep(), { key: 'Enter' });
    expect(sizes()).toEqual([0.5, 0.5]);
  });

  it('a running pane has its compact actions; the menu button opens the pane menu', async () => {
    resetMenus();
    fakeTerm();
    useSessions.setState({ sessions: { s1: session('connected') } });
    const tab = setLayout({ id: 'p1', spec: { type: 'local', shellId: null }, sessionId: 's1' });
    render(<PaneTree tab={tab} />);
    const bar = screen.getByRole('toolbar', { name: 'Действия панели терминала' });
    fireEvent.click(within(bar).getByRole('button', { name: 'Меню панели' }));
    await waitFor(() => expect(menuLabels()[0]).toBe('Копировать (off)'));
    fireEvent.click(within(bar).getByRole('button', { name: 'Найти в выводе' }));
    await waitFor(() => expect(useUi.getState().search).toBe('s1'));
  });
});
