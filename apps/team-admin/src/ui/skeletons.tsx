import { Fragment, type CSSProperties, type ReactNode } from 'react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Skeleton, SkeletonText } from './skeleton';

/**
 * Скелетоны-повторы структуры (унификация v4, ADR-0037; правила — docs/design/STATES.md).
 * Заглушка рисует ту же сетку, что и загружаемый компонент: те же высоты шапки/строк
 * (`--h-table-header`, `--table-row-height`), те же колонки и ширины, те же поля плашки,
 * высоты строк текста — по межстрочному его роли (`SkeletonText`, `h-lh`). После загрузки
 * ничего не сдвигается. Все размеры — токены, поэтому плотность и `uiScale` учтены сами.
 * Все — `role="status"` + `aria-busy`, текст для читалки — «Загрузка…»; пульсация гаснет
 * при `prefers-reduced-motion`.
 *
 * Правило выбора: таблица → `TableSkeleton` с колонками таблицы (DataTable рисует его
 * сам по своим колонкам при `loading`), сведения → `DetailsSkeleton`, KPI →
 * `MetricGridSkeleton`, график → `ChartSkeleton`, форма → `FormSkeleton`, лог/код →
 * `TextSkeleton`, список строк (`ListRow`, дерево) → `ListSkeleton`, стопка плашек-групп
 * (настройки) → `CardListSkeleton`. Спиннер (`LoadingState inline`) — только для
 * действий и обновления уже показанных данных.
 *
 * `padded` (по умолчанию `true`) — свои поля `--panel-pad`, для тела плашки без полей.
 * Внутри `Panel padded` передайте `padded={false}`, иначе поля удвоятся.
 */

function Busy({
  className,
  style,
  label,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  label?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label ?? t('ui.loading')}
      data-slot="skeleton-layout"
      className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden', className)}
      style={style}
    >
      {children}
    </div>
  );
}

/** Varied bar widths so a skeleton reads as text, not as a striped block. */
const BAR = ['w-3/4', 'w-1/2', 'w-2/3', 'w-5/12', 'w-7/12'] as const;
const bar = (i: number) => BAR[i % BAR.length]!;

// ---------------------------------------------------------------------------- Table

/**
 * Column of a table skeleton, laid out as DataTable lays its columns out: `width` is the
 * basis (px), `grow` the share of the free width, `maxWidth` the cap of a growing column.
 * Only `grow` (no width) — a share of the whole row. `style`/`className` override the
 * computed cell (DataTable passes its own `cellStyle` and padding, so the cells match).
 */
export interface SkeletonColumn {
  width?: number;
  grow?: number;
  maxWidth?: number;
  /** `end` — a right-aligned (numeric) column: the bar sits at the right. */
  align?: 'start' | 'center' | 'end';
  style?: CSSProperties;
  className?: string;
}

function colStyle(c: SkeletonColumn): CSSProperties {
  if (c.style) return c.style;
  if (c.width === undefined) return { flex: `${c.grow ?? 1} 1 0`, minWidth: 0 };
  const grow = c.grow ?? 0;
  const style: CSSProperties = { flex: `${grow} 0 ${c.width}px`, minWidth: 0 };
  if (grow > 0 && c.maxWidth !== undefined) style.maxWidth = c.maxWidth;
  return style;
}

/** DataTable's cell padding: 8 px, 12 px (`--pad-x`) at the row's outer edges. */
const CELL_PAD = 'px-2 first:pl-(--pad-x) last:pr-(--pad-x)';

/**
 * Таблица: шапка `--h-table-header` (фон карточки, нижняя линия — как у DataTable) +
 * строки `--table-row-height` без линий между строками, с теми же колонками и полями
 * ячеек. Строк столько, сколько задано; лишние обрезаются — заглушка заполняет тело
 * плашки и сама не прокручивается.
 */
