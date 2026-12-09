import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { EmptyState } from './empty-state';
import { ErrorState } from './error-state';
import { LoadingState } from './loading-state';
import { Skeleton, SkeletonText } from './skeleton';
import {
  CardListSkeleton,
  ChartSkeleton,
  DetailsSkeleton,
  FormSkeleton,
  ListSkeleton,
  MetricGridSkeleton,
  TableSkeleton,
  TextSkeleton,
} from './skeletons';

const busy = () => screen.getByRole('status', { name: 'Загрузка…' });

describe('Skeleton', () => {
  it('is decorative and stops pulsing under reduced motion', () => {
    const { container } = render(<Skeleton className="h-3" />);
    const el = container.firstElementChild!;
    expect(el).toHaveAttribute('aria-hidden', 'true');
    expect(el.className).toContain('animate-pulse');
    expect(el.className).toContain('motion-reduce:animate-none');
  });

  it('SkeletonText holds one line of its type role', () => {
    const { container } = render(<SkeletonText role="caption" className="w-10" />);
    const el = container.firstElementChild!;
    expect(el.className).toContain('h-lh');
    expect(el.className).toContain('text-caption');
  });
});

describe('TableSkeleton', () => {
  it('draws the header and rows with the table tokens and the given columns', () => {
    const { container } = render(
      <TableSkeleton
        columns={[{ width: 200, grow: 1, maxWidth: 400 }, { width: 80, align: 'end' }, { grow: 2 }]}
        rows={5}
      />,
    );
    expect(busy()).toHaveAttribute('aria-busy', 'true');
    const head = container.querySelector('[data-skeleton-row="header"]')!;
    expect(head.className).toContain('h-(--h-table-header)');
    expect(head.className).toContain('border-b');
    const rows = container.querySelectorAll('[data-skeleton-row="row"]');
    expect(rows).toHaveLength(5);
    expect(rows[0]!.className).toContain('h-(--table-row-height)');
    // Rows have no lines between them, like DataTable's.
    expect(rows[0]!.className).not.toContain('border-b');
    const cells = rows[0]!.querySelectorAll<HTMLElement>('[data-skeleton-cell]');
    expect(cells).toHaveLength(3);
    expect(cells[0]!.style.flex).toBe('1 0 200px');
    expect(cells[0]!.style.maxWidth).toBe('400px');
    expect(cells[1]!.style.flex).toBe('0 0 80px');
    expect(cells[1]!.className).toContain('justify-end');
    expect(cells[2]!.style.flex).toBe('2 1 0px');
    // DataTable's cell padding: 8 px, `--pad-x` at the outer edges.
    expect(cells[0]!.className).toContain('first:pl-(--pad-x)');
  });

  it('takes explicit row heights and cell styles, and can drop the header', () => {
    const { container } = render(
      <TableSkeleton
        header={false}
        rows={2}
        rowHeight={40}
        columns={[{ style: { flex: '0 0 123px' }, className: 'px-9' }]}
      />,
    );
    expect(container.querySelector('[data-skeleton-row="header"]')).toBeNull();
    const row = container.querySelector<HTMLElement>('[data-skeleton-row="row"]')!;
    expect(row.style.height).toBe('40px');
    const cell = row.querySelector<HTMLElement>('[data-skeleton-cell]')!;
    expect(cell.style.flex).toBe('0 0 123px');
    expect(cell.className).toContain('px-9');
  });

  it('a number of columns shares the row equally', () => {
    const { container } = render(<TableSkeleton columns={3} rows={1} header={false} />);
    const cells = container.querySelectorAll<HTMLElement>('[data-skeleton-cell]');
    expect([...cells].map((c) => c.style.flex)).toEqual(['1 1 0px', '1 1 0px', '1 1 0px']);
  });
});

