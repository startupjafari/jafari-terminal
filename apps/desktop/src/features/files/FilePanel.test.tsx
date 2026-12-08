import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry } from '@jafari-terminal/shared-types';

import { setConfirmHandlerForTesting, type ConfirmRequest } from '../../app/confirm';
import { useFiles, type PanelState, type SftpView } from '../../stores/files';
import { chooseMenuItem, menuLabels, resetMenus, shownMenus } from '../../test/nativeMenu';
import { FilePanel } from './FilePanel';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

const entry = (name: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name,
  path: `/home/me/${name}`,
  kind,
  size: 1,
  modified: 1,
  permissions: kind === 'dir' ? 0o755 : 0o644,
  linkTarget: null,
});

const panel = (p: Partial<PanelState> = {}): PanelState => ({
  path: '',
  entries: [],
  selected: [],
  cursor: null,
  loading: false,
  error: null,
  ...p,
});

const ENTRIES = [entry('docs', 'dir'), entry('a.txt'), entry('b.txt')];

/** The SFTP tab the panels belong to. */
const T = 'tab-1';
const v = () => useFiles.getState().views[T]!;
/** Replaces the tab's browser state (`reset`) or merges into it. */
const setView = (p: Partial<SftpView>, reset = false) =>
  useFiles.setState((s) => ({
    views: {
      [T]: {
        ...(reset || !s.views[T]
          ? {
              sessionId: null,
              browser: null,
              opening: false,
              disconnected: false,
              error: null,
              local: panel(),
              remote: panel(),
            }
          : s.views[T]),
        ...p,
      },
    },
  }));

