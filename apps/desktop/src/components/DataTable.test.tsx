import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { menuLabels, chooseMenuItem, resetMenus, shownMenus } from '../test/nativeMenu';
import { DataTable, type DataTableColumn, type DataTableProps } from './DataTable';
import {
  compareValues,
  defaultGrowMax,
  filterRows,
  groupRows,
  growWeight,
  loadTableView,
  nextSort,
  ranged,
  sortRows,
  toggled,
  visibleWindow,
} from './dataTable/model';

vi.mock('@tauri-apps/api/menu', () => import('../test/nativeMenu'));

interface Item {
  id: string;
  name: string;
  size: number | null;
  group?: number;
}

const getId = (r: Item) => r.id;
const item = (id: string, name: string, size: number | null = 1, group?: number): Item => ({
  id,
  name,
  size,
  group,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => item(`r${i}`, `file${i}`, i % 7));

const COLUMNS: DataTableColumn<Item>[] = [
  {
    id: 'name',
    header: 'Имя',
    width: 200,
    grow: true,
    cell: (r) => r.name,
    sortValue: (r) => r.name,
  },
  {
    id: 'size',
    header: 'Размер',
    width: 80,
    align: 'end',
    cell: (r) => (r.size === null ? '' : `${r.size} Б`),
    sortValue: (r) => r.size,
    descFirst: true,
  },
  { id: 'kind', header: 'Тип', width: 60, optional: true, cell: () => 'файл' },
];

function Table(props: Partial<DataTableProps<Item>> & { rows: readonly Item[] }) {
  return <DataTable label="Таблица" columns={COLUMNS} getRowId={getId} {...props} />;
}

const grid = () => screen.getByRole('grid', { name: 'Таблица' });
const bodyRows = () =>
  within(grid())
    .getAllByRole('row')
    .filter((r) => r.hasAttribute('data-row-id'));
const rowOf = (id: string) => bodyRows().find((r) => r.dataset.rowId === id)!;
const order = () => bodyRows().map((r) => r.dataset.rowId);
const selection = () =>
  bodyRows()
    .filter((r) => r.getAttribute('aria-selected') === 'true')
    .map((r) => r.dataset.rowId);
const header = (name: string) => screen.getByRole('columnheader', { name });
const key = (k: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(grid(), { key: k, ...init });
const press = (id: string, init: Partial<MouseEventInit> = {}) => {
  fireEvent.mouseDown(rowOf(id), { button: 0, ...init });
  fireEvent.click(rowOf(id), { button: 0, ...init });
};

beforeEach(() => {
  localStorage.clear();
  resetMenus();
});

describe('data table model', () => {
  it('sorts naturally, missing values last, groups first in both directions', () => {
    expect(compareValues('file2', 'file10', 'asc')).toBeLessThan(0);
    expect(compareValues('Б', 'а', 'asc')).toBeGreaterThan(0);
    expect(compareValues(null, 5, 'asc')).toBe(1);
    expect(compareValues(null, 5, 'desc')).toBe(1);
    const rows = [item('a', 'b', 1, 2), item('b', 'a', 3, 1), item('c', 'c', 2, 2)];
    const byName = (r: Item) => r.name;
    const group = (r: Item) => r.group ?? 0;
    expect(sortRows(rows, byName, 'asc', group).map(getId)).toEqual(['b', 'a', 'c']);
    expect(sortRows(rows, byName, 'desc', group).map(getId)).toEqual(['b', 'c', 'a']);
    expect(sortRows(rows, undefined, 'asc')).toBe(rows);
  });

  it('flips the same column, starts a new one at its first direction', () => {
    expect(nextSort(null, 'name')).toEqual({ column: 'name', direction: 'asc' });
    expect(nextSort({ column: 'name', direction: 'asc' }, 'name').direction).toBe('desc');
    expect(nextSort({ column: 'name', direction: 'desc' }, 'name').direction).toBe('asc');
    expect(nextSort({ column: 'name', direction: 'asc' }, 'size', true).direction).toBe('desc');
  });

  it('builds selections in display order', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    expect(ranged(ids, 3, 1)).toEqual(['b', 'c', 'd']);
    expect(ranged(ids, 3, 4, new Set(['a']))).toEqual(['a', 'd', 'e']);
    expect(toggled(ids, new Set(['d', 'a']), 'c')).toEqual(['a', 'c', 'd']);
    expect(toggled(ids, new Set(['a', 'c']), 'a')).toEqual(['c']);
  });

  it('renders a bounded window', () => {
    expect(visibleWindow(10_000, 24, 0, 240, 5)).toEqual({ start: 0, end: 16 });
    expect(visibleWindow(10_000, 24, 24 * 5000, 240, 5)).toEqual({ start: 4995, end: 5016 });
    expect(visibleWindow(3, 24, 9999, 240, 5)).toEqual({ start: 0, end: 3 });
    expect(visibleWindow(0, 24, 0, 240, 5)).toEqual({ start: 0, end: 0 });
  });

  it('reads back only well-formed saved views', () => {
    localStorage.setItem('jafari-terminal.table.x', '{oops');
    expect(loadTableView('x')).toEqual({});
    localStorage.setItem(
      'jafari-terminal.table.x',
      JSON.stringify({ widths: { a: 10, b: 'wide' }, hidden: ['c', 1], sort: { column: 'a' } }),
    );
    expect(loadTableView('x')).toEqual({ widths: { a: 10 }, hidden: ['c'] });
    expect(loadTableView(undefined)).toEqual({});
  });
});

describe('DataTable', () => {
  const ROWS = [item('a', 'file10', 5), item('b', 'file2', null), item('c', 'File1', 9)];

  it('is a multi-select grid with a header row and an empty slot', () => {
    const { rerender } = render(
      <Table rows={ROWS} defaultSort={{ column: 'name', direction: 'asc' }} />,
    );
    expect(grid()).toHaveAttribute('aria-multiselectable', 'true');
    expect(grid()).toHaveAttribute('aria-rowcount', '4');
    expect(
      within(grid())
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Имя', 'Размер', 'Тип']);
    expect(rowOf('a')).toHaveAttribute('aria-selected', 'false');
    expect(within(rowOf('a')).getAllByRole('gridcell')).toHaveLength(3);

    rerender(<Table rows={[]} empty={<p>Ничего нет</p>} />);
    expect(within(grid()).getByText('Ничего нет')).toBeInTheDocument();
  });

  it('sorts by header clicks: natural order, reverse on the second click', () => {
    render(<Table rows={ROWS} defaultSort={{ column: 'name', direction: 'asc' }} />);
    expect(order()).toEqual(['c', 'b', 'a']);
    expect(header('Имя')).toHaveAttribute('aria-sort', 'ascending');

    fireEvent.click(within(header('Имя')).getByRole('button'));
    expect(order()).toEqual(['a', 'b', 'c']);
    expect(header('Имя')).toHaveAttribute('aria-sort', 'descending');

    // Sizes start with the largest; a missing size goes last either way.
    fireEvent.click(within(header('Размер')).getByRole('button'));
    expect(order()).toEqual(['c', 'a', 'b']);
    expect(header('Размер')).toHaveAttribute('aria-sort', 'descending');
    expect(header('Имя')).not.toHaveAttribute('aria-sort');
    fireEvent.click(within(header('Размер')).getByRole('button'));
    expect(order()).toEqual(['a', 'c', 'b']);
    // A column without sortValue has no sort button.
    expect(within(header('Тип')).queryByRole('button')).toBeNull();
  });

  it('keeps sortGroup ranks first whatever the direction', () => {
    const rows = [item('f1', 'b', 1, 2), item('d1', 'z', 1, 1), item('up', '..', 0, 0)];
    const group = (r: Item) => r.group ?? 0;
    render(
      <Table rows={rows} sortGroup={group} defaultSort={{ column: 'name', direction: 'asc' }} />,
    );
    expect(order()).toEqual(['up', 'd1', 'f1']);
    fireEvent.click(within(header('Имя')).getByRole('button'));
    expect(order()).toEqual(['up', 'd1', 'f1']);
  });

  it('selects with the mouse: click, Ctrl+click toggles, Shift+click ranges from the anchor', () => {
    const onSelectionChange = vi.fn();
    render(<Table rows={many(6)} onSelectionChange={onSelectionChange} />);
    press('r1');
    expect(selection()).toEqual(['r1']);
    press('r3', { shiftKey: true });
    expect(selection()).toEqual(['r1', 'r2', 'r3']);
    // The anchor stays at r1: a second Shift+click re-ranges from it.
    press('r0', { shiftKey: true });
    expect(selection()).toEqual(['r0', 'r1']);
    press('r4', { ctrlKey: true });
    expect(selection()).toEqual(['r0', 'r1', 'r4']);
    // Ctrl+Shift+click adds the range from the anchor (the last toggled row).
    press('r5', { ctrlKey: true, shiftKey: true });
    expect(selection()).toEqual(['r0', 'r1', 'r4', 'r5']);
    press('r0', { ctrlKey: true });
    expect(selection()).toEqual(['r1', 'r4', 'r5']);
    expect(onSelectionChange).toHaveBeenLastCalledWith(['r1', 'r4', 'r5'], 'r0');
    press('r2');
    expect(selection()).toEqual(['r2']);
  });

  it('a press on a selected row keeps the selection until the click (for dragging)', () => {
    render(<Table rows={many(4)} />);
    press('r0');
    press('r2', { shiftKey: true });
    fireEvent.mouseDown(rowOf('r1'), { button: 0 });
    expect(selection()).toEqual(['r0', 'r1', 'r2']);
    fireEvent.click(rowOf('r1'), { button: 0 });
    expect(selection()).toEqual(['r1']);
    // An unselected row is selected already on press.
    fireEvent.mouseDown(rowOf('r3'), { button: 0 });
    expect(selection()).toEqual(['r3']);
  });

  it('moves and extends with the keyboard; Ctrl+A, Space, Enter, Delete', () => {
    const onActivate = vi.fn();
    const onDelete = vi.fn();
    const onSelectionChange = vi.fn();
    render(
      <Table
        rows={many(40)}
        onActivate={onActivate}
        onDelete={onDelete}
        onSelectionChange={onSelectionChange}
      />,
    );
    act(() => grid().focus());
    // Tabbing in focuses the first row without selecting it.
    expect(grid().getAttribute('aria-activedescendant')).toBe(rowOf('r0').id);
    expect(selection()).toEqual([]);

    key('ArrowDown');
    expect(selection()).toEqual(['r1']);
    key('ArrowDown', { shiftKey: true });
    key('ArrowDown', { shiftKey: true });
    expect(selection()).toEqual(['r1', 'r2', 'r3']);
    key('ArrowUp', { shiftKey: true });
    expect(selection()).toEqual(['r1', 'r2']);
    key('End');
    expect(selection()).toEqual(['r39']);
    key('Home', { shiftKey: true });
    // Only the rendered rows are in the DOM; the selection holds all 40.
    expect(onSelectionChange.mock.lastCall?.[0]).toHaveLength(40);
    expect(selection()).toHaveLength(bodyRows().length);
    key('Home');
    key('PageDown');
    expect(selection()).toEqual([`r${Math.floor((600 - 24) / 24) - 1}`]);
    key('PageUp');
    expect(selection()).toEqual(['r0']);

    // Ctrl+arrows move the focus only; Space toggles the focused row.
    key('ArrowDown', { ctrlKey: true });
    key('ArrowDown', { ctrlKey: true });
    key(' ');
    expect(selection()).toEqual(['r0', 'r2']);
    expect(grid().getAttribute('aria-activedescendant')).toBe(rowOf('r2').id);

    key('Enter');
    expect(onActivate).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'r0' }),
      expect.objectContaining({ id: 'r2' }),
    ]);
    key('Delete');
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0]![0]).toHaveLength(2);

    // Ctrl+A by the physical key, so a Russian layout (ф) works too.
    key('ф', { ctrlKey: true, code: 'KeyA' });
    expect(onSelectionChange.mock.lastCall?.[0]).toHaveLength(40);
    expect(selection()).toHaveLength(bodyRows().length);
    expect(onActivate).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(rowOf('r5'));
    expect(onActivate).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'r5' })]);
  });

  it('Esc clears the selection and keeps the focused row; with nothing selected it passes on', () => {
    const onSelectionChange = vi.fn();
    const outer = vi.fn();
    render(
      <div onKeyDown={(e) => outer(e.key)}>
        <Table rows={many(5)} onSelectionChange={onSelectionChange} />
      </div>,
    );
    act(() => grid().focus());
    key('ArrowDown');
    key('ArrowDown', { shiftKey: true });
    expect(selection()).toEqual(['r1', 'r2']);
    key('Escape');
    expect(selection()).toEqual([]);
    expect(onSelectionChange).toHaveBeenLastCalledWith([], 'r2');
    expect(grid().getAttribute('aria-activedescendant')).toBe(rowOf('r2').id);
    expect(outer).not.toHaveBeenCalledWith('Escape');
    // Nothing selected: Esc is the surrounding dialog's or panel's.
    key('Escape');
    expect(outer).toHaveBeenCalledWith('Escape');
    key('ArrowDown');
    expect(selection()).toEqual(['r3']);
  });

  it('finds a row by typing its name', () => {
    const rows = [
      item('1', 'apple'),
      item('2', 'banana'),
      item('3', 'blueberry'),
      item('4', 'cherry'),
    ];
    render(<Table rows={rows} typeahead={(r) => r.name} />);
    act(() => grid().focus());
    key('b');
    expect(selection()).toEqual(['2']);
    key('l');
    expect(selection()).toEqual(['3']);
  });

  it('the same letter cycles through matching rows', () => {
    const rows = [
      item('1', 'apple'),
      item('2', 'banana'),
      item('3', 'blueberry'),
      item('4', 'cherry'),
    ];
    render(<Table rows={rows} typeahead={(r) => r.name} />);
    act(() => grid().focus());
    key('b');
    key('b');
    expect(selection()).toEqual(['3']);
    key('b');
    expect(selection()).toEqual(['2']);
  });

  it('controlled: reports changes and shows what it is given', () => {
    const onSelectionChange = vi.fn();
    const { rerender } = render(
      <Table rows={many(3)} selected={['r0']} focused="r0" onSelectionChange={onSelectionChange} />,
    );
    press('r2');
    expect(onSelectionChange).toHaveBeenLastCalledWith(['r2'], 'r2');
    expect(selection()).toEqual(['r0']);
    rerender(
      <Table rows={many(3)} selected={['r2']} focused="r2" onSelectionChange={onSelectionChange} />,
    );
    expect(selection()).toEqual(['r2']);
  });

  it('an end-aligned column is a number column: right, tabular figures, header alike', () => {
    render(<Table rows={ROWS} />);
    const sizeCell = within(rowOf('a')).getAllByRole('gridcell')[1]!.firstElementChild!;
    expect(sizeCell.className).toContain('text-right');
    expect(sizeCell.className).toContain('tabular-nums');
    const nameCell = within(rowOf('a')).getAllByRole('gridcell')[0]!.firstElementChild!;
    expect(nameCell.className).not.toContain('tabular-nums');
    // A sortable header lines its text up with the cells: reversed row, text at the end.
    expect(within(header('Размер')).getByRole('button').className).toContain('flex-row-reverse');
    // Header and body follow the type roles (styles/tokens.css).
    expect(header('Имя').parentElement!.className).toContain('text-caption');
    expect(grid().className).toContain('text-body');
  });

  it('zebra stripes alternate rows', () => {
    render(<Table rows={many(4)} zebra />);
    expect(rowOf('r1').className).toContain('bg-muted/40');
    expect(rowOf('r0').className).not.toContain('bg-muted/40');
  });

  it('resizes columns by dragging the header edge; remembers and resets widths', () => {
    const { unmount } = render(<Table rows={many(3)} tableId="t1" />);
    const handle = header('Размер').querySelector<HTMLElement>('[data-dt-resize]')!;
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 160, pointerId: 1 });
    expect(header('Размер').style.flex).toBe('0 0 140px');
    // Not saved mid-drag.
    expect(localStorage.getItem('jafari-terminal.table.t1')).toBeNull();
    fireEvent.pointerMove(handle, { clientX: -500, pointerId: 1 });
    expect(header('Размер').style.flex).toBe('0 0 40px');
    fireEvent.pointerMove(handle, { clientX: 130, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 130, pointerId: 1 });
    expect(JSON.parse(localStorage.getItem('jafari-terminal.table.t1')!).widths).toEqual({
      size: 110,
    });
    // The click that ends the drag does not sort.
    fireEvent.click(handle);
    expect(header('Размер')).not.toHaveAttribute('aria-sort');
    // Body cells follow the header.
    expect(within(rowOf('r0')).getAllByRole('gridcell')[1]!.style.flex).toBe('0 0 110px');
    unmount();

    render(<Table rows={many(3)} tableId="t1" />);
    expect(header('Размер').style.flex).toBe('0 0 110px');
    // Double-click on the edge: fit the content (no layout in jsdom → default width).
    fireEvent.doubleClick(header('Размер').querySelector('[data-dt-resize]')!);
    expect(header('Размер').style.flex).toBe('0 0 80px');
    expect(JSON.parse(localStorage.getItem('jafari-terminal.table.t1')!).widths).toEqual({});
  });

  it('a sized grow column stops growing', () => {
    render(<Table rows={many(1)} tableId="t2" />);
    expect(header('Имя').style.flex).toBe('1 0 200px');
    const handle = header('Имя').querySelector<HTMLElement>('[data-dt-resize]')!;
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 50, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 50, pointerId: 1 });
    expect(header('Имя').style.flex).toBe('0 0 250px');
  });

  it('restores widths, hidden columns and the sort per tableId', () => {
    localStorage.setItem(
      'jafari-terminal.table.t3',
      JSON.stringify({
        widths: { name: 300 },
        hidden: ['kind'],
        sort: { column: 'size', direction: 'asc' },
      }),
    );
    render(<Table rows={ROWS} tableId="t3" defaultSort={{ column: 'name', direction: 'asc' }} />);
    expect(header('Имя').style.flex).toBe('0 0 300px');
    expect(screen.queryByRole('columnheader', { name: 'Тип' })).toBeNull();
    expect(header('Размер')).toHaveAttribute('aria-sort', 'ascending');
    expect(order()).toEqual(['a', 'c', 'b']);
  });

  it('right click: an unselected row becomes the selection; a selected one keeps it', async () => {
    const built: string[][] = [];
    const contextMenu = (rows: Item[]) => {
      built.push(rows.map(getId));
      return [{ label: rows.length ? `Строки: ${rows.length}` : 'Пусто', action: () => {} }];
    };
    render(<Table rows={many(5)} contextMenu={contextMenu} />);
    press('r0');
    press('r2', { shiftKey: true });

    fireEvent.contextMenu(rowOf('r4'));
    expect(selection()).toEqual(['r4']);
    expect(built.at(-1)).toEqual(['r4']);

    press('r1');
    press('r3', { shiftKey: true });
    fireEvent.contextMenu(rowOf('r2'));
    expect(selection()).toEqual(['r1', 'r2', 'r3']);
    expect(built.at(-1)).toEqual(['r1', 'r2', 'r3']);
    await vi.waitFor(() => expect(menuLabels()).toEqual(['Строки: 3']));

    // Empty space below the rows: the menu for the list itself.
    fireEvent.contextMenu(grid());
    expect(built.at(-1)).toEqual([]);
  });

  it('the header menu hides optional columns and resets widths', async () => {
    render(
      <Table rows={many(2)} tableId="t4" contextMenu={() => [{ label: 'x', action: () => {} }]} />,
    );
    fireEvent.contextMenu(header('Имя'));
    await vi.waitFor(() => expect(menuLabels()).toEqual(['✓ Тип']));
    chooseMenuItem('Тип');
    await vi.waitFor(() => expect(screen.queryByRole('columnheader', { name: 'Тип' })).toBeNull());

    const handle = header('Размер').querySelector<HTMLElement>('[data-dt-resize]')!;
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 20, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 20, pointerId: 1 });
    resetMenus();
    fireEvent.contextMenu(header('Размер'));
    await vi.waitFor(() =>
      expect(menuLabels()).toEqual(['☐ Тип', '---', 'Сбросить ширину колонок']),
    );
    chooseMenuItem('Сбросить ширину колонок');
    await vi.waitFor(() => expect(header('Размер').style.flex).toBe('0 0 80px'));
    expect(JSON.parse(localStorage.getItem('jafari-terminal.table.t4')!)).toMatchObject({
      widths: {},
      hidden: ['kind'],
    });
  });

  it('without a contextMenu, right clicks open nothing', async () => {
    render(<Table rows={many(2)} />);
    fireEvent.contextMenu(rowOf('r0'));
    fireEvent.contextMenu(grid());
    await new Promise((r) => setTimeout(r, 0));
    expect(shownMenus).toHaveLength(0);
  });
});

