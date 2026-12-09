import { forwardRef, useMemo, type KeyboardEvent } from 'react';

import { useAppVersion } from '../../app/version';
import { SearchField } from '../../features/settings/controls';
import {
  highlightParts,
  paneMeta,
  searchSettings,
  SETTINGS_GROUPS,
  SETTINGS_PANES,
  type SettingEntry,
  type SettingHit,
  type SettingsPaneId,
} from '../../features/settings/registry';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';

/**
 * The Settings window's navigation, 220 px: a search over every setting
 * (names and descriptions), the panes in their groups (`--h-sidebar-row`
 * rows, the active one in the brand blue on a quiet fill) and the app's
 * version at the bottom (`--h-status`). While the search has text, its hits
 * take the list's place, the matched words lit; picking one opens its pane
 * at it.
 */
export const SettingsSidebar = forwardRef<
  HTMLInputElement,
  {
    pane: SettingsPaneId;
    query: string;
    onQuery: (q: string) => void;
    onSelect: (pane: SettingsPaneId) => void;
    onFound: (entry: SettingEntry) => void;
  }
>(function SettingsSidebar({ pane, query, onQuery, onSelect, onFound }, searchRef) {
  const version = useAppVersion();
  const hits = useMemo(() => searchSettings(query), [query]);
  return (
    <nav
      aria-label="Настройки: разделы и поиск"
      data-slot="settings-sidebar"
      className="flex w-[220px] shrink-0 flex-col border-r border-border bg-sidebar"
    >
      <div className="shrink-0 p-3 pb-2">
        <SearchField
          inputRef={searchRef}
          label={t('settings.search.label')}
          placeholder={t('settings.search.placeholder')}
          clearLabel={t('settings.search.clear')}
          value={query}
          onChange={onQuery}
          className="w-full"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && hits[0]) onFound(hits[0]);
            if (e.key === 'ArrowDown' && hits.length) {
              e.preventDefault();
              document.querySelector<HTMLElement>('[data-search-hit]')?.focus();
            }
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-3">
        {query.trim() ? (
          <SearchHits hits={hits} query={query} onFound={onFound} onReset={() => onQuery('')} />
        ) : (
          <PaneList pane={pane} onSelect={onSelect} />
        )}
      </div>
      <div className="flex h-(--h-status) shrink-0 items-center justify-between gap-2 border-t border-border px-3 text-caption text-muted-foreground">
        <span className="truncate">Jafari Terminal</span>
        {version && (
          <span className="shrink-0 tabular-nums" title={`Версия ${version}`}>
            v{version}
          </span>
        )}
      </div>
    </nav>
  );
});

/**
 * The panes as vertical tabs in their groups. Arrow keys move between them
 * across the groups, Home/End jump to the ends.
 */
function PaneList({
  pane,
  onSelect,
}: {
  pane: SettingsPaneId;
  onSelect: (pane: SettingsPaneId) => void;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = SETTINGS_PANES.findIndex((p) => p.id === pane);
    const n = SETTINGS_PANES.length;
    let next: number | null = null;
    if (e.key === 'ArrowDown') next = (i + 1) % n;
    else if (e.key === 'ArrowUp') next = (i - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    if (next === null) return;
    e.preventDefault();
    const id = SETTINGS_PANES[next]!.id;
    onSelect(id);
    e.currentTarget.querySelector<HTMLElement>(`#settings-tab-${id}`)?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Разделы настроек"
      aria-orientation="vertical"
      onKeyDown={onKeyDown}
      className="flex flex-col"
    >
      {SETTINGS_GROUPS.map((g) => (
        <div key={g.label} role="presentation" className="flex flex-col gap-0.5 pt-2">
          <p
            role="presentation"
            className="px-2.5 pt-1 pb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase"
          >
            {g.label}
          </p>
          {g.panes.map(({ id, label, icon: Icon }) => {
            const active = id === pane;
            return (
              <button
                key={id}
                id={`settings-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls="settings-pane"
                tabIndex={active ? 0 : -1}
                onClick={() => onSelect(id)}
                className={cn(
                  'flex h-(--h-sidebar-row) shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-body transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <Icon aria-hidden className="size-(--icon) shrink-0" strokeWidth={1.9} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** `text` with the query's words lit. */
function Lit({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlightParts(text, query).map((p, i) =>
        p.hit ? (
          <mark key={i} className="rounded-[2px] bg-primary/20 text-inherit">
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/**
 * The settings the search found, each with its pane — and, when the words
 * were in its description, that description; arrows move, Enter opens.
 */
function SearchHits({
  hits,
  query,
  onFound,
  onReset,
}: {
  hits: SettingHit[];
  query: string;
  onFound: (entry: SettingEntry) => void;
  onReset: () => void;
}) {
  // A search that hides everything is «nothing found» (not «no data»): the kit's
  // filtered empty state, with a reset back to the list of sections.
  if (hits.length === 0)
    return (
      <div role="status">
        <EmptyState
          kind="filtered"
          fill={false}
          className="px-2.5"
          title={t('settings.search.empty', { q: query.trim() })}
          description={t('settings.search.emptyHint')}
          onResetFilter={onReset}
        />
      </div>
    );
  const move = (e: KeyboardEvent<HTMLElement>, dir: 1 | -1) => {
    e.preventDefault();
    const all = Array.from(document.querySelectorAll<HTMLElement>('[data-search-hit]'));
    const i = all.indexOf(e.currentTarget);
    all[i + dir]?.focus();
  };
  return (
    <ul aria-label={t('settings.search.results')} className="flex flex-col gap-0.5 pt-1">
      {hits.map((h) => {
        const Icon = paneMeta(h.pane).icon;
        return (
          <li key={`${h.pane}:${h.id}`}>
            <button
              type="button"
              data-search-hit
              onClick={() => onFound(h)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') move(e, 1);
                if (e.key === 'ArrowUp') move(e, -1);
              }}
              className="flex min-h-(--h-sidebar-row) w-full items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon aria-hidden className="mt-0.5 size-(--icon) shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-body break-words text-foreground">
                  <Lit text={h.label} query={query} />
                </span>
                {h.match === 'hint' && h.hint && (
                  <span data-hit-hint className="line-clamp-2 text-caption text-muted-foreground">
                    <Lit text={h.hint} query={query} />
                  </span>
                )}
                <span className="text-caption text-subtle-foreground">
                  {paneMeta(h.pane).label}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
