import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { t } from '../i18n';
import { cn } from '../lib/utils';

const STEP = 16;
const BIG_STEP = 64;
const storageKey = (id: string) => `jafari-terminal.split.${id}`;

/** Snap to the 4 px grid (ADR-0020), then keep within [min, max] (min wins when they cross). */
export function clampSize(v: number, min: number, max: number): number {
  const snapped = Math.round(v / 4) * 4;
  return Math.max(min, Math.min(Math.max(min, max), snapped));
}

/** The size remembered under `id`, or `null`. */
export function readSplitSize(id: string | undefined): number | null {
  if (!id) return null;
  try {
    const v = Number(localStorage.getItem(storageKey(id)));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function writeSplitSize(id: string | undefined, size: number | null) {
  if (!id) return;
  try {
    if (size === null) localStorage.removeItem(storageKey(id));
    else localStorage.setItem(storageKey(id), String(size));
  } catch {
    // Storage unavailable: the size lasts for this run only.
  }
}

export interface SplitPaneProps {
  /** `horizontal` — panes side by side (a vertical divider); `vertical` — stacked. */
  direction: 'horizontal' | 'vertical';
  /** Exactly two panes. */
  children: [ReactNode, ReactNode];
  /** Remembers the size in localStorage (`jafari-terminal.split.<id>`). */
  id?: string;
  /** Size of the primary pane, px (double-click on the divider returns to it). */
  defaultSize: number;
  /** Which pane has the size; the other takes the rest. `first` by default. */
  primary?: 'first' | 'second';
  /** Least size of the primary pane, px (default 120). */
  minSize?: number;
  /** Largest size of the primary pane, px (default: no limit but `minOtherSize`). */
  maxSize?: number;
  /** Least size left to the other pane, px (default 120). */
  minOtherSize?: number;
  /** Accessible name of the divider. */
  label?: string;
  /** Called with the committed size (drag end, key, reset). */
  onSizeChange?: (size: number) => void;
  className?: string;
  /**
   * Panels mode (ADR-0035 §8): the divider is a `--panel-gap` gutter between two
   * `Panel` cards instead of a 1 px line; a thin grip shows on hover and focus.
   */
  gap?: boolean;
  firstClassName?: string;
  secondClassName?: string;
}

/**
 * Two panes and a draggable divider (WAI-ARIA window splitter): drag it, or focus it
 * and use the arrows (Shift — bigger steps), Home/End — least/largest; double-click or
 * Enter resets to `defaultSize`. 1 px line, 8 px grip, the focus ring on the line. Sizes
 * snap to 4 px and are clamped so the other pane keeps `minOtherSize` when the window
 * shrinks. Both panes are `min-w-0 min-h-0 overflow-hidden` — scroll inside them.
 */
export function SplitPane({
  direction,
  children,
  id,
  defaultSize,
  primary = 'first',
  minSize = 120,
  maxSize = Number.POSITIVE_INFINITY,
  minOtherSize = 120,
  label = t('ui.split.resize'),
  onSizeChange,
  className,
  gap = false,
  firstClassName,
  secondClassName,
}: SplitPaneProps) {
  const horizontal = direction === 'horizontal';
  const root = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState(0);
  const [size, setSize] = useState(() => readSplitSize(id) ?? defaultSize);
  const drag = useRef<{ at: number; from: number; last: number } | null>(null);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => setRoom(horizontal ? el.clientWidth : el.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [horizontal]);

  // Without layout (jsdom, a hidden tab) the room is unknown: only min/max apply.
  const max = room > 0 ? Math.min(maxSize, room - minOtherSize - 1) : maxSize;
  const clamp = useCallback((v: number) => clampSize(v, minSize, max), [minSize, max]);
  const shown = clamp(size);

  const commit = (v: number, remember = true) => {
    const next = clamp(v);
    setSize(next);
    if (remember) writeSplitSize(id, next);
    onSizeChange?.(next);
  };
  // Moving the divider towards the second pane grows the first.
  const sign = primary === 'first' ? 1 : -1;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { at: horizontal ? e.clientX : e.clientY, from: shown, last: shown };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    d.last = clamp(d.from + sign * ((horizontal ? e.clientX : e.clientY) - d.at));
    setSize(d.last);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    commit(d.last);
  };
  const reset = () => {
    writeSplitSize(id, null);
    commit(defaultSize, false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? BIG_STEP : STEP;
    const back = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const fwd = horizontal ? 'ArrowRight' : 'ArrowDown';
    let next: number | null = null;
    if (e.key === back) next = shown - sign * step;
    else if (e.key === fwd) next = shown + sign * step;
    else if (e.key === 'Home') next = minSize;
    else if (e.key === 'End') next = Number.isFinite(max) ? max : shown;
    else if (e.key === 'Enter') {
      e.preventDefault();
      reset();
      return;
    }
    if (next === null) return;
    e.preventDefault();
    commit(next);
  };

  const fixed = { flex: `0 0 ${shown}px` };
  const pane = 'min-h-0 min-w-0 overflow-hidden';
  const [first, second] = children;

  return (
    <div
      ref={root}
      data-slot="split-pane"
      className={cn('flex min-h-0 min-w-0', horizontal ? 'flex-row' : 'flex-col', className)}
    >
      <div
        className={cn(pane, primary === 'second' && 'flex-1', firstClassName)}
        style={primary === 'first' ? fixed : undefined}
      >
        {first}
      </div>
      <div
        role="separator"
        aria-orientation={horizontal ? 'vertical' : 'horizontal'}
        aria-label={label}
        aria-valuenow={shown}
        aria-valuemin={minSize}
        aria-valuemax={Number.isFinite(max) ? max : undefined}
        tabIndex={0}
        data-slot="split-pane-divider"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={reset}
        onKeyDown={onKeyDown}
        className={cn(
          gap
            ? // A transparent gutter between two cards; a 2 px grip in its middle on hover/focus.
              cn(
                'relative z-10 shrink-0 outline-none',
                "after:absolute after:rounded-full after:bg-transparent after:transition-colors after:content-['']",
                'hover:after:bg-primary/60 focus-visible:after:bg-primary',
                horizontal
                  ? 'w-(--panel-gap) cursor-col-resize after:inset-y-2 after:left-1/2 after:w-0.5 after:-translate-x-1/2'
                  : 'h-(--panel-gap) cursor-row-resize after:inset-x-2 after:top-1/2 after:h-0.5 after:-translate-y-1/2',
              )
            : cn(
                // A 1 px line with an 8 px grip (::after) centred on it.
                'relative z-10 shrink-0 bg-border outline-none hover:bg-primary/60 focus-visible:bg-primary',
                "after:absolute after:content-['']",
                horizontal
                  ? 'w-px cursor-col-resize after:inset-y-0 after:-inset-x-1 focus-visible:w-0.5'
                  : 'h-px cursor-row-resize after:inset-x-0 after:-inset-y-1 focus-visible:h-0.5',
              ),
        )}
      />
      <div
        className={cn(pane, primary === 'first' && 'flex-1', secondClassName)}
        style={primary === 'second' ? fixed : undefined}
      >
        {second}
      </div>
    </div>
  );
}