describe('DataTable with 10 000 rows', () => {
  const HEIGHT = 240;
  let restore: (() => void) | null = null;

  beforeEach(() => {
    // jsdom has no layout: give the grid a 240 px viewport.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('role') === 'grid' ? HEIGHT : 0;
      },
    });
    restore = () => {
      if (original) Object.defineProperty(HTMLElement.prototype, 'clientHeight', original);
    };
  });
  afterEach(() => restore?.());

  it('renders only the visible window plus overscan', () => {
    const rows = many(10_000);
    const t0 = performance.now();
    render(<Table rows={rows} defaultSort={{ column: 'name', direction: 'asc' }} />);
    const elapsed = performance.now() - t0;
    // 240 / 24 = 10 visible + 1 partial + 6 overscan below.
    expect(bodyRows().length).toBeLessThanOrEqual(17);
    expect(grid()).toHaveAttribute('aria-rowcount', '10001');
    // Generous bound: sorting 10 000 rows naturally and the first render.
    expect(elapsed).toBeLessThan(2000);

    // Scrolling moves the window.
    const g = grid();
    g.scrollTop = 24 * 5000;
    fireEvent.scroll(g);
    const indexes = bodyRows().map((r) => Number(r.dataset.rowIndex));
    expect(Math.min(...indexes)).toBe(4994);
    expect(Math.max(...indexes)).toBe(5016);
    expect(bodyRows().length).toBeLessThanOrEqual(30);
  });

  it('keyboard jumps scroll the focused row into the window', () => {
    render(<Table rows={many(10_000)} />);
    act(() => grid().focus());
    key('End');
    const active = grid().getAttribute('aria-activedescendant')!;
    const row = document.getElementById(active)!;
    expect(row.dataset.rowId).toBe('r9999');
    // Bottom edge of the last row at the bottom of the viewport (header: one row).
    expect(grid().scrollTop).toBe(10_000 * 24 - (HEIGHT - 24));
    expect(bodyRows().length).toBeLessThanOrEqual(30);

    key('Home', { shiftKey: true });
    expect(grid().scrollTop).toBe(0);
    expect(rowOf('r0')).toHaveAttribute('aria-selected', 'true');
    expect(within(grid()).getAllByRole('row').length).toBeLessThanOrEqual(31);
  });
});

