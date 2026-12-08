import type { ReactNode } from 'react';

import { cn } from '../../shared/lib/utils';
import { SplitPane, type SplitPaneProps } from '../../shared/ui/split-pane';

/**
 * A work area and the details of what is selected in it (ADR-0035 §8): two
 * `Panel` cards in a `SplitPane gap`, the details pane only while `details`
 * is given. The split stays mounted either way, so the list (its scroll, its
 * keyboard focus) is not rebuilt when a row is selected or cleared; without
 * details the divider and the empty pane are hidden and the list takes the
 * room. The size is remembered under `id`: the details pane's by default
 * (`primary="second"`), or the work area's (`primary="first"`, a narrow list
 * beside wide details) — then the list fills the width while nothing is selected.
 */
export function DetailsSplit({
  details,
  children,
  className,
  firstClassName,
  secondClassName,
  primary = 'second',
  ...split
}: Omit<SplitPaneProps, 'children' | 'gap'> & {
  /** The details card, or nothing (`null`/`false`) when nothing is selected. */
  details: ReactNode;
  /** The work area (a `Panel`). */
  children: ReactNode;
}) {
  const open = details !== null && details !== undefined && details !== false;
  return (
    <SplitPane
      gap
      primary={primary}
      {...split}
      className={cn(
        'min-h-0 min-w-0 flex-1',
        !open && '[&>[data-slot=split-pane-divider]]:hidden',
        className,
      )}
      // A sized list alone takes the room (`!` beats the inline flex-basis).
      firstClassName={cn(
        'flex flex-col',
        !open && primary === 'first' && 'flex-1!',
        firstClassName,
      )}
      secondClassName={cn('flex flex-col', !open && 'hidden', secondClassName)}
    >
      {children}
      {open ? details : null}
    </SplitPane>
  );
}
