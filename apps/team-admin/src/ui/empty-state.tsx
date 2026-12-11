import type { ReactNode } from 'react';
import { Inbox, SearchX } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';

export interface EmptyStateProps {
  /** Icon (lucide), 24 px in a 48 px muted circle. Defaults: Inbox / SearchX (`filtered`). */
  icon?: ReactNode;
  /** Default: «No data» (`empty`) / «Nothing found» (`filtered`). */
  title?: string;
  /** One sentence: why it is empty and what to do. `filtered` has a default. */
  description?: ReactNode;
  /** The action (one at most — usually the page's primary). `actions` is the same slot. */
  action?: ReactNode;
  actions?: ReactNode;
  /**
   * `empty` (default) — there is no data at all;
   * `filtered` — there is data, but the search / filters hide all of it: different text
   * and a «Reset filter» action (`onResetFilter`). Never show «no data» for a filter.
   */
  kind?: 'empty' | 'filtered';
  /** `filtered`: clears the search and filters (renders «Reset filter»). */
  onResetFilter?: () => void;
  resetLabel?: string;
  /**
   * `true` (default) — takes the free height of its flex column and centres in it: the
   * block fills the area the content would have filled. `false` — its own height only
   * (inside a card that already has a size, inside a dialog).
   */
  fill?: boolean;
  /** A dashed frame: the state stands on the page itself, not inside a card. */
  bordered?: boolean;
  className?: string;
}

/**
 * The one empty / «nothing found» state (StudentHub empty-state): an icon in a muted
 * circle, a heading, a sentence and at most one action, centred in the box. The box
 * is the same one the loading skeleton and the error take (`STATE_BOX`), so a screen
 * does not jump when one replaces another.
 */
export const STATE_BOX = 'flex min-w-0 flex-col items-center justify-center gap-3 p-10 text-center';
export const STATE_FILL = 'min-h-64 flex-1';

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
  const shownIcon = icon ?? (filtered ? <SearchX /> : <Inbox />);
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
        STATE_BOX,
        fill && STATE_FILL,
        bordered && 'rounded-xl border border-dashed border-border',
        className,
      )}
    >
      <div
        aria-hidden
        className="flex size-12 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-6"
      >
        {shownIcon}
      </div>
      <div className="flex max-w-md min-w-0 flex-col gap-1">
        <h3 className="text-base leading-6 font-semibold break-words">{shownTitle}</h3>
        {shownDescription && (
          <p className="text-sm text-pretty break-words text-muted-foreground">
            {shownDescription}
          </p>
        )}
      </div>
      {buttons && <div className="mt-1 flex flex-wrap justify-center gap-2">{buttons}</div>}
    </div>
  );
}
