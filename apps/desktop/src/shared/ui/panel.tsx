import type { HTMLAttributes, ReactNode } from 'react';

import { cn } from '../lib/utils';
import { ControlSizeProvider } from './control-size-context';

/**
 * Плашка (ADR-0035 §8): рабочая область раздела — таблица, панель подробностей,
 * инспектор, форма, график — лежит на карточке с рамкой и скруглением, с полями
 * `--panel-inset` от краёв рабочей области и `--panel-gap` между соседями.
 *
 *   <PanelLayout>                       // поля вокруг, промежутки между плашками
 *     <Panel title="Контейнеры" actions={…}>  <DataTable … />  </Panel>
 *     <Panel title="Сведения" padded>  …  </Panel>
 *   </PanelLayout>
 *
 * Внутри `SplitPane gap` — каждая половина своя плашка. Таблица внутри плашки
 * получает фон карточки (`--dt-bg`), закреплённая колонка не «просвечивает».
 * Не вкладывайте плашку в плашку: внутри — секции с заголовком (`PanelSection`).
 */
export interface PanelProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** Заголовок в шапке плашки (шапка рисуется, если есть title или actions). */
  title?: ReactNode;
  /** Пояснение под заголовком или счётчик рядом с ним. */
  description?: ReactNode;
  /** Кнопки шапки справа: одна главная (primary), остальные второстепенные. */
  actions?: ReactNode;
  /** Полоса под шапкой: поиск, фильтры (обычно `Toolbar` без рамки). */
  toolbar?: ReactNode;
  /** Нижняя строка: счётчики, итоги. */
  footer?: ReactNode;
  /** Поля внутри тела (`--panel-gap`); без них — для таблиц и списков во всю ширину. */
  padded?: boolean;
  /** Тело прокручивается само (формы, сведения); таблица прокручивает себя сама. */
  scroll?: boolean;
  bodyClassName?: string;
  children?: ReactNode;
}

export function Panel({
  title,
  description,
  actions,
  toolbar,
  footer,
  padded = false,
  scroll = false,
  className,
  bodyClassName,
  children,
  ...rest
}: PanelProps) {
  const head = title !== undefined || actions !== undefined;
  return (
    <section
      data-slot="panel"
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl bg-card ring-1 ring-border [--dt-bg:var(--card)]',
        className,
      )}
      {...rest}
    >
      {head && (
        <header
          data-slot="panel-header"
          // `--h-toolbar` = `--h-control` + 4 px above and below: the actions (no `size`)
          // sit centred, as in a Toolbar.
          className="flex min-h-(--h-toolbar) shrink-0 items-center gap-2 border-b border-border px-(--pad-x) py-1"
        >
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            {title !== undefined && <h3 className="truncate text-heading">{title}</h3>}
            {description !== undefined && (
              <span className="min-w-0 truncate text-caption text-muted-foreground">
                {description}
              </span>
            )}
          </div>
          {actions !== undefined && (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          )}
        </header>
      )}
      {toolbar !== undefined && (
        <div data-slot="panel-toolbar" className="shrink-0 border-b border-border">
          {toolbar}
        </div>
      )}
      <div
        data-slot="panel-body"
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col',
          padded && 'p-(--panel-gap)',
          scroll && 'overflow-y-auto',
          bodyClassName,
        )}
      >
        {children}
      </div>
      {footer !== undefined && (
        <footer
          data-slot="panel-footer"
          // The same bar height as the header and a Toolbar: a footer with a button and
          // one with counters only are one height.
          className="flex min-h-(--h-toolbar) shrink-0 items-center gap-3 border-t border-border px-(--pad-x) py-1 text-caption text-muted-foreground"
        >
          {footer}
        </footer>
      )}
    </section>
  );
}

/** Рабочая область с плашками: поля `--panel-inset`, промежутки `--panel-gap`. */
export function PanelLayout({
  direction = 'column',
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { direction?: 'row' | 'column' }) {
  return (
    <div
      data-slot="panel-layout"
      className={cn(
        'flex min-h-0 min-w-0 flex-1 gap-(--panel-gap) p-(--panel-inset)',
        direction === 'row' ? 'flex-row' : 'flex-col',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/** Секция внутри плашки: подзаголовок caption и содержимое (вместо вложенной плашки). */
export function PanelSection({
  title,
  actions,
  className,
  children,
}: {
  title: ReactNode;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div data-slot="panel-section" className={cn('flex flex-col gap-2', className)}>
      <div className="flex min-h-(--h-control-row) items-center gap-2">
        <h4 className="min-w-0 flex-1 truncate text-caption font-medium text-muted-foreground">
          {title}
        </h4>
        {/* A sub-heading line: its controls are row-sized, as in a table row. */}
        {actions !== undefined && <ControlSizeProvider size="sm">{actions}</ControlSizeProvider>}
      </div>
      {children}
    </div>
  );
}
