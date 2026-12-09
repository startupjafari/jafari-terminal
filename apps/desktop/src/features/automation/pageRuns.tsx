import { useLayoutEffect, useRef, useState } from 'react';
import type { AutoRun } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { DetailsSplit } from '../../shared/ui/details-split';
import { Panel } from '../../shared/ui/panel';
import { SearchInput } from '../../shared/ui/search-input';
import { RunProgress } from './RunProgress';
import { RunsList } from './RunsList';

/** Height the split falls back to before it is measured (jsdom, a hidden tab). */
const FALLBACK = 320;
/** Least height of either half: a header, a toolbar and a few rows. */
const MIN_HALF = 160;

/**
 * The «Запуски» tab: the history on one card at the full height while nothing is
 * selected; a picked run opens under it and the two share the height equally (the
 * table is wide, its rows are short — stacking keeps every column visible). The
 * divider still drags; double-click returns to the halves.
 */
export function RunsTab({
  runs,
  loading,
  selected,
  onSelect,
  filterText,
  onFilterChange,
  onRerun,
}: {
  runs: readonly AutoRun[];
  loading: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  filterText: string;
  onFilterChange: (text: string) => void;
  onRerun: (run: AutoRun) => void;
}) {
  const shown = runs.find((r) => r.id === selected) ?? null;
  const [box, half] = useHalfHeight();
  return (
    <div ref={box} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {half !== null && (
        <DetailsSplit
          primary="first"
          direction="vertical"
          // Not remembered: every visit opens at the halves of the current window.
          defaultSize={half}
          minSize={MIN_HALF}
          minOtherSize={MIN_HALF}
          label={t('ui3.modules.auto.resizeRuns')}
          details={
            shown && (
              <Panel aria-label={t('auto.runOf', { name: shown.runbookName })} className="flex-1">
                <RunProgress run={shown} onRerun={onRerun} />
              </Panel>
            )
          }
        >
          <Panel
            title={t('auto.history')}
            description={runs.length || undefined}
            aria-label={t('auto.history')}
            className="flex-1"
            actions={
              <SearchInput
                value={filterText}
                onValueChange={onFilterChange}
                aria-label={t('ui3.modules.auto.filterRuns')}
                className="w-64"
              />
            }
          >
            <RunsList
              runs={runs}
              loading={loading}
              selected={selected}
              onSelect={onSelect}
              filterText={filterText}
            />
          </Panel>
        </DetailsSplit>
      )}
    </div>
  );
}

/**
 * Half the height of the box the returned ref is put on, the split's gap taken out — measured
 * before the first paint, so the split mounts at its final size. The size stays `null`
 * until then; without layout (jsdom) it is a fixed fallback.
 */
function useHalfHeight() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h <= 0) {
        setSize((s) => s ?? FALLBACK);
        return;
      }
      const gap = parseFloat(getComputedStyle(el).getPropertyValue('--panel-gap')) || 0;
      setSize(Math.max(MIN_HALF, Math.floor((h - gap) / 2)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}
