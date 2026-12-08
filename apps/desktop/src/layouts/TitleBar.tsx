import type { MouseEvent, ReactNode } from 'react';

import { openContextMenuFromPointer } from '../app/contextMenu';
import type { Os } from '../app/platform';
import { CaptionButtons } from './CaptionButtons';
import {
  dragRegion,
  isDragTarget,
  titleBarHeight,
  TitleBarDrag,
  windowMenu,
  type TitleBarPlan,
  type WindowFrame,
} from './windowChrome';

/**
 * Right click on an empty part of the title bar (or the sidebar header
 * beside it): the window menu the system would show there (Windows, Linux).
 * macOS title bars have none.
 */
export function titleMenuHandler(os: Os, drag: boolean, frame: WindowFrame) {
  return (e: MouseEvent) => {
    if (os === 'macos' || !drag || !isDragTarget(e.target)) return;
    openContextMenuFromPointer(e, () => windowMenu(frame.maximized));
  };
}

/**
 * The integrated title bar (ADR-0019): the session tabs (`children`) in the
 * row at the top of the main column, beside the sidebar, with the app's own
 * window buttons at its end (Windows, Linux). Every empty part of it — the
 * space after the last tab, a guaranteed 40 px before the buttons — drags
 * the window, and a double click there maximizes it (macOS: zooms); tabs and
 * buttons are never drag regions, so a tab still drags out to a window of
 * its own and reorders. It is `--h-header` (44 px) tall, as the sidebar header next to
 * it, so the two bottom edges are one line.
 */
export function TitleBar({
  os,
  plan,
  frame,
  children,
}: {
  os: Os;
  plan: TitleBarPlan;
  frame: WindowFrame;
  children: ReactNode;
}) {
  const drag = dragRegion(plan.drag);
  return (
    <div
      data-slot="title-bar"
      className="flex shrink-0 items-stretch border-b border-border bg-sidebar select-none"
      style={{ height: titleBarHeight() }}
      onContextMenu={titleMenuHandler(os, plan.drag, frame)}
      {...drag}
    >
      <div className="flex min-w-0 flex-1 items-stretch" {...drag}>
        <TitleBarDrag.Provider value={plan.drag}>{children}</TitleBarDrag.Provider>
      </div>
      <div aria-hidden className="w-10 shrink-0" {...drag} />
      <CaptionButtons os={os} controls={plan.end} frame={frame} side="end" />
    </div>
  );
}

/**
 * The window's top-left corner, at the start of the sidebar header: empty
 * room under macOS's traffic lights (draggable like the title bar), or the
 * buttons a Linux desktop puts on the left.
 */
export function WindowCorner({
  os,
  corner,
  drag,
  frame,
}: {
  os: Os;
  corner: NonNullable<TitleBarPlan['corner']>;
  drag: boolean;
  frame: WindowFrame;
}) {
  return (
    <>
      {corner.inset > 0 && (
        <div
          aria-hidden
          data-slot="window-corner"
          className="shrink-0"
          style={{ width: corner.inset }}
          {...dragRegion(drag)}
        />
      )}
      <CaptionButtons os={os} controls={corner.controls} frame={frame} side="start" />
    </>
  );
}