describe('structural skeletons', () => {
  it('DetailsSkeleton: sections of label/value pairs, padding optional', () => {
    const { container } = render(<DetailsSkeleton rows={3} sections={2} padded={false} />);
    expect(container.querySelectorAll('[data-skeleton-section]')).toHaveLength(2);
    expect(busy().className).not.toContain('p-(--panel-pad)');
    // 2 sections × (1 caption + 3 × 2 pair lines)
    expect(container.querySelectorAll('[data-slot="skeleton-text"]')).toHaveLength(14);
  });

  it('MetricGridSkeleton: MetricCard tiles in equal columns', () => {
    const { container } = render(<MetricGridSkeleton count={3} sparkline />);
    const cards = container.querySelectorAll('[data-skeleton-card]');
    expect(cards).toHaveLength(3);
    expect(cards[0]!.className).toContain('p-3');
    expect(cards[0]!.className).toContain('rounded-xl');
    const grid = container.querySelector<HTMLElement>('[data-skeleton-grid]')!;
    expect(grid.style.gridTemplateColumns).toContain('/ 3');
    render(<MetricGridSkeleton count={2} cols="auto" />);
    const auto = document.querySelectorAll<HTMLElement>('[data-skeleton-grid]')[1]!;
    expect(auto.style.gridTemplateColumns).toContain('auto-fill');
  });

  it('FormSkeleton: stacked fields or settings rows', () => {
    const { container, rerender } = render(<FormSkeleton fields={3} />);
    expect(container.querySelectorAll('[data-skeleton-field]')).toHaveLength(3);
    rerender(<FormSkeleton fields={2} layout="rows" />);
    const fields = container.querySelectorAll('[data-skeleton-field]');
    expect(fields).toHaveLength(2);
    expect(fields[0]!.className).toContain('min-h-14');
  });

  it('ListSkeleton: ListRow rows or sidebar-tree rows', () => {
    const { container, rerender } = render(<ListSkeleton rows={4} />);
    const rows = container.querySelectorAll('[data-skeleton-row]');
    expect(rows).toHaveLength(4);
    expect(rows[0]!.className).toContain('h-(--table-row-height)');
    rerender(<ListSkeleton rows={2} variant="tree" />);
    expect(container.querySelector('[data-skeleton-row]')!.className).toContain(
      'h-(--h-sidebar-row)',
    );
  });

  it('one status per skeleton (no nested live regions)', () => {
    render(
      <>
        <ChartSkeleton />
        <ChartSkeleton card />
        <TextSkeleton lines={4} />
        <CardListSkeleton cards={2} rows={2} />
      </>,
    );
    expect(screen.getAllByRole('status')).toHaveLength(4);
  });
});

describe('LoadingState', () => {
  it('inline / block spinner with a label', () => {
    const { rerender } = render(<LoadingState label="Читаем журнал…" />);
    expect(screen.getByRole('status')).toHaveTextContent('Читаем журнал…');
    rerender(<LoadingState variant="block" />);
    expect(screen.getByRole('status').className).toContain('justify-center');
  });

  it('rows: table-body skeleton rows without a header', () => {
    const { container } = render(<LoadingState variant="rows" rows={3} columns={2} />);
    expect(busy()).toBeInTheDocument();
    expect(container.querySelector('[data-skeleton-row="header"]')).toBeNull();
    expect(container.querySelectorAll('[data-skeleton-row="row"]')).toHaveLength(3);
  });
});

describe('EmptyState', () => {
  it('compact block: title, description, one action, centred', () => {
    render(
      <EmptyState
        icon={<svg />}
        title="Контейнеров нет"
        description="Запустите контейнер."
        action={<button type="button">Создать</button>}
      />,
    );
    const block = screen.getByText('Контейнеров нет').closest('[data-empty-state]')!;
    expect(block).toHaveAttribute('data-empty-state', 'empty');
    expect(block.className).toContain('justify-center');
    expect(block.className).toContain('flex-1');
    expect(screen.getByRole('button', { name: 'Создать' })).toBeInTheDocument();
  });

  it('defaults to «Нет данных»', () => {
    render(<EmptyState />);
    expect(screen.getByRole('heading', { name: 'Нет данных' })).toBeInTheDocument();
  });

  it('filtered: «Ничего не найдено» with a reset action', () => {
    const reset = vi.fn();
    render(<EmptyState kind="filtered" onResetFilter={reset} />);
    expect(screen.getByRole('heading', { name: 'Ничего не найдено' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(reset).toHaveBeenCalled();
  });
});

describe('ErrorState', () => {
  it('block: centred like EmptyState, details collapsed, retry', () => {
    const retry = vi.fn();
    render(<ErrorState title="Docker не отвечает" details="exit 125" onRetry={retry} />);
    const alert = screen.getByRole('alert');
    expect(alert.className).toContain('justify-center');
    expect(alert.querySelector('details')).not.toHaveAttribute('open');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalled();
  });

  it('inline: a strip with the message', () => {
    render(<ErrorState variant="inline" message="Таймаут" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Таймаут');
    expect(screen.getByRole('alert').className).toContain('border-destructive/30');
  });
});