describe('DataTable keyboard menu', () => {
  // Last in the file: the keyboard opening swallows the WebView's echoed
  // contextmenu for a moment, which would eat a right click in a later test.
  it('Shift+F10 opens the menu for the selection, else the focused row', async () => {
    const built: string[][] = [];
    render(
      <Table
        rows={many(4)}
        contextMenu={(rows) => {
          built.push(rows.map(getId));
          return [{ label: 'Открыть', action: () => {} }];
        }}
      />,
    );
    act(() => grid().focus());
    key('F10', { shiftKey: true });
    expect(built.at(-1)).toEqual(['r0']);
    press('r1');
    press('r2', { ctrlKey: true });
    key('ContextMenu');
    expect(built.at(-1)).toEqual(['r1', 'r2']);
    await vi.waitFor(() => expect(menuLabels()).toEqual(['Открыть']));
  });
});

describe('DataTable cells with controls', () => {
  it('a double click on a button in a row does not activate the row', () => {
    const onActivate = vi.fn();
    const columns: DataTableColumn<Item>[] = [
      { id: 'name', header: 'Имя', width: 100, cell: (r) => r.name },
      { id: 'go', header: '', width: 60, cell: () => <button type="button">Открыть</button> },
    ];
    render(
      <DataTable
        label="Таблица"
        rows={many(2)}
        columns={columns}
        getRowId={getId}
        onActivate={onActivate}
      />,
    );
    fireEvent.doubleClick(within(rowOf('r0')).getByRole('button', { name: 'Открыть' }));
    expect(onActivate).not.toHaveBeenCalled();
    fireEvent.doubleClick(within(rowOf('r0')).getAllByRole('gridcell')[0]!);
    expect(onActivate).toHaveBeenCalledWith([expect.objectContaining({ id: 'r0' })]);
  });
});

