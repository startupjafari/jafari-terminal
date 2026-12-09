import type { ReactNode } from 'react';
import { SearchX } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';

export interface EmptyStateProps {
  /** Icon (lucide), drawn 18 px in a 32 px muted circle. `filtered` defaults to SearchX. */
  icon?: ReactNode;
  /** Default: «Нет данных» (`empty`) / «Ничего не найдено» (`filtered`). */
  title?: string;
  /** One sentence: why it is empty and what to do. `filtered` has a default. */
  description?: ReactNode;
  /** The action (one at most — usually the panel's primary). `actions` is the same slot. */
  action?: ReactNode;
  actions?: ReactNode;
  /**
   * `empty` (default) — there is no data at all («Контейнеров нет»);
   * `filtered` — there is data, but the search / filters hide all of it: different text
   * and a «Сбросить фильтр» action (`onResetFilter`). Never show «no data» for a filter.
   */
  kind?: 'empty' | 'filtered';
  /** `filtered`: clears the search and filters (renders «Сбросить фильтр»). */
  onResetFilter?: () => void;
  resetLabel?: string;
  /**
   * `true` (default) — takes the free height of a flex column and centres in it
   * (a panel, a table body). `false` — just its own height (inside a list, a card).
   */
  fill?: boolean;
  /** A dashed frame (a drop zone, «добавьте первый…» in a large empty page). */
  bordered?: boolean;
  className?: string;
}

// Universal empty / «nothing found» state (docs/design/STATES.md): compact — a small
// icon, a heading, a line of text and at most one action; padding 16–24 px, never a
// giant vertical void with a 48 px icon. Centred in the panel body (`fill`).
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
  kind = 'empty',
  onResetFilter,
  resetLabel = t('ui4.states.filtered.reset'),
  fill = true,
  bordered = false,
  className,
}: EmptyStateProps) {
  const filtered = kind === 'filtered';
  const shownIcon = icon ?? (filtered ? <SearchX /> : undefined);
  const shownTitle =
    title ?? (filtered ? t('ui4.states.filtered.title') : t('ui4.states.empty.title'));
  const shownDescription =
    description ?? (filtered ? t('ui4.states.filtered.description') : undefined);
  const buttons =
    actions ??
    action ??
    (filtered && onResetFilter ? (
      <Button variant="outline" onClick={onResetFilter}>
        {resetLabel}
      </Button>
    ) : undefined);
  return (
    <div
      data-empty-state={kind}
      className={cn(
        'flex min-w-0 flex-col items-center justify-center gap-2 px-4 py-6 text-center',
        fill && 'min-h-0 flex-1',
        bordered && 'rounded-xl border border-dashed border-border',
        className,
      )}
    >
      {shownIcon && (
        <div
          aria-hidden
          className="flex size-(--h-md) shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-(--icon-lg)"
        >
          {shownIcon}
        </div>
      )}
      <div className="flex max-w-md min-w-0 flex-col gap-0.5">
        <h3 className="text-heading break-words">{shownTitle}</h3>
        {shownDescription && (
          <p className="text-body break-words text-muted-foreground">{shownDescription}</p>
        )}
      </div>
      {buttons && <div className="mt-1 flex flex-wrap justify-center gap-2">{buttons}</div>}
    </div>
  );
}
