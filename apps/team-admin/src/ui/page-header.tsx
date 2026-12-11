import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';

import { cn, titleIfTruncated } from '../lib/utils';
import { Button } from './button';

export interface PageHeaderProps {
  title: ReactNode;
  /** One line under the title: what the screen is for (cut with «…», whole on hover). */
  subtitle?: ReactNode;
  /** A «back» button on the left (detail pages). */
  onBack?: () => void;
  backLabel?: string;
  /** A section switch — usually `SegmentedTabs`. Stands on the right, before the actions. */
  tabs?: ReactNode;
  /** The search of the page's table: on the right, first, before the actions. */
  search?: ReactNode;
  /** Actions on the right (buttons; the primary one last). */
  actions?: ReactNode;
  className?: string;
}

/**
 * The header of a page, the same on every screen, compact as StudentHub's page-header:
 * a strip across the whole content area (`bg-sidebar`, a hairline under it) as tall as
 * the sidebar's brand row (64 px), so the two read as one top edge. Inside it the blue
 * accent bar, the title (18 px) with a one-line subtitle on the left; the section switch
 * and the actions on the right. The inner row has the width and gutters of the page
 * column, so the title stands over the content's left edge at any window width.
 *
 * The subtitle is one line: a longer one is cut with «…» and shown whole on hover.
 * In a narrow window the right zone wraps under the title as a whole.
 */
export function PageHeader({
  title,
  subtitle,
  onBack,
  backLabel,
  tabs,
  search,
  actions,
  className,
}: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className={cn('shrink-0 border-b border-border bg-sidebar', className)}
    >
      <div className="mx-auto flex min-h-(--h-topbar) w-full max-w-(--page-max) flex-wrap items-center gap-x-4 gap-y-2 px-(--page-gutter) py-2">
        {onBack && (
          <Button
            variant="ghost"
            size="sm"
            icon
            className="-ml-1.5 shrink-0"
            onClick={onBack}
            aria-label={backLabel}
          >
            <ArrowLeft className="size-5" aria-hidden />
          </Button>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {/* The accent bar instead of a section icon: the same anchor for the title
              without a picture that would argue with the section's icon in the sidebar. */}
          <span className="h-8 w-1 shrink-0 rounded-full bg-primary" aria-hidden />
          {/* `leading-tight`: title and subtitle must not make the strip grow. */}
          <div className="min-w-0 flex-1">
            <h1
              className="truncate text-lg leading-tight font-bold"
              onMouseEnter={titleIfTruncated}
            >
              {title}
            </h1>
            {subtitle && (
              <p
                className="truncate text-xs leading-tight text-muted-foreground"
                onMouseEnter={titleIfTruncated}
              >
                {subtitle}
              </p>
            )}
          </div>
        </div>
        {(tabs || search || actions) && (
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
            {tabs}
            {search}
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}