describe('data table model: filter, groups, growth', () => {
  it('filters by every word in any value, case-insensitively', () => {
    const rows = [item('a', 'nginx-proxy', 1), item('b', 'Redis', 2), item('c', 'web', 3)];
    const values = (r: Item) => [r.name, r.size];
    expect(filterRows(rows, '', values)).toBe(rows);
    expect(filterRows(rows, 'REDIS', values).map(getId)).toEqual(['b']);
    expect(filterRows(rows, 'nginx proxy', values).map(getId)).toEqual(['a']);
    expect(filterRows(rows, 'nginx redis', values)).toEqual([]);
    expect(filterRows(rows, '3', values).map(getId)).toEqual(['c']);
  });

  it('groups sorted rows: loose rows first, groups by key, collapsed ones without rows', () => {
    const rows = [item('a', 'a', 1, 2), item('b', 'b'), item('c', 'c', 1, 1), item('d', 'd', 1, 2)];
    const by = (r: Item) => (r.group ? { id: `g${r.group}`, label: `G${r.group}` } : null);
    const open = groupRows(rows, by, new Set());
    expect(open.rows.map(getId)).toEqual(['b', 'c', 'a', 'd']);
    expect(
      open.items.map((it) => (it.kind === 'group' ? `[${it.id}:${it.count}]` : it.row)),
    ).toEqual([0, '[g1:1]', 1, '[g2:2]', 2, 3]);
    const shut = groupRows(rows, by, new Set(['g2']));
    expect(shut.rows.map(getId)).toEqual(['b', 'c']);
    expect(shut.items.at(-1)).toMatchObject({ kind: 'group', id: 'g2', collapsed: true, count: 2 });
  });

  it('grow weights and the default cap', () => {
    expect(growWeight(true)).toBe(1);
    expect(growWeight(2)).toBe(2);
    expect(growWeight(false)).toBe(0);
    expect(growWeight(undefined)).toBe(0);
    expect(defaultGrowMax(100)).toBe(480);
    expect(defaultGrowMax(300)).toBe(900);
  });

  it('reads back collapsed groups', () => {
    localStorage.setItem('jafari-terminal.table.g', JSON.stringify({ collapsed: ['x', 2] }));
    expect(loadTableView('g')).toEqual({ collapsed: ['x'] });
  });
});

