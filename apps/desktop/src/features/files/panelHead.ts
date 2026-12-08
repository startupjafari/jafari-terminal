/**
 * `Panel` keeps its header actions at their natural width (`shrink-0`). A header
 * whose actions are a folding `ToolbarActions` row needs them to take the free
 * width instead, so that what does not fit goes into «…» and never clips.
 * These classes (on the `Panel`) do that locally, without touching the frozen
 * primitive:
 * - `fit` — the title keeps its own width up to 45 %, the actions get the rest;
 * - `half` — the title (a long path) and the actions share the width evenly.
 */
export const PANEL_HEAD_FIT =
  '[&>[data-slot=panel-header]>div:first-child]:flex-none [&>[data-slot=panel-header]>div:first-child]:max-w-[45%] [&>[data-slot=panel-header]>div:last-child]:min-w-0 [&>[data-slot=panel-header]>div:last-child]:flex-1 [&>[data-slot=panel-header]>div:last-child]:shrink';

export const PANEL_HEAD_HALF =
  '[&>[data-slot=panel-header]>div:last-child]:min-w-0 [&>[data-slot=panel-header]>div:last-child]:flex-1 [&>[data-slot=panel-header]>div:last-child]:shrink';

/** A `Panel` that is already inside a card (the hybrid column): no card look of its own. */
export const FLAT = 'rounded-none bg-transparent ring-0';
