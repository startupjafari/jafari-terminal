import {
  Children,
  Fragment,
  isValidElement,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import { cn } from '../lib/utils';

/*
 * Layout primitives of the console (apps/team-admin/REDESIGN.md).
 *
 * They exist so that no screen positions blocks by hand: equal columns, equal
 * heights, one gap, and free space that is always spread over the whole width
 * instead of collecting on the right.
 */

/** px of 1 rem tokens used below (the root font size is the browser default 16 px). */
const GAP_PX = 16;

/**
 * How many equal columns fit into the element: `floor((width + gap) / (min + gap))`,
 * between 1 and `max`. Without layout (jsdom) or before the first measure: `max`.
 */
function useFitColumns(ref: RefObject<HTMLElement | null>, minWidth: number, max: number): number {
  const [columns, setColumns] = useState(max);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = el.clientWidth;
      if (width === 0) return;
      const fit = Math.floor((width + GAP_PX) / (minWidth + GAP_PX));
      setColumns(Math.max(1, Math.min(max, fit)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, minWidth, max]);
  return columns;
}

/** Children as a flat list: fragments are opened, `null` / `false` dropped. */
function flatten(children: ReactNode): ReactNode[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment
      ? flatten(child.props.children)
      : [child],
  );
}

/**
 * `count` items in rows of at most `columns`, as evenly as possible: 8 in 4 columns
 * is 4 + 4, 6 is 3 + 3, 5 is 3 + 2, 7 is 4 + 3. Never «4 + 1».
 */