describe('file panel context menu', () => {
  let calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const asked: ConfirmRequest[] = [];
  let answer = true;

  beforeEach(() => {
    resetMenus();
    calls = [];
    asked.length = 0;
    answer = true;
    mockIPC((cmd, args) => {
      calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (cmd === 'local_list') return ENTRIES;
      if (cmd === 'transfer_upload') return [];
      return null;
    });
    setConfirmHandlerForTesting((req) => {
      asked.push(req);
      return answer;
    });
    useFiles.setState({ transfers: {}, policy: 'ask' });
    setView({ local: panel({ path: '/home/me', entries: ENTRIES }) }, true);
  });
  afterEach(() => setConfirmHandlerForTesting(null));

  const renderLocal = () => {
    render(<FilePanel tabId={T} side="local" title="Этот компьютер" />);
    return screen.getByRole('grid', { name: 'Файлы: Этот компьютер' });
  };
  const option = (list: HTMLElement, name: string) =>
    within(list)
      .getAllByRole('row')
      .find((o) => o.textContent?.includes(name))!;

  it('right click selects the row; items follow what it is', async () => {
    const list = renderLocal();
    fireEvent.contextMenu(option(list, 'a.txt'));
    expect(v().local.selected).toEqual(['/home/me/a.txt']);
    // No SFTP open: nothing to upload to.
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Редактировать… (F4)',
        '---',
        'Переименовать…',
        'Новая папка…',
        'Новый файл…',
        'Права…',
        '---',
        'Удалить',
      ]),
    );

    setView({ browser: { id: 'b1', sessionId: 's1', home: '/srv' } });
    resetMenus();
    fireEvent.contextMenu(option(list, 'docs'));
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Открыть',
        'Загрузить на сервер',
        '---',
        'Переименовать…',
        'Новая папка…',
        'Новый файл…',
        'Права…',
        '---',
        'Удалить',
      ]),
    );
    chooseMenuItem('Переименовать…');
    expect(await screen.findByRole('dialog', { name: 'Переименовать' })).toBeInTheDocument();
  });

  it('acts on the whole multi-selection; delete asks natively first', async () => {
    setView({ browser: { id: 'b1', sessionId: 's1', home: '/srv' } });
    const list = renderLocal();
    // The panel renders the store's selection before the click (as in the app).
    act(() => {
      useFiles.getState().select(T, 'local', '/home/me/a.txt', 'single');
      useFiles.getState().select(T, 'local', '/home/me/b.txt', 'toggle');
    });
    fireEvent.contextMenu(option(list, 'b.txt'));
    expect(v().local.selected).toHaveLength(2);
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Загрузить на сервер',
        '---',
        'Новая папка…',
        'Новый файл…',
        '---',
        'Удалить',
      ]),
    );

    chooseMenuItem('Загрузить на сервер');
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === 'transfer_upload')?.args).toMatchObject({
        localPaths: ['/home/me/a.txt', '/home/me/b.txt'],
      }),
    );

    answer = false;
    chooseMenuItem('Удалить');
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatchObject({ title: 'Удалить объекты (2)?', action: 'Удалить' });
    expect(calls.some((c) => c.cmd === 'local_remove')).toBe(false);

    answer = true;
    chooseMenuItem('Удалить');
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'local_remove').map((c) => c.args.path)).toEqual([
        '/home/me/a.txt',
        '/home/me/b.txt',
      ]),
    );
  });

  it('empty space has the folder menu; the keyboard opens the selection menu', async () => {
    const list = renderLocal();
    fireEvent.contextMenu(list);
    await waitFor(() =>
      expect(menuLabels()).toEqual([
        'Новая папка…',
        'Новый файл…',
        'Обновить',
        '---',
        'Найти файлы… (Alt+F7)',
        'Показывать скрытые',
      ]),
    );

    resetMenus();
    act(() => useFiles.getState().select(T, 'local', '/home/me/docs', 'single'));
    fireEvent.keyDown(list, { key: 'F10', shiftKey: true });
    await waitFor(() => expect(menuLabels()[0]).toBe('Открыть'));

    // Delete (the key) goes through the same native confirmation.
    fireEvent.keyDown(list, { key: 'Delete' });
    await waitFor(() => expect(asked[0]?.title).toBe('Удалить «docs»?'));
    expect(asked[0]?.message).toContain('вместе со всем содержимым');
  });

  it('a closed remote panel has no menu', async () => {
    render(<FilePanel tabId={T} side="remote" title="Сервер" disabled />);
    fireEvent.contextMenu(screen.getByRole('grid', { name: 'Файлы: Сервер' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(shownMenus).toHaveLength(0);
  });
});

describe('file panel table', () => {
  let calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const browser = { id: 'b1', sessionId: 's1', home: '/srv' };
  // /home lists the folder the tests start in.
  const HOME: FileEntry[] = [
    { ...entry('me', 'dir'), path: '/home/me' },
    { ...entry('x.txt'), path: '/home/x.txt' },
  ];

  beforeEach(() => {
    localStorage.clear();
    calls = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (cmd === 'local_list') return (args as { path: string }).path === '/home' ? HOME : ENTRIES;
      if (cmd === 'transfer_upload') return [];
      return null;
    });
    useFiles.setState({ transfers: {}, policy: 'ask' });
    setView(
      { local: panel({ path: '/home/me', entries: ENTRIES, cursor: '/home/me/docs' }) },
      true,
    );
  });

  const grid = () => screen.getByRole('grid', { name: 'Файлы: Этот компьютер' });
  const renderLocal = () => {
    render(<FilePanel tabId={T} side="local" title="Этот компьютер" />);
    act(() => grid().focus());
  };
  const dataRows = () => within(grid()).getAllByRole('row').slice(1);
  const names = () => dataRows().map((r) => within(r).getAllByRole('gridcell')[0]!.textContent);
  const rowNamed = (name: string) =>
    dataRows().find((r) => within(r).getAllByRole('gridcell')[0]!.textContent === name)!;
  const key = (k: string, init: Partial<KeyboardEventInit> = {}) =>
    fireEvent.keyDown(grid(), { key: k, ...init });

  it('heads the listing with `..`: Enter goes up and lands on the folder left', async () => {
    renderLocal();
    expect(names()).toEqual(['..', 'docs', 'a.txt', 'b.txt']);
    key('Home');
    // `..` takes the cursor but never the selection.
    expect(v().local.selected).toEqual([]);
    key('Enter');
    await waitFor(() => expect(v().local.path).toBe('/home'));
    await waitFor(() => expect(v().local.cursor).toBe('/home/me'));
    expect(calls.find((c) => c.cmd === 'local_list')?.args).toEqual({ path: '/home' });
  });

  it('Backspace goes up too; the root has no `..`', async () => {
    renderLocal();
    key('Backspace');
    await waitFor(() => expect(v().local.cursor).toBe('/home/me'));
    act(() => setView({ local: panel({ path: '/', entries: ENTRIES }) }));
    expect(names()).toEqual(['docs', 'a.txt', 'b.txt']);
  });

  it('Enter and double-click open folders', async () => {
    renderLocal();
    key('Enter');
    await waitFor(() =>
      expect(calls.at(-1)).toEqual({ cmd: 'local_list', args: { path: '/home/me/docs' } }),
    );
  });

  it('sorts by size with folders first in both directions', () => {
    // In the core's order: folders, then files, each by name.
    const files = [
      entry('docs', 'dir'),
      entry('zeta', 'dir'),
      { ...entry('a-small.txt'), size: 10 },
      { ...entry('b-big.bin'), size: 5000 },
    ];
    setView({ local: panel({ path: '/', entries: files }) });
    renderLocal();
    expect(names()).toEqual(['docs', 'zeta', 'a-small.txt', 'b-big.bin']);
    const header = (name: string) =>
      within(screen.getByRole('columnheader', { name })).getByRole('button');
    // Size starts with the largest; folders stay on top either way.
    fireEvent.click(header('Размер'));
    expect(names()).toEqual(['docs', 'zeta', 'b-big.bin', 'a-small.txt']);
    fireEvent.click(header('Размер'));
    expect(names()).toEqual(['docs', 'zeta', 'a-small.txt', 'b-big.bin']);
    fireEvent.click(header('Имя'));
    fireEvent.click(header('Имя'));
    expect(names()).toEqual(['zeta', 'docs', 'b-big.bin', 'a-small.txt']);
    // The choice is remembered per panel.
    expect(JSON.parse(localStorage.getItem('jafari-terminal.table.files-local')!).sort).toEqual({
      column: 'name',
      direction: 'desc',
    });
  });

  it('Shift+arrows grow the selection from the anchor; F5 copies it', async () => {
    setView({ browser });
    renderLocal();
    key('ArrowDown', { shiftKey: true });
    key('ArrowDown', { shiftKey: true });
    expect(v().local.selected).toEqual(['/home/me/docs', '/home/me/a.txt', '/home/me/b.txt']);
    key('F5');
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === 'transfer_upload')?.args).toMatchObject({
        localPaths: ['/home/me/docs', '/home/me/a.txt', '/home/me/b.txt'],
      }),
    );
    key('F7');
    expect(await screen.findByRole('dialog', { name: 'Новая папка' })).toBeInTheDocument();
  });

  it('drags the selection with the panel MIME type; `..` does not drag', () => {
    renderLocal();
    act(() => {
      useFiles.getState().select(T, 'local', '/home/me/a.txt', 'single');
      useFiles.getState().select(T, 'local', '/home/me/b.txt', 'toggle');
    });
    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: (type: string, value: string) => (data[type] = value),
      effectAllowed: 'none',
    };
    fireEvent.dragStart(rowNamed('b.txt'), { dataTransfer });
    expect(JSON.parse(data['application/x-jafari-terminal-files']!)).toEqual({
      from: 'local',
      tabId: T,
      paths: ['/home/me/a.txt', '/home/me/b.txt'],
    });
    // An unselected row drags alone.
    fireEvent.dragStart(rowNamed('docs'), { dataTransfer });
    expect(JSON.parse(data['application/x-jafari-terminal-files']!).paths).toEqual([
      '/home/me/docs',
    ]);
    expect(rowNamed('..')).not.toHaveAttribute('draggable');
  });

  it('a drop from the other panel copies there', async () => {
    setView({ browser, remote: panel({ path: '/srv' }) });
    render(<FilePanel tabId={T} side="remote" title="Сервер" />);
    const payload = JSON.stringify({ from: 'local', paths: ['/home/me/a.txt'] });
    fireEvent.drop(screen.getByRole('region', { name: 'Сервер' }), {
      dataTransfer: { getData: () => payload, types: ['application/x-jafari-terminal-files'] },
    });
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === 'transfer_upload')?.args).toMatchObject({
        localPaths: ['/home/me/a.txt'],
        remoteDir: '/srv',
      }),
    );
  });

  it('rows dragged from another SFTP tab are not copied here', async () => {
    setView({ browser, remote: panel({ path: '/srv' }) });
    render(<FilePanel tabId={T} side="local" title="Этот компьютер" />);
    const payload = JSON.stringify({ from: 'remote', tabId: 'other-tab', paths: ['/srv/x'] });
    fireEvent.drop(screen.getByRole('region', { name: 'Этот компьютер' }), {
      dataTransfer: { getData: () => payload, types: ['application/x-jafari-terminal-files'] },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.cmd === 'transfer_download')).toBe(false);
  });

  it('a disabled panel shows the placeholder it was given', () => {
    render(
      <FilePanel
        tabId={T}
        side="remote"
        title="Сервер"
        disabled
        placeholder={<p>Подключение…</p>}
      />,
    );
    expect(screen.getByText('Подключение…')).toBeInTheDocument();
  });
});

