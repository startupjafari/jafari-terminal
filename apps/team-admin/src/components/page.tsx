import type { ReactNode } from 'react';

import { errorDetails, errorMessage } from '../api/errors';
import type { QueryState } from '../lib/use-query';
import { cn } from '../lib/utils';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { LoadingState } from '../ui/loading-state';
import { PageHeader } from '../ui/page-header';

/** A screen: the kit's page header strip and a scrolling body on the 4 px grid. */
export function Page({
  title,
  subtitle,
  actions,
  children,
  className,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title={title}
        subtitle={subtitle}
        actions={actions}
        bleed={false}
        className="min-h-(--h-header) shrink-0 py-1"
      />
      <main
        className={cn('flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4', className)}
        tabIndex={-1}
      >
        {children}
      </main>
    </div>
  );
}

/** A titled block of a page. */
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
    <section className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-heading">{title}</h2>
          {description && <p className="text-caption text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/**
 * The three states every list has before its content: loading, failed, empty.
 * A failed reload with older data on screen keeps the data and adds an inline error.
 */
export function QueryView<T>({
  query,
  isEmpty,
  empty,
  children,
  skeletonRows = 6,
}: {
  query: QueryState<T>;
  isEmpty?: (data: T) => boolean;
  empty?: ReactNode;
  children: (data: T) => ReactNode;
  skeletonRows?: number;
}) {
  if (query.loading) {
    return (
      <div className="rounded-xl border border-border bg-card p-3">
        <LoadingState variant="rows" rows={skeletonRows} columns={4} />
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
        className="rounded-xl border border-border bg-card"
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
      {isEmpty?.(data) ? (empty ?? <EmptyState bordered fill={false} />) : children(data)}
    </>
  );
}
