import type { ReactNode } from 'react';
import { Card } from './card';
import { cn } from '../lib/utils';

/**
 * Панель раздела: шапка с заголовком и пояснением, под ней содержимое.
 *
 * `subtitle` обязателен намеренно. Панель сводки показывает агрегат, и без строки
 * «зачем это тут» читатель видит цифры, но не знает, какое решение по ним принимать.
 * Одно предложение в шапке дешевле любой документации.
 *
 * `gap-0 py-0` у карточки: содержимое рисует свои отступы, иначе между линией шапки
 * и графиком остаётся лишняя полоса.
 */
export function SectionPanel({
  title,
  subtitle,
  actions,
  bodyClassName,
  className,
  children,
}: {
  title: ReactNode;
  subtitle: ReactNode;
  /** Управление справа в шапке: переключатель периода, ссылка «все». */
  actions?: ReactNode;
  bodyClassName?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={cn('gap-0 py-0', className)}>
      {/* v4: the same insets as a Panel — `--pad-x` in the header, `--panel-pad` in the
          body; the header's controls are the bar's `--h-control`, centred. */}
      <div className="flex min-h-(--h-toolbar) shrink-0 items-center gap-3 border-b border-border px-(--pad-x) py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-heading">{title}</p>
          <p className="truncate text-caption text-muted-foreground">{subtitle}</p>
        </div>
        {actions !== undefined && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className={cn('min-h-0 flex-1 p-(--panel-pad)', bodyClassName)}>{children}</div>
    </Card>
  );
}