export function TableSkeleton({
  columns = 4,
  rows = 24,
  header = true,
  rowHeight,
  headerHeight,
  label,
  className,
  style,
}: {
  columns?: number | SkeletonColumn[];
  rows?: number;
  /** Skeleton header row; `false` when the real header is drawn above (DataTable). */
  header?: boolean;
  /** Row height in px (DataTable's measured / `rowHeight` prop); default the token. */
  rowHeight?: number;
  headerHeight?: number;
  /** Screen-reader text; default «Загрузка…». */
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const cols: SkeletonColumn[] =
    typeof columns === 'number' ? Array.from({ length: columns }, () => ({ grow: 1 })) : columns;
  const row = (r: number, head: boolean) => (
    <div
      key={r}
      data-skeleton-row={head ? 'header' : 'row'}
      className={cn(
        'flex shrink-0',
        head ? 'border-b border-border bg-card text-caption' : 'text-body',
        head
          ? headerHeight === undefined && 'h-(--h-table-header)'
          : rowHeight === undefined && 'h-(--table-row-height)',
      )}
      style={
        head
          ? headerHeight !== undefined
            ? { height: headerHeight }
            : undefined
          : rowHeight !== undefined
            ? { height: rowHeight }
            : undefined
      }
    >
      {cols.map((c, i) => (
        <div
          key={i}
          data-skeleton-cell=""
          className={cn(
            'flex min-w-0 items-center overflow-hidden',
            c.className ?? CELL_PAD,
            c.align === 'end' && 'justify-end',
            c.align === 'center' && 'justify-center',
          )}
          style={colStyle(c)}
        >
          <Skeleton
            className={cn(
              'h-3',
              head ? 'w-1/2 opacity-60' : c.align === 'end' ? 'w-1/2' : bar(r + i * 2),
            )}
          />
        </div>
      ))}
    </div>
  );
  return (
    <Busy className={cn('flex-1', className)} style={style} label={label}>
      {header && row(-1, true)}
      {Array.from({ length: Math.max(0, rows) }, (_, i) => row(i, false))}
    </Busy>
  );
}

// ---------------------------------------------------------------------------- Details

/**
 * Сведения: как `PanelSection` + `<dl>` — подзаголовок caption, под ним пары
 * «подпись — значение» в сетке `[7rem | 1fr]` с промежутками `gap-x-3 gap-y-1`; высота
 * пары — строка `text-body`. Несколько секций — `sections`.
 */
export function DetailsSkeleton({
  rows = 8,
  sections = 1,
  title = true,
  padded = true,
  className,
}: {
  /** Pairs per section. */
  rows?: number;
  sections?: number;
  /** The section's caption heading line. */
  title?: boolean;
  padded?: boolean;
  className?: string;
}) {
  return (
    <Busy className={cn('gap-4', padded && 'p-(--panel-pad)', className)}>
      {Array.from({ length: Math.max(1, sections) }, (_, s) => (
        <div key={s} data-skeleton-section="" className="flex shrink-0 flex-col gap-2">
          {title && <SkeletonText role="caption" className="w-28" barClassName="opacity-70" />}
          <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1">
            {Array.from({ length: rows }, (_, i) => (
              <Fragment key={i}>
                <SkeletonText className={i % 2 ? 'w-2/3' : 'w-5/6'} barClassName="opacity-70" />
                <SkeletonText className={bar(i + s)} />
              </Fragment>
            ))}
          </div>
        </div>
      ))}
    </Busy>
  );
}

// ---------------------------------------------------------------------------- KPI

function gridColumns(cols: number | 'auto'): string {
  if (cols === 'auto') return 'repeat(auto-fill, minmax(min(100%, 10rem), 1fr))';
  if (cols <= 1) return 'minmax(0, 1fr)';
  // PanelGrid's formula: equal columns minus the gaps, wrapping below `--panel-min-w`.
  return `repeat(auto-fit, minmax(max(var(--panel-min-w), calc((100% - ${cols - 1} * var(--panel-gap)) / ${cols})), 1fr))`;
}

/**
 * KPI: `count` плиток `MetricCard` (рамка, `--r-lg`, поля 12 px, строка подписи
 * `--h-xs`, значение — строка `text-title`, вторая строка caption, спарклайн 24 px)
 * в сетке `cols` колонок, как `PanelGrid rows="auto"`; `cols="auto"` — авто-сетка
 * по 10rem, как ряд KPI в «Обзоре».
 */
export function MetricGridSkeleton({
  count = 4,
  cols = count,
  secondary = true,
  sparkline = false,
  className,
}: {
  count?: number;
  cols?: number | 'auto';
  /** The card's second (caption) line. */
  secondary?: boolean;
  /** A 24 px sparkline under the value. */
  sparkline?: boolean;
  className?: string;
}) {
  return (
    <Busy className={cn('shrink-0', className)}>
      <div
        data-skeleton-grid=""
        className="grid min-w-0 gap-(--panel-gap)"
        style={{ gridTemplateColumns: gridColumns(cols) }}
      >
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            data-skeleton-card=""
            className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card p-3"
          >
            <div className="flex min-h-(--h-xs) items-center">
              <SkeletonText role="caption" className="w-1/2" barClassName="opacity-70" />
            </div>
            <SkeletonText role="title" className="w-2/3" barClassName="h-4" />
            {secondary && <SkeletonText role="caption" className={bar(i)} />}
            {sparkline && <Skeleton className="h-6 w-full" />}
          </div>
        ))}
      </div>
    </Busy>
  );
}

