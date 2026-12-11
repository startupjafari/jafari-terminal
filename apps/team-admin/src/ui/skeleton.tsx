import * as React from 'react';

import { cn } from '../lib/utils';

/**
 * A loading placeholder — one bar. Structural placeholders (table, details, KPI
 * tiles, form, list) are in `skeletons.tsx`; this bar is their brick.
 *
 * The pulse stops under `prefers-reduced-motion`: the bar stays a visible
 * `bg-muted` block without flicker.
 *
 * `fill` — a block that takes the whole free height of its flex column
 * (`flex-1`); without it an inline placeholder: a line of text, an avatar.
 */
function Skeleton({
  className,
  fill = false,
  ...props
}: React.ComponentProps<'div'> & { fill?: boolean }) {
  return (
    <div
      aria-hidden
      data-slot="skeleton"
      data-skeleton-fill={fill ? '' : undefined}
      className={cn(
        'animate-pulse rounded-md bg-muted motion-reduce:animate-none',
        fill && 'w-full flex-1',
        className,
      )}
      {...props}
    />
  );
}

const ROLE = {
  body: 'text-body',
  caption: 'text-caption',
  heading: 'text-heading',
  title: 'text-title',
  label: 'text-label',
  display: 'text-display',
  mono: 'text-mono',
} as const;

/**
 * A bar as tall as a line of text of the given role: the `h-lh` wrapper keeps
 * exactly the height the line will take after loading, the bar inside is 12 px
 * in the middle. So a placeholder never changes the row height on swap.
 */
function SkeletonText({
  role = 'body',
  className,
  barClassName,
}: {
  /** Typography role of the line the bar replaces. */
  role?: keyof typeof ROLE;
  /** Width / alignment of the wrapper (`w-1/2`, `justify-end`). */
  className?: string;
  barClassName?: string;
}) {
  return (
    <div
      aria-hidden
      data-slot="skeleton-text"
      className={cn('flex h-lh min-w-0 items-center', ROLE[role], className)}
    >
      <Skeleton className={cn('h-3 w-full', barClassName)} />
    </div>
  );
}

export { Skeleton, SkeletonText };
