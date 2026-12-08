import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { t } from '../../shared/i18n';
import { SplitPane } from '../../shared/ui/split-pane';

/** Least width of either panel: its two toolbars still show their key controls. */
export const PANEL_MIN = 280;
/** Width of the left panel before anything is measured (tests, a hidden view). */
const FALLBACK = 480;

/**
 * The local and the remote panel side by side — two cards with a gutter between
 * them (`SplitPane gap`, ADR-0035 §8): drag the gutter or use the keys; the
 * width of the left panel is remembered under `id`. Until the user moves it the
 * panels are equal: the default is half of the current width, so Enter or a
 * double click on the gutter evens them out again.
 */
export function FilesPanels({ id, children }: { id: string; children: [ReactNode, ReactNode] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The split starts once the room is known: its first size is half of it.
  const half = width ? Math.round(width / 2) : FALLBACK;
  return (
    <div ref={box} className="flex min-h-0 min-w-0 flex-1">
      {width !== null && (
        <SplitPane
          direction="horizontal"
          id={id}
          defaultSize={half}
          minSize={PANEL_MIN}
          minOtherSize={PANEL_MIN}
          label={t('ui3.terminal.files.split')}
          gap
          className="flex-1"
          firstClassName="flex"
          secondClassName="flex"
        >
          {children}
        </SplitPane>
      )}
    </div>
  );
}