describe('DataTable v3: widths, states, filter, groups', () => {
  it('growing columns share free width by weight and stop at their cap; pinned sticks', () => {
    const columns: DataTableColumn<Item>[] = [
      { id: 'name', header: 'Имя', width: 200, grow: true, pinned: true, cell: (r) => r.name },
      { id: 'path', header: 'Путь', width: 100, grow: 2, maxWidth: 300, cell: () => '/' },
      { id: 'size', header: 'Размер', width: 80, align: 'end', cell: (r) => r.size },
    ];
    render(<DataTable label="Таблица" rows={many(2)} columns={columns} getRowId={getId} />);
    expect(header('Имя').style.flex).toBe('1 0 200px');
    expect(header('Имя').style.maxWidth).toBe('600px');
    expect(header('Имя').style.position).toBe('sticky');
    expect(header('Имя').style.left).toBe('0px');
    expect(header('Путь').style.flex).toBe('2 0 100px');
    expect(header('Путь').style.maxWidth).toBe('300px');
    expect(header('Размер').style.maxWidth).toBe('');
    const pinnedCell = within(rowOf('r0')).getAllByRole('gridcell')[0]!;
    expect(pinnedCell.style.position).toBe('sticky');
  });

  it('dragging respects maxWidth', () => {
    const columns: DataTableColumn<Item>[] = [
      { id: 'size', header: 'Размер', width: 80, maxWidth: 120, cell: (r) => r.size },
    ];
    render(<DataTable label="Таблица" rows={many(1)} columns={columns} getRowId={getId} />);
    const handle = header('Размер').querySelector<HTMLElement>('[data-dt-resize]')!;
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 500, pointerId: 1 });
    expect(header('Размер').style.flex).toBe('0 0 120px');
  });

  it('loading, error and empty states sit in the body; a refresh keeps the rows', () => {
    const retry = vi.fn();
    const { rerender } = render(<Table rows={[]} loading />);
    expect(within(grid()).getByRole('status')).toHaveAttribute('aria-busy', 'true');
    rerender(<Table rows={[]} error="Docker не отвечает" errorDetails="exit 1" onRetry={retry} />);
    expect(within(grid()).getByRole('alert')).toHaveTextContent('Docker не отвечает');
    fireEvent.click(within(grid()).getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalled();
    rerender(<Table rows={[]} />);
    expect(within(grid()).getByText('Нет данных')).toBeInTheDocument();
    rerender(<Table rows={many(3)} loading error="Таймаут" />);
    expect(bodyRows()).toHaveLength(3);
    expect(within(grid()).getByRole('alert')).toHaveTextContent('Таймаут');
    expect(within(grid()).getByRole('status', { name: 'Загрузка…' })).toBeInTheDocument();
  });

  it('first load: a skeleton of the visible columns under the real header', () => {
    render(<Table rows={[]} loading />);
    // The header stays real (sortable column headers), the body is the skeleton.
    expect(header('Имя')).toBeInTheDocument();
    const skeleton = within(grid()).getByRole('status', { name: 'Загрузка…' });
    expect(skeleton.querySelector('[data-skeleton-row="header"]')).toBeNull();
    const row = skeleton.querySelector('[data-skeleton-row="row"]')!;
    const cells = [...row.querySelectorAll<HTMLElement>('[data-skeleton-cell]')];
    // Same boxes as the header cells: basis, grow, cap.
    const heads = within(grid()).getAllByRole('columnheader');
    expect(cells.map((c) => c.style.flex)).toEqual(heads.map((h) => h.style.flex));
    expect(cells[0]!.style.maxWidth).toBe(heads[0]!.style.maxWidth);
    // A numeric column keeps its bar on the right.
    expect(cells[1]!.className).toContain('justify-end');
    // No data rows, no «Нет данных» while loading.
    expect(bodyRows()).toHaveLength(0);
    expect(within(grid()).queryByText('Нет данных')).toBeNull();
  });

  it('a filter hiding every row shows «Ничего не найдено» with a reset, not «no data»', () => {
    const clear = vi.fn();
    render(
      <Table rows={many(3)} filterText="zzz" onClearFilter={clear} empty={<p>Файлов нет</p>} />,
    );
    expect(within(grid()).queryByText('Файлов нет')).toBeNull();
    expect(within(grid()).getByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(within(grid()).getByRole('button', { name: 'Сбросить фильтр' }));
    expect(clear).toHaveBeenCalled();
  });

  it('an error with no rows takes the body even while a retry is loading', () => {
    render(<Table rows={[]} loading error="Нет доступа" />);
    expect(within(grid()).getByRole('alert')).toHaveTextContent('Нет доступа');
    expect(within(grid()).queryByRole('status', { name: 'Загрузка…' })).toBeNull();
  });

  it('a refresh with the same ids keeps the selection', () => {
    const { rerender } = render(<Table rows={many(5)} />);
    press('r1');
    press('r3', { ctrlKey: true, metaKey: true });
    expect(selection()).toEqual(['r1', 'r3']);
    rerender(<Table rows={many(5).map((r) => ({ ...r, size: (r.size ?? 0) + 1 }))} />);
    expect(selection()).toEqual(['r1', 'r3']);
  });

  it('filterText keeps the rows matching every word (filterValue, else sortValue)', () => {
    const rows = [item('a', 'nginx', 5), item('b', 'redis', 7), item('c', 'nginx-old', 7)];
    const { rerender } = render(<Table rows={rows} filterText="nginx" />);
    expect(order()).toEqual(['a', 'c']);
    rerender(<Table rows={rows} filterText="nginx 7" />);
    expect(order()).toEqual(['c']);
    rerender(<Table rows={rows} filterText="" />);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('groups: headers, sort inside groups, collapse hides rows and is remembered', () => {
    const rows = [
      item('a', 'b1', 1, 1),
      item('b', 'a1', 1, 1),
      item('c', 'z', 1),
      item('d', 'x', 1, 2),
    ];
    const groupBy = (r: Item) =>
      r.group ? { id: `p${r.group}`, label: `Проект ${r.group}` } : null;
    const { unmount } = render(
      <Table
        rows={rows}
        groupBy={groupBy}
        tableId="grp"
        defaultSort={{ column: 'name', direction: 'asc' }}
      />,
    );
    expect(order()).toEqual(['c', 'b', 'a', 'd']);
    expect(grid()).toHaveAttribute('aria-rowcount', String(4 + 2 + 1));
    const toggle = screen.getByRole('button', { name: 'Проект 1' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // Keyboard selection walks over the header.
    press('c');
    key('ArrowDown');
    expect(selection()).toEqual(['b']);
    fireEvent.click(toggle);
    expect(order()).toEqual(['c', 'd']);
    expect(screen.getByRole('button', { name: 'Проект 1' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    key('End');
    expect(selection()).toEqual(['d']);
    unmount();
    render(<Table rows={rows} groupBy={groupBy} tableId="grp" />);
    expect(order()).toEqual(['c', 'd']);
  });

  it('a truncated cell gets its full text as a tooltip on hover, unless cellTitle is set', () => {
    render(<Table rows={[item('a', 'очень-длинное-имя', 1)]} />);
    const inner = within(rowOf('a')).getAllByRole('gridcell')[0]!.firstElementChild as HTMLElement;
    Object.defineProperty(inner, 'scrollWidth', { configurable: true, value: 300 });
    Object.defineProperty(inner, 'clientWidth', { configurable: true, value: 100 });
    fireEvent.mouseEnter(inner);
    expect(inner).toHaveAttribute('title', 'очень-длинное-имя');
  });
});