// ---------------------------------------------------------------------------- Chart

/**
 * График: область графика во всю свободную высоту (не ниже 120 px, как тело
 * `ChartCard`) + строка легенды. `card` — целая плитка `ChartCard` (рамка, поля 12 px,
 * шапка `--h-xs`), когда неизвестен даже заголовок.
 */
export function ChartSkeleton({
  legend = true,
  card = false,
  padded = true,
  className,
}: {
  legend?: boolean;
  card?: boolean;
  padded?: boolean;
  className?: string;
}) {
  if (card) {
    return (
      <Busy className={cn('flex-1 gap-2 rounded-xl border border-border bg-card p-3', className)}>
        <div className="flex min-h-(--h-xs) items-center gap-3">
          <SkeletonText role="heading" className="w-32" />
          {legend && <SkeletonText role="caption" className="ml-auto w-24" />}
        </div>
        <Skeleton className="min-h-30 w-full flex-1" />
      </Busy>
    );
  }
  return (
    <Busy className={cn('flex-1 gap-2', padded && 'p-(--panel-pad)', className)}>
      <Skeleton className="min-h-30 w-full flex-1" />
      {legend && (
        <div className="flex gap-3">
          <SkeletonText role="caption" className="w-16" />
          <SkeletonText role="caption" className="w-16" />
          <SkeletonText role="caption" className="w-16" />
        </div>
      )}
    </Busy>
  );
}

// ---------------------------------------------------------------------------- Form

/** Settings rows (`Row` of the settings window), no status wrapper of their own. */
function SettingRows({ count }: { count: number }) {
  return Array.from({ length: count }, (_, i) => (
    <div
      key={i}
      data-skeleton-field=""
      className="flex min-h-14 shrink-0 items-center justify-between gap-x-6 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <SkeletonText role="label" className={i % 2 ? 'w-40' : 'w-52'} />
        <SkeletonText role="caption" className="w-2/3" barClassName="opacity-70" />
      </div>
      <Skeleton className="h-(--h-control) w-40 shrink-0 rounded-lg" />
    </div>
  ));
}

/**
 * Форма. `stacked` (по умолчанию) — как `Field`: подпись (строка `text-label`) над полем
 * `--h-control`, 4 px между ними; `columns={2}` — двухколоночная сетка формы-настроек.
 * `rows` — строки настроек (`Row` окна настроек): подпись и подсказка слева, контрол
 * `--h-control` справа, не ниже 56 px, линии между строками.
 */