export function balancedRows(count: number, columns: number): number[] {
  if (count <= 0) return [];
  const rows = Math.ceil(count / Math.max(1, columns));
  const base = Math.floor(count / rows);
  const extra = count % rows;
  return Array.from({ length: rows }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface PanelGridProps {
  children: ReactNode;
  /** The most columns in a row (default 2). */
  columns?: 1 | 2 | 3 | 4 | 5 | 6;
  /** A column narrower than this (px) drops the column count (default 320). */
  minWidth?: number;
  /**
   * `true` — the grid takes the free height of the page column and its LAST row
   * stretches to the bottom gutter (a short page ends with cards that reach the
   * bottom, not with a void under them).
   */
  fill?: boolean;
  className?: string;
}

/**
 * Cards in equal columns. Every row is its own grid of `1fr` tracks, so:
 * - cards of one row are equally wide and equally tall (`SectionPanel` and
 *   `MetricTile` are `h-full`);
 * - rows are balanced (`balancedRows`): there is never a lone orphan card next to a
 *   blank half — a shorter last row shares the full width between its cards;
 * - on a narrower window the column count drops (`minWidth`) and the rows are
 *   re-balanced, the cards never get narrower than `minWidth`.
 *
 * With an odd count in two columns the last card takes the whole row: put the widest
 * content (a table, a log) last.
 */
export function PanelGrid({
  children,
  columns = 2,
  minWidth = 320,
  fill = false,
  className,
}: PanelGridProps) {
  const ref = useRef<HTMLDivElement>(null);
  const fit = useFitColumns(ref, minWidth, columns);
  const items = flatten(children);
  const sizes = balancedRows(items.length, fit);
  // Each row as its slice of the flat list: [start, end).
  const rows = sizes.map((size, r) => {
    const start = sizes.slice(0, r).reduce((sum, n) => sum + n, 0);
    return items.slice(start, start + size);
  });
  return (
    <div
      ref={ref}
      data-slot="panel-grid"
      className={cn(
        'flex min-w-0 shrink-0 flex-col gap-(--panel-gap)',
        fill && 'flex-[1_0_auto]',
        className,
      )}
    >
      {rows.map((row, r) => (
        <div
          key={r}
          data-slot="panel-grid-row"
          className={cn(
            'grid min-w-0 gap-(--panel-gap)',
            fill && r === rows.length - 1 && 'flex-[1_0_auto]',
          )}
          style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
        >
          {row}
        </div>
      ))}
    </div>
  );
}

/**
 * A row of KPI tiles (`MetricTile`): `PanelGrid` with the tile defaults — up to four
 * in a row, at least 220 px each. 4 tiles are 4 → 2 + 2 → 1 column as the window
 * narrows; 6 tiles with `columns={3}` are 3 + 3.
 */
export function StatGrid({
  children,
  columns = 4,
  minWidth = 220,
  className,
}: Omit<PanelGridProps, 'fill'>) {
  return (
    <PanelGrid columns={columns} minWidth={minWidth} className={className}>
      {children}
    </PanelGrid>
  );
}

const SPLIT = {
  '1:1': 'minmax(0, 1fr) minmax(0, 1fr)',
  '2:1': 'minmax(0, 2fr) minmax(0, 1fr)',
  '1:2': 'minmax(0, 1fr) minmax(0, 2fr)',
} as const;

/**
 * Two panes side by side: equal halves by default, or the one documented fixed ratio
 * 2 : 1 (a list with its details, a table with a summary). Both panes are equally
 * tall. Narrower than `collapseBelow` px the panes stack at full width.
 */
export function SplitView({
  children,
  ratio = '1:1',
  collapseBelow = 720,
  fill = false,
  className,
}: {
  /** Exactly two children. */
  children: ReactNode;
  ratio?: keyof typeof SPLIT;
  collapseBelow?: number;
  /** Takes the free height of the page column. */
  fill?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Two columns need `collapseBelow` in total: each «column» of the fit is half of it.
  const fit = useFitColumns(ref, (collapseBelow - GAP_PX) / 2, 2);
  return (
    <div
      ref={ref}
      data-slot="split-view"
      className={cn(
        'grid min-w-0 shrink-0 gap-(--panel-gap)',
        fill && 'flex-[1_0_auto]',
        className,
      )}
      style={{ gridTemplateColumns: fit === 2 ? SPLIT[ratio] : 'minmax(0, 1fr)' }}
    >
      {children}
    </div>
  );
}

/**
 * Fields of a form in two equal columns that collapse into one when the form itself
 * (not the window) is narrower than 32 rem — a container query, so the same grid
 * works in a 512 px dialog (one column), a wide dialog and a settings panel (two).
 * A field that needs the whole row takes `className="col-span-full"`.
 * `columns={3}` adds a third column from 56 rem (wide settings panels).
 */
export function FormGrid({
  children,
  columns = 2,
  className,
}: {
  children: ReactNode;
  columns?: 1 | 2 | 3;
  className?: string;
}) {
  return (
    <div data-slot="form-grid" className="@container min-w-0">
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-x-4 gap-y-4',
          columns >= 2 && '@lg:grid-cols-2',
          columns === 3 && '@4xl:grid-cols-3',
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * The strip above a list: search first, then filters, on the left; actions and
 * counters on the right. Every control in it is 40 px tall by default — do not pass
 * `size` to buttons, fields or selects here. Wraps as a whole on a narrow window;
 * the right zone stays right-aligned.
 *
 * Widths: give the search `className="w-72"` (`ToolbarSearch` width) and each filter
 * select a fixed `w-48` / `w-56` — a filter must not change width with its value.
 */
export function Toolbar({
  children,
  actions,
  className,
}: {
  /** The left zone: search, then filters. */
  children?: ReactNode;
  /** The right zone: counters, secondary actions, the primary action last. */
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="toolbar"
      className={cn('flex min-w-0 shrink-0 flex-wrap items-center gap-2', className)}
    >
      {children}
      {actions && (
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          {actions}
        </div>
      )}
    </div>
  );
}

/** «12 of 40» / «12 groups» next to the toolbar's actions: muted, tabular figures. */
export function ToolbarCount({ children }: { children: ReactNode }) {
  return (
    <span className="px-1 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
      {children}
    </span>
  );
}

export interface DetailsItem {
  label: ReactNode;
  value: ReactNode;
  /** A technical value: mono font, may break anywhere. */
  mono?: boolean;
  /** Takes the whole row (a long value: a fingerprint, a command). */
  full?: boolean;
}

/**
 * Label / value pairs in an even grid.
 * - `layout="grid"` (default): equal columns, the caption above its value. The
 *   column count follows the list's own width (1 → 2 → 3, a container query), so
 *   all captions and all values sit on shared lines.
 * - `layout="rows"`: one pair per row, captions in a left column of a fixed share
 *   (2 : 3), rows divided by hairlines — for a narrow panel or a sheet.
 * A missing value is the caller's «—».
 */
export function DetailsList({
  items,
  columns = 3,
  layout = 'grid',
  className,
}: {
  items: readonly (DetailsItem | false | null | undefined)[];
  /** `grid`: the most columns (default 3). */
  columns?: 1 | 2 | 3 | 4;
  layout?: 'grid' | 'rows';
  className?: string;
}) {
  const shown = items.filter((item): item is DetailsItem => Boolean(item));
  if (layout === 'rows') {
    return (
      <dl data-slot="details-list" className={cn('flex min-w-0 flex-col', className)}>
        {shown.map((item, i) => (
          <div
            key={i}
            className="grid min-h-11 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-4 border-b border-border py-2 last:border-b-0"
          >
            <dt className="text-sm text-muted-foreground">{item.label}</dt>
            <dd className={cn('min-w-0 text-sm', item.mono && 'font-mono text-mono break-all')}>
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <div data-slot="details-list" className="@container min-w-0">
      <dl
        className={cn(
          'grid grid-cols-1 gap-x-6 gap-y-4',
          columns >= 2 && '@md:grid-cols-2',
          columns >= 3 && '@3xl:grid-cols-3',
          columns >= 4 && '@5xl:grid-cols-4',
          className,
        )}
      >
        {shown.map((item, i) => (
          <div key={i} className={cn('flex min-w-0 flex-col gap-1', item.full && 'col-span-full')}>
            <dt className="text-xs leading-4 text-muted-foreground">{item.label}</dt>
            <dd
              className={cn(
                'min-w-0 text-sm leading-5 break-words',
                item.mono && 'font-mono text-mono break-all',
              )}
            >
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
