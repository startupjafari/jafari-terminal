import type { HTMLAttributes, ReactNode } from 'react';

import { cn } from '../lib/utils';
import { ControlSizeProvider } from './control-size-context';

/**
 * Строка собственного списка (не таблицы) — унификация v4, ADR-0037. Та же высота,
 * поля, наведение и выделение, что у строки DataTable: `--table-row-height`,
 * `px-(--pad-x)`, наведение `bg-accent`, выбранная — `bg-selection` во всю ширину без
 * зазоров и без скругления (строки встык). Контролы внутри строки — размер строки
 * (`--h-control-row`) через ControlSizeProvider. Где данные табличные — DataTable.
 */
export interface ListRowProps extends HTMLAttributes<HTMLDivElement> {
  selected?: boolean;
  /** Leading icon (16 px). */
  icon?: ReactNode;
  /** Trailing controls/badges, right-aligned. */
  trailing?: ReactNode;
  disabled?: boolean;
}

export function ListRow({
  selected = false,
  icon,
  trailing,
  disabled = false,
  className,
  children,
  ...rest
}: ListRowProps) {
  return (
    <div
      data-slot="list-row"
      aria-selected={rest.role === 'option' || rest.role === 'row' ? selected : undefined}
      data-selected={selected || undefined}
      aria-disabled={disabled || undefined}
      className={cn(
        'group/row flex h-(--table-row-height) min-w-0 shrink-0 items-center gap-2 px-(--pad-x) text-body outline-none select-none',
        'hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        selected && 'bg-selection hover:bg-selection',
        disabled && 'pointer-events-none opacity-50',
        className,
      )}
      {...rest}
    >
      <ControlSizeProvider size="sm">
        {icon !== undefined && (
          <span className="flex size-(--icon) shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-(--icon)">
            {icon}
          </span>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2 truncate">{children}</div>
        {trailing !== undefined && (
          <div className="flex shrink-0 items-center gap-1">{trailing}</div>
        )}
      </ControlSizeProvider>
    </div>
  );
}
