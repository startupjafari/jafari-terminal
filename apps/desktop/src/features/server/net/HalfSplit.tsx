import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { readSplitSize, SplitPane, type SplitPaneProps } from '../../../shared/ui/split-pane';

/**
 * Two equal panels (UI v4: two blocks = 50/50) that the user can still resize:
 * a `SplitPane gap` whose default size is half of the room it is given, minus
 * the gap. The room is measured once it is laid out (a hidden tab waits until
 * it is shown); a size the user dragged to is remembered under `id` and wins.
 * Without layout (tests) `fallback` px is used.
 */
export function HalfSplit({
  id,
  direction,
  fallback = 360,
  children,
  ...split
}: Omit<SplitPaneProps, 'defaultSize' | 'gap' | 'children'> & {
  id: string;
  fallback?: number;
  children: [ReactNode, ReactNode];
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [half, setHalf] = useState<number | null>(null);
  const stored = readSplitSize(id) !== null;

  useLayoutEffect(() => {
    if (stored || half !== null) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const room = direction === 'horizontal' ? el.clientWidth : el.clientHeight;
      if (room <= 0) return false;
      // The gutter is --panel-gap (12 px); half of what is left goes to each card.
      const gap = parseFloat(getComputedStyle(el).getPropertyValue('--panel-gap')) || 12;
      setHalf(Math.max(0, Math.floor((room - gap) / 2)));
      return true;
    };
    if (measure() || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (measure()) ro.disconnect();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [direction, stored, half]);

  return (
    <div ref={ref} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SplitPane
        // Remounted once, when the room is first known: the default is read at mount.
        key={half === null ? 'init' : 'half'}
        id={id}
        direction={direction}
        gap
        defaultSize={half ?? fallback}
        className="min-h-0 flex-1"
        firstClassName="flex flex-col"
        secondClassName="flex flex-col"
        {...split}
      >
        {children}
      </SplitPane>
    </div>
  );
}
