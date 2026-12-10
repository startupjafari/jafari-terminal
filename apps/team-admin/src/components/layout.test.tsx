import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { DataTable, type Column } from './data-table';
import { PanelGrid, balancedRows } from './layout';

describe('balancedRows', () => {
  it('spreads items over rows as evenly as possible', () => {
    expect(balancedRows(8, 4)).toEqual([4, 4]);
    expect(balancedRows(6, 4)).toEqual([3, 3]);
    expect(balancedRows(5, 4)).toEqual([3, 2]);
    expect(balancedRows(7, 4)).toEqual([4, 3]);
    expect(balancedRows(3, 2)).toEqual([2, 1]);
    expect(balancedRows(4, 4)).toEqual([4]);
    expect(balancedRows(0, 4)).toEqual([]);
  });
});

describe('PanelGrid', () => {
  it('lays children out in balanced rows of equal tracks and opens fragments', () => {
    const { container } = render(
      <PanelGrid columns={4}>
        <div>a</div>
        <>
          <div>b</div>
          <div>c</div>
        </>
        {null}
        <div>d</div>
        <div>e</div>
      </PanelGrid>,
    );
    const rows = [...container.querySelectorAll<HTMLElement>('[data-slot="panel-grid-row"]')];
    expect(rows.map((r) => r.children.length)).toEqual([3, 2]);
    expect(rows[0]!.style.gridTemplateColumns).toMatch(/^repeat\(3, /);
    expect(rows[1]!.style.gridTemplateColumns).toMatch(/^repeat\(2, /);
  });
});

interface Row {
  id: string;
  name: string;
  n: number;
}

const ROWS: Row[] = [
  { id: 'b', name: 'beta', n: 10 },
  { id: 'a', name: 'alpha', n: 2 },
  { id: 'c', name: 'gamma', n: 7 },
];

const COLUMNS: Column<Row>[] = [
  { id: 'name', header: 'Name', cell: (r) => r.name, sortValue: (r) => r.name },
  { id: 'n', header: 'Count', numeric: true, cell: (r) => r.n, sortValue: (r) => r.n },
];

const names = () =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]!.textContent);

describe('DataTable', () => {
  it('sorts by a column: ascending, descending, then the source order', async () => {
    const user = userEvent.setup();
    render(<DataTable caption="Rows" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(names()).toEqual(['beta', 'alpha', 'gamma']);

    const count = screen.getByRole('button', { name: 'Count' });
    await user.click(count);
    expect(names()).toEqual(['alpha', 'gamma', 'beta']);
    expect(screen.getByRole('columnheader', { name: 'Count' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    await user.click(count);
    expect(names()).toEqual(['beta', 'gamma', 'alpha']);
    await user.click(count);
    expect(names()).toEqual(['beta', 'alpha', 'gamma']);
  });

  it('keeps the header and shows the empty slot when there are no rows', () => {
    render(
      <DataTable
        caption="Rows"
        columns={COLUMNS}
        rows={[]}
        rowKey={(r) => r.id}
        empty={<p>Nothing matches</p>}
      />,
    );
    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument();
    expect(screen.getByText('Nothing matches')).toBeInTheDocument();
  });

  it('pages rows on the client', async () => {
    const user = userEvent.setup();
    render(
      <DataTable caption="Rows" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} pageSize={2} />,
    );
    expect(names()).toEqual(['beta', 'alpha']);
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(names()).toEqual(['gamma']);
  });
});
