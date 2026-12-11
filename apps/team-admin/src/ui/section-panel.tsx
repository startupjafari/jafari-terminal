import type { ReactNode } from 'react';

import { cn } from '../lib/utils';
import { Card } from './card';

/**
 * A panel of a page (StudentHub section-panel): a header with the title and one
 * sentence of explanation, the content under it. THE card of the console — settings
 * blocks, detail blocks, charts, lists inside a `PanelGrid`.
 *
 * It stretches to the height of its grid row (`h-full` + a flex column), so panels in
 * one row are equally tall and their bodies start on one line. `flush` removes the
 * body padding for content that draws its own (a table, a list of rows with dividers).
 * `footer` is a strip at the bottom (the Save button of a settings block), pushed down
 * when the panel is taller than its content.
 */
export function SectionPanel({
  title,
  subtitle,
  icon,
  actions,
  footer,
  flush = false,
  bodyClassName,
  className,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  /** A lucide icon before the title (16 px, muted). */
  icon?: ReactNode;
  /** Controls on the right of the header: a period switch, a «see all» link, a button. */
  actions?: ReactNode;
  footer?: ReactNode;
  flush?: boolean;
  bodyClassName?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card data-slot="section-panel" className={cn('h-full gap-0 py-0', className)}>
      <div className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
        {icon && (
          <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4" aria-hidden>
            {icon}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm leading-5 font-semibold">{title}</h2>
          {subtitle && <p className="text-xs leading-4 text-muted-foreground">{subtitle}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', !flush && 'p-4', bodyClassName)}>
        {children}
      </div>
      {footer && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/40 px-4 py-3">
          {footer}
        </div>
      )}
    </Card>
  );
}
