import type { ReactNode } from 'react';

import { cn } from '../lib/utils';

export interface EmptyStateProps {
  /** Icon (lucide), drawn 18 px in a 32 px muted circle. */
  icon?: ReactNode;
  title: string;
  /** One or two sentences: why it is empty and what to do. */
  description?: ReactNode;
  /** Buttons (one primary action at most). `actions` is the same slot. */
  action?: ReactNode;
  actions?: ReactNode;
  /**
   * `true` (default) — takes the free height of a flex column and centres in it
   * (a panel, a table body). `false` — just its own height (inside a list, a card).
   */
  fill?: boolean;
  /** A dashed frame (a drop zone, «добавьте первый…» in a large empty page). */
  bordered?: boolean;
  className?: string;
}

// Universal empty / «nothing found» state (docs/FRONTEND_RULES.md §9, ТЗ §35): compact —
// a small icon, a heading, a line of text and the action; padding 16–24 px, never a
// giant vertical void with a 48 px icon.
//
// `data-empty-state` is a hook for the shell: a page that shows an empty state stretches
// to the free height of the content area (`.sh-page-fill` in index.css), so the block is
// centred in the page instead of hugging the header.
export function EmptyState({
  icon,
  title,
  description,
  action,
  actions,
  fill = true,
  bordered = false,
  className,
}: EmptyStateProps) {
  const buttons = actions ?? action;
  return (
    <div
      data-empty-state=""
      className={cn(
        'flex flex-col items-center justify-center gap-2 px-4 py-6 text-center',
        fill && 'min-h-0 flex-1',
        bordered && 'rounded-xl border border-dashed border-border',
        className,
      )}
    >
      {icon && (
        <div className="flex size-(--h-md) items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-(--icon-lg)">
          {icon}
        </div>
      )}
      <div className="flex max-w-md flex-col gap-0.5">
        <h3 className="text-heading">{title}</h3>
        {description && <p className="text-body text-muted-foreground">{description}</p>}
      </div>
      {buttons && <div className="mt-1 flex flex-wrap justify-center gap-2">{buttons}</div>}
    </div>
  );
}