export function FormSkeleton({
  fields = 4,
  layout = 'stacked',
  columns = 1,
  padded = true,
  className,
}: {
  fields?: number;
  layout?: 'stacked' | 'rows';
  columns?: 1 | 2;
  padded?: boolean;
  className?: string;
}) {
  if (layout === 'rows') {
    return (
      <Busy className={cn('divide-y divide-border', className)}>
        <SettingRows count={fields} />
      </Busy>
    );
  }
  return (
    <Busy className={cn(padded && 'p-(--panel-pad)', className)}>
      <div
        className={cn(
          'grid gap-x-6 gap-y-4',
          columns === 2 ? 'grid-cols-2' : 'grid-cols-[minmax(0,1fr)]',
        )}
      >
        {Array.from({ length: fields }, (_, i) => (
          <div key={i} data-skeleton-field="" className="flex min-w-0 flex-col gap-1">
            <SkeletonText role="label" className="w-32" barClassName="opacity-70" />
            <Skeleton className="h-(--h-control) w-full rounded-lg" />
          </div>
        ))}
      </div>
    </Busy>
  );
}

// ---------------------------------------------------------------------------- Text

/** Лог / код / вывод команды: моноширинные строки (`text-mono`) встык во всю высоту. */
export function TextSkeleton({
  lines = 30,
  padded = true,
  className,
}: {
  lines?: number;
  padded?: boolean;
  className?: string;
}) {
  const widths = ['w-11/12', 'w-3/4', 'w-5/6', 'w-2/3', 'w-full', 'w-1/2'];
  return (
    <Busy className={cn('flex-1 font-mono', padded && 'p-(--panel-pad)', className)}>
      {Array.from({ length: lines }, (_, i) => (
        <SkeletonText
          key={i}
          role="mono"
          className={cn('shrink-0', widths[i % widths.length])}
          barClassName="h-2.5"
        />
      ))}
    </Busy>
  );
}

// ---------------------------------------------------------------------------- List

/**
 * Список строк. `list` (по умолчанию) — строки `ListRow`: `--table-row-height`, поля
 * `--pad-x`, иконка 16 px, без промежутков; `tree` — строки дерева боковой панели
 * `--h-sidebar-row`. `trailing` — место под бейдж/кнопку справа.
 */
export function ListSkeleton({
  rows = 12,
  variant = 'list',
  icon = true,
  trailing = false,
  className,
}: {
  rows?: number;
  variant?: 'list' | 'tree';
  icon?: boolean;
  trailing?: boolean;
  className?: string;
}) {
  return (
    <Busy className={className}>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          data-skeleton-row="row"
          className={cn(
            'flex shrink-0 items-center gap-2 px-(--pad-x)',
            variant === 'tree' ? 'h-(--h-sidebar-row)' : 'h-(--table-row-height)',
          )}
        >
          {icon && <Skeleton className="size-(--icon) shrink-0 rounded-sm" />}
          <div className="flex min-w-0 flex-1">
            <Skeleton className={cn('h-3', i % 3 === 0 ? 'w-2/3' : 'w-1/2')} />
          </div>
          {trailing && <Skeleton className="h-3 w-10 shrink-0" />}
        </div>
      ))}
    </Busy>
  );
}

// ---------------------------------------------------------------------------- Cards

/**
 * Стопка плашек-групп (окно настроек, страницы из нескольких `Panel`): у каждой шапка
 * `--h-toolbar` с заголовком и строкой пояснения, под ней `rows` строк настроек.
 */
export function CardListSkeleton({
  cards = 3,
  rows = 3,
  className,
}: {
  cards?: number;
  rows?: number;
  className?: string;
}) {
  return (
    <Busy className={cn('gap-(--panel-gap) overflow-visible', className)}>
      {Array.from({ length: cards }, (_, i) => (
        <div
          key={i}
          data-skeleton-card=""
          className="flex shrink-0 flex-col overflow-hidden rounded-xl bg-card ring-1 ring-border"
        >
          <div className="flex min-h-(--h-toolbar) flex-col justify-center border-b border-border px-4 py-2">
            <SkeletonText role="heading" className={i % 2 ? 'w-40' : 'w-48'} />
            <SkeletonText role="caption" className="w-2/3" barClassName="opacity-70" />
          </div>
          <div className="flex flex-col divide-y divide-border">
            <SettingRows count={rows} />
          </div>
        </div>
      ))}
    </Busy>
  );
}
