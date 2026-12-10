import type { ReactNode } from 'react';

import { errorDetails, errorMessage } from '../api/errors';
import type { QueryState } from '../lib/use-query';
import { cn } from '../lib/utils';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { PageHeader } from '../ui/page-header';
import { TableSkeleton } from '../ui/skeletons';

/** The surface of every card of the console: `bg-card`, `rounded-xl`, a 1 px ring. */
export const CARD_SURFACE = 'rounded-xl bg-card ring-1 ring-foreground/10';

/**
 * A screen. One structure for all of them (REDESIGN.md):
 *
 *   PageHeader — a compact strip across the top (title, subtitle, tabs, actions)
 *   [StatGrid]  [notices]  [Toolbar]
 *   content: DataTable / PanelGrid / SplitView …
 *
 * The page scrolls as a whole inside `main`. The content column is fluid with the
 * same gutter on every side (`--page-gutter`, 24 px), the same gap between blocks
 * (`--page-gap`, 24 px) and one width cap for every screen (`--page-max`, 1600 px,
 * centred beyond it). The column is at least as tall as the window, so the last
 * block can stretch to the bottom gutter (`fill` on DataTable / PanelGrid /
 * SplitView, and EmptyState does it by itself).
 */
export function Page({
  title,
  subtitle,
  actions,
  tabs,
  onBack,
  backLabel,
  children,
  className,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** A section switch in the header (`SegmentedTabs`). */
  tabs?: ReactNode;
  /** A «back» button before the title (detail pages). */
  onBack?: () => void;
  backLabel?: string;
  children: ReactNode;
  /** Classes of the content column (rarely needed). */
  className?: string;
}) {
  return (
    <main
      data-slot="page"
      className="sh-scroll relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
      tabIndex={-1}
    >
      <PageHeader
        title={title}
        subtitle={subtitle}
        actions={actions}
        tabs={tabs}
        onBack={onBack}
        backLabel={backLabel}
      />
      <div
        className={cn(
          'mx-auto flex w-full max-w-(--page-max) min-w-0 flex-[1_0_auto] flex-col gap-(--page-gap) p-(--page-gutter)',
          className,
        )}
      >
        {children}
      </div>
    </main>
  );
}

/**
 * A titled block of a page without a card of its own: a heading row (title,
 * one-line description, actions on the right) and the content under it — a table, a
 * grid of cards. For a block that IS a card use `SectionPanel` (ui/section-panel).
 */
export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section data-slot="section" className={cn('flex min-w-0 shrink-0 flex-col gap-3', className)}>
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base leading-6 font-semibold">{title}</h2>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/**
 * The three states every list has before its content: loading, failed, empty.
 * All three take the box the content will take — a card that stretches to the
 * bottom of the page (`fill`, default) — so the screen does not jump when the data
 * arrives. A failed reload with older data on screen keeps the data and adds an
 * inline error above it.
 */
export function QueryView<T>({
  query,
  isEmpty,
  empty,
  children,
  skeleton,
  skeletonRows = 6,
  skeletonColumns = 4,
  fill = true,
}: {
  query: QueryState<T>;
  isEmpty?: (data: T) => boolean;
  empty?: ReactNode;
  children: (data: T) => ReactNode;
  /** A structural placeholder of this content instead of table rows (tiles, a form…). */
  skeleton?: ReactNode;
  skeletonRows?: number;
  skeletonColumns?: number;
  /** `false`: the states keep their own height (a block in the middle of a page). */
  fill?: boolean;
}) {
  if (query.loading) {
    if (skeleton !== undefined) return <>{skeleton}</>;
    return (
      <div
        data-slot="query-loading"
        className={cn(
          CARD_SURFACE,
          'flex min-w-0 flex-col overflow-hidden',
          fill && 'flex-[1_0_auto]',
        )}
      >
        <TableSkeleton rows={skeletonRows} columns={skeletonColumns} className="flex-none" />
      </div>
    );
  }
  if (query.data === undefined) {
    return (
      <ErrorState
        message={errorMessage(query.error)}
        details={errorDetails(query.error)}
        onRetry={query.reload}
        retrying={query.refreshing}
        className={cn(CARD_SURFACE, !fill && 'min-h-0 flex-none')}
      />
    );
  }
  const data = query.data;
  return (
    <>
      {query.error !== undefined && (
        <ErrorState
          variant="inline"
          message={errorMessage(query.error)}
          details={errorDetails(query.error)}
          onRetry={query.reload}
          retrying={query.refreshing}
        />
      )}
      {isEmpty?.(data) ? (empty ?? <EmptyState bordered fill={fill} />) : children(data)}
    </>
  );
}
