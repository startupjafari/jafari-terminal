import type { CSSProperties, HTMLAttributes } from 'react';

import { cn } from '../lib/utils';

/**
 * Сетка равнозначных плашек (унификация v4, ADR-0037): рабочая область делится поровну
 * с учётом промежутков `--panel-gap`, без фиксированных ширин.
 *
 *   cols 1 → 100 %, 2 → 50/50, 3 → 33,33 × 3, 4 → 25 × 4, '2x2' → 2 колонки × 2 строки.
 *
 * Колонка не уже `--panel-min-w`: в узком окне лишние колонки переносятся в следующий
 * ряд (auto-fit), а не сжимаются до нечитаемых. Строки по умолчанию делят высоту поровну
 * (`fill`) и не ниже `--panel-min-h`; если строкам тесно — прокручивается сама сетка,
 * а не окно. `rows="auto"` — строки по содержимому (карточки KPI над таблицей).
 * Поля вокруг сетки даёт родитель (`PanelLayout`) или `inset`.
 */
export interface PanelGridProps extends HTMLAttributes<HTMLDivElement> {
  cols: 1 | 2 | 3 | 4 | '2x2';
  /** `fill` (default): rows share the height; `auto`: rows size to content. */
  rows?: 'fill' | 'auto';
  /** Own `--panel-inset` padding (when not inside a PanelLayout). */
  inset?: boolean;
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
  const n = cols === '2x2' ? 2 : cols;
  const grid: CSSProperties = {
    gridTemplateColumns:
      n === 1
        ? 'minmax(0, 1fr)'
        : `repeat(auto-fit, minmax(max(var(--panel-min-w), calc((100% - ${n - 1} * var(--panel-gap)) / ${n})), 1fr))`,
    gridAutoRows: rows === 'fill' ? 'minmax(var(--panel-min-h), 1fr)' : 'auto',
    ...style,
  };
  return (
    <div
      data-slot="panel-grid"
      data-cols={cols}
      className={cn(
        'grid min-h-0 min-w-0 gap-(--panel-gap)',
        rows === 'fill' ? 'flex-1 overflow-y-auto' : 'shrink-0',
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
