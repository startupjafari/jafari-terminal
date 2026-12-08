import { forwardRef, useMemo, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';

import { useAppVersion } from '../../app/version';
import {
  paneMeta,
  searchSettings,
  SETTINGS_GROUPS,
  SETTINGS_PANES,
  type SettingEntry,
  type SettingsPaneId,
} from '../../features/settings/registry';
import { cn } from '../../shared/lib/utils';

/**
 * The Settings window's navigation, 220 px: a search over every setting, the
 * panes in their groups (38 px rows, the active one in the brand blue on a
 * quiet fill) and the app's version at the bottom. While the search has
 * text, its hits take the list's place; picking one opens its pane at it.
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
        <label className="flex h-8 items-center gap-2 rounded-lg border border-input bg-background px-2.5 transition-colors focus-within:border-ring hover:border-ring/50 dark:bg-input/30">
          <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Поиск по настройкам"
            placeholder="Поиск"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                e.stopPropagation();
                onQuery('');
              }
              if (e.key === 'Enter' && hits[0]) onFound(hits[0]);
              if (e.key === 'ArrowDown' && hits.length) {
                e.preventDefault();
                document.querySelector<HTMLElement>('[data-search-hit]')?.focus();
              }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button
              type="button"
              aria-label="Очистить поиск"
              onClick={() => onQuery('')}
              className="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          )}
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-3">
        {query.trim() ? (
          <SearchHits hits={hits} onFound={onFound} />
        ) : (
          <PaneList pane={pane} onSelect={onSelect} />
        )}
      </div>
      <div className="flex h-(--h-status) shrink-0 items-center justify-between gap-2 border-t border-border px-3 text-xs text-muted-foreground">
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
            className="px-2.5 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase"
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
                  'flex h-[38px] shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.9} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** The settings the search found, each with its pane; arrows move, Enter opens. */
function SearchHits({
  hits,
  onFound,
}: {
  hits: SettingEntry[];
  onFound: (entry: SettingEntry) => void;
}) {
  if (hits.length === 0)
    return (
      <p className="px-2.5 py-4 text-center text-sm text-muted-foreground">Ничего не найдено</p>
    );
  const move = (e: KeyboardEvent<HTMLElement>, dir: 1 | -1) => {
    e.preventDefault();
    const all = Array.from(document.querySelectorAll<HTMLElement>('[data-search-hit]'));
    const i = all.indexOf(e.currentTarget);
    all[i + dir]?.focus();
  };
  return (
    <ul aria-label="Найденные настройки" className="flex flex-col gap-0.5 pt-1">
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
              className="flex min-h-[38px] w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm leading-5 break-words text-foreground">{h.label}</span>
                <span className="text-xs text-muted-foreground">{paneMeta(h.pane).label}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
