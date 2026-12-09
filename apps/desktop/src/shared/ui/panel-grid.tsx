import type { CSSProperties, HTMLAttributes } from 'react';

import { cn } from '../lib/utils';

/**
 * Сетка равнозначных плашек (унификация v4, ADR-0037): рабочая область делится поровну
 * с учётом промежутков `--panel-gap`, без фиксированных ширин.
 *
 *   cols 1 → 100 %, 2 → 50/50, 3 → 33,33 × 3, 4 → 25 × 4, '2x2' → 2 колонки × 2 строки.
 *
 * Колонка не уже `--panel-min-w`. Узкое окно не даёт несимметричных рядов «3 + 1» или
 * «2 + 1»: раскладка переходит на следующую симметричную ступень целиком —
 *
 *   4 → 2 × 2 → 1 колонка;  3 → 1 колонка;  2 и '2x2' → 1 колонка.
 *
 * Ступень выбирается чистым CSS (clamp по ширине сетки), без замеров и без скачка после
 * первого кадра. Плашек меньше, чем колонок, — пустые колонки схлопываются (auto-fit), и
 * плашки делят ширину поровну между собой.
 *
 * Строки по умолчанию делят высоту поровну (`fill`) и не ниже `--panel-min-h`; если строкам
 * тесно — прокручивается сама сетка, а не окно. `rows="auto"` — строки по содержимому
 * (карточки KPI над таблицей): такая сетка не растягивается и не прокручивается сама.
 * Поля вокруг сетки даёт родитель (`PanelLayout`) или `inset`.
 */
export type PanelGridCols = 1 | 2 | 3 | 4 | '2x2';

export interface PanelGridProps extends HTMLAttributes<HTMLDivElement> {
  cols: PanelGridCols;
  /** `fill` (default): rows share the height; `auto`: rows size to content. */
  rows?: 'fill' | 'auto';
  /** Own `--panel-inset` padding (when not inside a PanelLayout). */
  inset?: boolean;
}

/**
 * One of `n` equal columns: the gaps taken out first. Half a pixel less, so rounding
 * never makes `n` columns one hair too wide to fit and drops one into the next row.
 */
const share = (n: number) => `calc((100% - ${n - 1} * var(--panel-gap)) / ${n} - 0.5px)`;
/** The width `n` columns of `--panel-min-w` need, gaps included. */
const needs = (n: number) => `(${n} * var(--panel-min-w) + ${n - 1} * var(--panel-gap))`;
/**
 * The column's least width: `share(n)` while `n` columns fit, otherwise `fallback` (a
 * wider column — fewer per row). `(needs − 100 %) × 999` is ≤ 0 when they fit (clamp
 * takes its minimum) and huge when they do not (clamp takes its maximum).
 */
const step = (n: number, fallback: string) =>
  `clamp(${share(n)}, calc((${needs(n)} - 100%) * 999), ${fallback})`;

/** `grid-template-columns` of a PanelGrid (exported for tests). */
export function panelGridTemplate(cols: PanelGridCols): string {
  if (cols === 1) return 'minmax(0, 1fr)';
  const least =
    cols === 4
      ? step(4, step(2, '100%')) // 4 → 2×2 → 1
      : step(cols === '2x2' ? 2 : cols, '100%'); // 3 → 1, 2 → 1
  return `repeat(auto-fit, minmax(min(${least}, 100%), 1fr))`;
}

export function PanelGrid({
  cols,
  rows = 'fill',
  inset = false,
  className,
  style,
  children,
  ...rest
}: PanelGridProps) {
  const grid: CSSProperties = {
    gridTemplateColumns: panelGridTemplate(cols),
    gridAutoRows: rows === 'fill' ? 'minmax(var(--panel-min-h), 1fr)' : 'auto',
    ...style,
  };
  return (
    <div
      data-slot="panel-grid"
      data-cols={cols}
      data-rows={rows}
      className={cn(
        'grid min-w-0 gap-(--panel-gap)',
        // `fill`: takes the column's free height and scrolls itself when its rows are
        // squeezed below `--panel-min-h`; `auto`: its own height, never squeezed.
        rows === 'fill' ? 'min-h-0 flex-1 overflow-y-auto' : 'shrink-0',
        inset && 'p-(--panel-inset)',
        className,
      )}
      style={grid}
      {...rest}
    >
      {children}
    </div>
  );
}