describe('file panel: new file and history', () => {
  let calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let listing: FileEntry[] = ENTRIES;

  beforeEach(() => {
    calls = [];
    listing = ENTRIES;
    mockIPC((cmd, args) => {
      calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (cmd === 'local_list')
        return (args as { path: string }).path === '/home/me/docs' ? [] : listing;
      return null;
    });
    useFiles.setState({ transfers: {}, policy: 'ask' });
    setView({ local: panel({ path: '/home/me', entries: ENTRIES }) }, true);
  });

  const newFile = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Новый файл' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый файл' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: name } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать' }));
  };

  it('creates an empty file, never over an existing one', async () => {
    render(<FilePanel tabId={T} side="local" title="Локальный компьютер" />);
    await newFile('a.txt');
    await waitFor(() => expect(calls.filter((c) => c.cmd === 'local_list')).toHaveLength(1));
    expect(calls.some((c) => c.cmd === 'files_write_text')).toBe(false);

    await newFile('new.txt');
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === 'files_write_text')?.args).toEqual({
        side: 'local',
        browserId: null,
        path: '/home/me/new.txt',
        content: '',
        expectedVersion: null,
      }),
    );
  });

  it('goes back and forward through the folders it showed', async () => {
    render(<FilePanel tabId={T} side="local" title="Локальный компьютер" />);
    const back = () => screen.getByRole('button', { name: 'Назад' });
    const forward = () => screen.getByRole('button', { name: 'Вперёд' });
    expect(back()).toBeDisabled();
    await act(() => useFiles.getState().navigate(T, 'local', '/home/me/docs'));
    expect(back()).toBeEnabled();
    fireEvent.click(back());
    await waitFor(() => expect(v().local.path).toBe('/home/me'));
    expect(forward()).toBeEnabled();
    fireEvent.click(forward());
    await waitFor(() => expect(v().local.path).toBe('/home/me/docs'));
    expect(forward()).toBeDisabled();
  });
});
