import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';

import { cn } from '../lib/utils';
import { Button } from './button';

export interface PageHeaderProps {
  title: ReactNode;
  /** One or two sentences under the title: what the screen is for. Wraps, never truncates. */
  subtitle?: ReactNode;
  /** A «back» button on the left (detail pages). */
  onBack?: () => void;
  backLabel?: string;
  /** A section switch — usually `SegmentedTabs`. Stands on the right, before the actions. */
  tabs?: ReactNode;
  /** Actions on the right (buttons; the primary one last). */
  actions?: ReactNode;
  className?: string;
}

/**
 * The header of a page, the same on every screen (StudentHub page-header): the blue
 * accent bar, the title with the subtitle under it on the left; the section switch
 * and the actions on the right, all 40 px tall. It is the first block of the page
 * content and shares its gutters — it is not a strip of its own, the top bar above
 * already is one.
 *
 * The right zone never shrinks the title below 16 rem: in a narrow window (or with
 * long Russian button labels) it wraps under the title as a whole and stays right-
 * aligned, so the row never ends with a lone orphan button.
 */
export function PageHeader({
  title,
  subtitle,
  onBack,
  backLabel,
  tabs,
  actions,
  className,
}: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className={cn(
        'flex shrink-0 flex-wrap items-start justify-between gap-x-6 gap-y-3',
        className,
      )}
    >
      <div className="flex min-w-64 flex-1 items-start gap-3">
        {onBack && (
          <Button
            variant="outline"
            icon
            className="shrink-0"
            onClick={onBack}
            aria-label={backLabel}
          >
            <ArrowLeft aria-hidden />
          </Button>
        )}
        {/* The accent bar instead of a section icon: the same anchor for the title without
            a picture that would argue with the section's icon in the sidebar. As tall as
            the control row (40 px), so the title block and the actions share one height. */}
        <span className="h-10 w-1 shrink-0 rounded-full bg-primary" aria-hidden />
        <div className="flex min-h-10 min-w-0 flex-1 flex-col justify-center gap-0.5">
          <h1 className="text-xl leading-7 font-bold break-words">{title}</h1>
          {subtitle && (
            <p className="max-w-3xl text-sm text-pretty text-muted-foreground">{subtitle}</p>
          )}
        </div>
      </div>
      {(tabs || actions) && (
        <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
          {tabs}
          {actions}
        </div>
      )}
    </header>
  );
}
