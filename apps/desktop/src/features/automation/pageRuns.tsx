import type { AutoRun } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { Panel } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { SearchInput } from '../../shared/ui/search-input';
import { RunProgress } from './RunProgress';
import { RunsList } from './RunsList';

/**
 * The «Запуски» tab: the history on one card at the full size while nothing is selected;
 * a picked run opens beside it and the two are equal halves — the same `PanelGrid` split
 * as the server section (ADR-0038): pure CSS, no measuring, right after a window resize;
 * stacked (two equal rows) when the page is too narrow for two columns. The history's
 * optional columns step aside in a half instead of a sideways scroll (`RunsList`).
 * The history stays the grid's first child: picking a run does not rebuild the table.
 */
export function RunsTab({
  runs,
  loading,
  error,
  onRetry,
  selected,
  onSelect,
  filterText,
  onFilterChange,
  onRerun,
}: {
  runs: readonly AutoRun[];
  loading: boolean;
  /** The history failed to load (technical text). */
  error?: string | null;
  onRetry?: () => void;
  selected: string | null;
  onSelect: (id: string | null) => void;
  filterText: string;
  onFilterChange: (text: string) => void;
  onRerun: (run: AutoRun) => void;
}) {
  const shown = runs.find((r) => r.id === selected) ?? null;
  return (
    <PanelGrid cols={2}>
      <Panel
        title={t('auto.history')}
        description={runs.length > 0 ? runs.length : undefined}
        aria-label={t('auto.history')}
        actions={
          <SearchInput
            value={filterText}
            onValueChange={onFilterChange}
            aria-label={t('ui3.modules.auto.filterRuns')}
            className={shown ? 'w-44' : 'w-64'}
          />
        }
      >
        <RunsList
          runs={runs}
          loading={loading}
          error={error}
          onRetry={onRetry}
          selected={selected}
          onSelect={onSelect}
          filterText={filterText}
          onClearFilter={() => onFilterChange('')}
        />
      </Panel>
      {shown && (
        <Panel aria-label={t('auto.runOf', { name: shown.runbookName })} className="flex-1">
          <RunProgress run={shown} onRerun={onRerun} onClose={() => onSelect(null)} />
        </Panel>
      )}
    </PanelGrid>
  );
}
