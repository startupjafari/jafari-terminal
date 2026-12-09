import type { ReactNode } from 'react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Skeleton } from './skeleton';

/**
 * Скелетоны-повторы структуры (унификация v4, ADR-0037). Заглушка рисует ту же сетку,
 * что и загружаемый компонент: те же высоты шапки/строк (`--h-table-header`,
 * `--table-row-height`), те же колонки и ширины, те же поля плашки. После загрузки
 * ничего не сдвигается. Все — `role="status"` + `aria-busy`, текст для читалки — «Загрузка…».
 *
 * Правило выбора: таблица → `TableSkeleton` с колонками таблицы (DataTable рисует его
 * сам по своим колонкам при `loading`), сведения → `DetailsSkeleton`, KPI →
 * `MetricGridSkeleton`, график → `ChartSkeleton`, форма → `FormSkeleton`, лог/код →
 * `TextSkeleton`, список карточек → `ListSkeleton`. Спиннер (`LoadingState inline`) —
 * только для действий и обновления уже показанных данных.
 */

function Busy({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      role="status"
      aria-busy="true"
      data-slot="skeleton-layout"
      className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden', className)}
    >
      <span className="sr-only">{t('ui.loading')}</span>
      {children}
    </div>
  );
}

/** Column of a table skeleton: fixed `width` (px) or a share of the rest (`grow`). */
export interface SkeletonColumn {
  width?: number;
  grow?: number;
}

function colStyle(c: SkeletonColumn) {
  return c.width !== undefined
    ? { width: c.width, flex: '0 0 auto' }
    : { flex: `${c.grow ?? 1} 1 0`, minWidth: 0 };
}

/**
 * Таблица: шапка `--h-table-header` + строки `--table-row-height` с теми же колонками.
 * Строк столько, сколько влезет (лишние обрезаются), — заглушка заполняет тело плашки.
 */
export function TableSkeleton({
  columns = 4,
  rows = 24,
  header = true,
  className,
}: {
  columns?: number | SkeletonColumn[];
  rows?: number;
  header?: boolean;
  className?: string;
}) {
  const cols: SkeletonColumn[] =
    typeof columns === 'number' ? Array.from({ length: columns }, () => ({ grow: 1 })) : columns;
  const row = (key: number, isHead: boolean) => (
    <div
      key={key}
      className={cn(
        'flex shrink-0 items-center border-b border-border',
        isHead ? 'h-(--h-table-header)' : 'h-(--table-row-height)',
      )}
    >
      {cols.map((c, i) => (
        <div key={i} className="flex min-w-0 items-center px-(--pad-x)" style={colStyle(c)}>
          <Skeleton
            className={cn('h-3', isHead ? 'w-1/2 opacity-60' : i === 0 ? 'w-3/4' : 'w-2/3')}
          />
        </div>
      ))}
    </div>
  );
  return (
    <Busy className={cn('flex-1', className)}>
      {header && row(-1, true)}
      {Array.from({ length: rows }, (_, i) => row(i, false))}
    </Busy>
  );
}

/** Сведения: пары «подпись — значение» в две колонки, как PanelSection/dl. */
export function DetailsSkeleton({ rows = 8, className }: { rows?: number; className?: string }) {
  return (
    <Busy className={cn('gap-3 p-(--panel-pad)', className)}>
      <Skeleton className="h-4 w-1/3" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3">
          <Skeleton className="h-3 w-3/4 opacity-70" />
          <Skeleton className="h-3 w-full" />
        </div>
      ))}
    </Busy>
  );
}

/** KPI: `count` карточек `MetricCard` в сетке `cols` колонок (как PanelGrid rows="auto"). */
export function MetricGridSkeleton({
  count = 4,
  cols = count,
  className,
}: {
  count?: number;
  cols?: number;
  className?: string;
}) {
  return (
    <Busy className={className}>
      <div
        className="grid gap-(--panel-gap)"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            className="flex flex-col gap-2 rounded-xl bg-card p-(--panel-pad) ring-1 ring-border"
          >
            <Skeleton className="h-3 w-1/2 opacity-70" />
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-2 w-full" />
          </div>
        ))}
      </div>
    </Busy>
  );
}

/** График: область графика во всю свободную высоту + строка легенды. */
export function ChartSkeleton({ className }: { className?: string }) {
  return (
    <Busy className={cn('flex-1 gap-2 p-(--panel-pad)', className)}>
      <Skeleton fill className="min-h-24" />
      <div className="flex gap-3">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-3 w-16" />
      </div>
    </Busy>
  );
}

/** Форма: подпись над полем высотой `--h-control`. */
export function FormSkeleton({ fields = 4, className }: { fields?: number; className?: string }) {
  return (
    <Busy className={cn('gap-4 p-(--panel-pad)', className)}>
      {Array.from({ length: fields }, (_, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-3 w-32 opacity-70" />
          <Skeleton className="h-(--h-control) w-full" />
        </div>
      ))}
    </Busy>
  );
}

/** Лог / код / вывод команды: моноширинные строки разной длины во всю высоту. */
export function TextSkeleton({ lines = 30, className }: { lines?: number; className?: string }) {
  const widths = ['w-11/12', 'w-3/4', 'w-5/6', 'w-2/3', 'w-full', 'w-1/2'];
  return (
    <Busy className={cn('flex-1 gap-2 p-(--panel-pad)', className)}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn('h-3 shrink-0', widths[i % widths.length])} />
      ))}
    </Busy>
  );
}

/** Список строк (дерево, список источников): строки `--h-sidebar-row` с иконкой. */
export function ListSkeleton({ rows = 12, className }: { rows?: number; className?: string }) {
  return (
    <Busy className={cn('gap-0 py-1', className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-(--h-sidebar-row) shrink-0 items-center gap-2 px-(--pad-x)">
          <Skeleton className="size-(--icon) shrink-0 rounded-sm" />
          <Skeleton className={cn('h-3', i % 3 === 0 ? 'w-2/3' : 'w-1/2')} />
        </div>
      ))}
    </Busy>
  );
}
