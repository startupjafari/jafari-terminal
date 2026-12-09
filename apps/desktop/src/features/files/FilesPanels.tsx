import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';

/** Least width of either panel: its two toolbars still show their key controls. */
export const PANEL_MIN = 280;
/** Keyboard steps of the divider, px (Shift: four times as far). */
const STEP = 16;
/** A drag that ends this close to the middle (px) snaps back to an even split. */
const SNAP = 8;
/** Room assumed before anything is measured (jsdom, a hidden view). */
const FALLBACK_ROOM = 960;

const storageKey = (id: string) => `jafari-terminal.split-ratio.${id}`;

/** The left panel's share remembered under `id`; `null` — an even split. */
export function readRatio(id: string): number | null {
  try {
    const raw = localStorage.getItem(storageKey(id));
    if (raw === null) return null;
    const v = Number(raw);
    return Number.isFinite(v) && v > 0 && v < 1 ? v : null;
  } catch {
    return null;
  }
}

function writeRatio(id: string, ratio: number | null) {
  try {
    if (ratio === null) localStorage.removeItem(storageKey(id));
    else localStorage.setItem(storageKey(id), ratio.toFixed(4));
  } catch {
    // Storage unavailable: the split lasts for this run only.
  }
}

/** Keeps both panels at least `PANEL_MIN` wide; a room too small for that splits evenly. */
export function clampRatio(r: number, room: number): number {
  if (room < PANEL_MIN * 2) return 0.5;
  const min = PANEL_MIN / room;
  return Math.min(1 - min, Math.max(min, r));
}

/**
 * The local and the remote panel side by side — two cards with a `--panel-gap`
 * gutter between them (ADR-0035 §8, v4 «two equal blocks = 50/50»). The split is
 * a share of the width, not pixels: by default the panels are exactly equal
 * (the gap taken off first) and stay equal whatever the window does; a dragged
 * split keeps its proportion and is remembered under `id`. The gutter has the
 * keys and the look of `SplitPane gap`: arrows (Shift — bigger steps),
 * Home/End, Enter or a double click — back to 50/50. Both panels stay mounted
 * whatever happens to the split.
 */
export function FilesPanels({ id, children }: { id: string; children: [ReactNode, ReactNode] }) {
  const box = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState<number | null>(() => readRatio(id));
  const drag = useRef<{ x: number; from: number; last: number } | null>(null);

  /** Width shared by the two panels (the whole width less the gutter). */
  const room = () => {
    const el = box.current;
    if (!el) return FALLBACK_ROOM;
    const gutter = el.querySelector<HTMLElement>('[data-slot=files-panels-divider]');
    const w = el.clientWidth - (gutter?.offsetWidth ?? 0);
    return w > 0 ? w : FALLBACK_ROOM;
  };
  const shown = ratio ?? 0.5;

  const commit = (r: number | null) => {
    const next = r === null ? null : clampRatio(r, room());
    // Within a step of the middle is the even split (it then follows the window).
    const even = next === null || Math.abs(next - 0.5) * room() < SNAP / 2;
    setRatio(even ? null : next);
    writeRatio(id, even ? null : next);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, from: shown, last: shown };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const w = room();
    d.last = clampRatio(d.from + (e.clientX - d.x) / w, w);
    // Live, not remembered until released; near the middle it snaps.
    setRatio(Math.abs(d.last - 0.5) * w < SNAP ? null : d.last);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    commit(Math.abs(d.last - 0.5) * room() < SNAP ? null : d.last);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const w = room();
    const step = (e.shiftKey ? STEP * 4 : STEP) / w;
    let next: number | null | undefined;
    if (e.key === 'ArrowLeft') next = shown - step;
    else if (e.key === 'ArrowRight') next = shown + step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 1;
    else if (e.key === 'Enter') next = null;
    else return;
    e.preventDefault();
    commit(next);
  };

  const [first, second] = children;
  const pane = 'flex min-h-0 min-w-0 basis-0 overflow-hidden';
  return (
    <div ref={box} data-slot="files-panels" className="flex min-h-0 min-w-0 flex-1">
      <div className={pane} style={{ flexGrow: shown }}>
        {first}
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('ui3.terminal.files.split')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(shown * 100)}
        aria-valuetext={`${Math.round(shown * 100)} %`}
        tabIndex={0}
        data-slot="files-panels-divider"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => commit(null)}
        onKeyDown={onKeyDown}
        // The look of `SplitPane gap`: a transparent gutter, a 2 px grip on hover/focus.
        className={cn(
          'relative z-10 w-(--panel-gap) shrink-0 cursor-col-resize outline-none',
          "after:absolute after:inset-y-2 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-transparent after:transition-colors after:content-['']",
          'hover:after:bg-primary/60 focus-visible:after:bg-primary',
        )}
      />
      <div className={pane} style={{ flexGrow: 1 - shown }}>
        {second}
      </div>
    </div>
  );
}
