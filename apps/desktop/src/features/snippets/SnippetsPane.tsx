import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import {
  ChevronRight,
  MoreHorizontal,
  Plus,
  SearchX,
  Star,
  TextCursorInput,
  X,
} from 'lucide-react';
import type { Snippet } from '@jafari-terminal/shared-types';

import {
  belowElement,
  contextMenuHandlers,
  showContextMenu,
  type CtxItem,
} from '../../app/contextMenu';
import { formatChord, isMac } from '../../app/platform';
import { chordLabel, useBindings } from '../../app/shortcuts';
import { Button, IconButton } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel } from '../../shared/ui/panel';
import { SearchInput } from '../../shared/ui/search-input';
import { useSnippets } from '../../stores/snippets';
import { removeSnippet, reportError, setFavorite } from './manage';
import {
  focusActiveTerminal,
  hideSnippetsPane,
  PANE_OVERLAY_BELOW,
  PANE_WIDTH_DEFAULT,
  PANE_WIDTH_MAX,
  PANE_WIDTH_MIN,
  useSnippetsPane,
} from './paneStore';
import { startSnippet } from './run';
import { SnippetForm, TransferForm } from './SnippetForms';
import { matchesSnippet } from './vars';

/**
 * Snippets as a utility pane on the right of the terminal (GNOME HIG «Utility
 * panes»): search, categories as folding groups, and the same insert / run
 * semantics as the quick picker — Enter or a double click types the command
 * into the active terminal, Ctrl+Enter (⌘↩) runs it, dangerous commands are
 * confirmed first (ADR-0014). Rows have the native context menu. In a window
 * narrower than `PANE_OVERLAY_BELOW` the pane lies over the terminal instead
 * of taking its width.
 */
export function SnippetsPane() {
  const open = useSnippetsPane((s) => s.open);
  return open ? <PaneBody /> : null;
}

const NARROW_QUERY = `(max-width: ${PANE_OVERLAY_BELOW - 0.02}px)`;

function subscribeNarrow(onChange: () => void): () => void {
  const mq = window.matchMedia(NARROW_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

/** The window is too narrow to give the pane its own column. */
function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NARROW_QUERY).matches);
}

interface Group {
  /** The category ('' = none). */
  key: string;
  label: string;
  items: Snippet[];
}

const NO_CATEGORY = 'Без категории';

/** Named categories alphabetically, snippets without one last. */
function groupByCategory(list: readonly Snippet[]): Group[] {
  const by = new Map<string, Snippet[]>();
  for (const s of list) {
    const items = by.get(s.category);
    if (items) items.push(s);
    else by.set(s.category, [s]);
  }
  const named = [...by.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const groups = named.map((key) => ({ key, label: key, items: by.get(key)! }));
  const rest = by.get('');
  if (rest) groups.push({ key: '', label: NO_CATEGORY, items: rest });
  return groups;
}

type Row =
  | { kind: 'group'; key: string; group: Group; expanded: boolean; pos: number; size: number }
  | {
      kind: 'snippet';
      key: string;
      snippet: Snippet;
      /** The group row's key; null in a list without categories. */
      parent: string | null;
      pos: number;
      size: number;
    };

/** The visible tree rows, top to bottom (groups are folded unless searching). */
function visibleRows(groups: Group[], collapsed: readonly string[], searching: boolean): Row[] {
  const leaf = (s: Snippet, parent: string | null, i: number, size: number): Row => ({
    kind: 'snippet',
    key: `s:${s.id}`,
    snippet: s,
    parent,
    pos: i + 1,
    size,
  });
  // Nothing is categorised: a plain list, no lone «Без категории» header.
  if (groups.length === 1 && groups[0]!.key === '') {
    const items = groups[0]!.items;
    return items.map((s, i) => leaf(s, null, i, items.length));
  }
  return groups.flatMap((g, gi): Row[] => {
    const key = `g:${g.key}`;
    const expanded = searching || !collapsed.includes(g.key);
    const header: Row = {
      kind: 'group',
      key,
      group: g,
      expanded,
      pos: gi + 1,
      size: groups.length,
    };
    return expanded
      ? [header, ...g.items.map((s, i) => leaf(s, key, i, g.items.length))]
      : [header];
  });
}

const isRunChord = (e: { ctrlKey: boolean; metaKey: boolean }) => e.ctrlKey || e.metaKey;

/**
 * Insert (or run) into the active terminal, as the picker does. Focus goes to
 * the terminal first, so the variables or danger dialog returns it there.
 */
function insertSnippet(s: Snippet, execute: boolean) {
  focusActiveTerminal();
  startSnippet(s, execute);
}

function PaneBody() {
  // Tooltips and hints show the current bindings.
  useBindings();
  const width = useSnippetsPane((s) => s.width);
  const onlyFavorites = useSnippetsPane((s) => s.onlyFavorites);
  const collapsed = useSnippetsPane((s) => s.collapsed);
  const pendingNew = useSnippetsPane((s) => s.pendingNew);
  const pendingFocus = useSnippetsPane((s) => s.pendingFocus);
  const narrow = useNarrowWindow();
  const { snippets, loaded, load } = useSnippets();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<Snippet | null>(null);
  const [transfer, setTransfer] = useState<'import' | 'export' | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!loaded) load().catch(reportError);
  }, [loaded, load]);

  // Opened from the keyboard (chord, menu, palette): start in the search field.
  useEffect(() => {
    if (!pendingFocus) return;
    useSnippetsPane.setState({ pendingFocus: false });
    searchRef.current?.focus();
  }, [pendingFocus]);

  const categories = useMemo(
    () =>
      [...new Set(snippets.map((s) => s.category).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [snippets],
  );
  const searching = query.trim() !== '';
  const shown = useMemo(
    () => snippets.filter((s) => (!onlyFavorites || s.favorite) && matchesSnippet(s, query)),
    [snippets, onlyFavorites, query],
  );
  const rows = useMemo(
    () => visibleRows(groupByCategory(shown), collapsed, searching),
    [shown, collapsed, searching],
  );
  const current = rows.some((r) => r.key === active) ? active : (rows[0]?.key ?? null);

  // The new-snippet form is asked for through the store (menu, palette, «+»).
  const formTarget: Snippet | 'new' | null = pendingNew ? 'new' : editing;
  const closeForm = () => {
    setEditing(null);
    useSnippetsPane.setState({ pendingNew: false });
  };
  const newSnippet = () => useSnippetsPane.setState({ pendingNew: true });

  const focusRow = (key: string) => {
    setActive(key);
    const els = treeRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [];
    for (const el of els) if (el.dataset.row === key) el.focus();
  };

  const rowMenu = (s: Snippet): CtxItem[] => [
    { label: 'Вставить', action: () => insertSnippet(s, false) },
    { label: 'Выполнить', action: () => insertSnippet(s, true) },
    'separator',
    { label: 'Изменить…', action: () => setEditing(s) },
    {
      label: s.favorite ? 'Убрать из избранного' : 'В избранное',
      action: () => setFavorite(s, !s.favorite),
    },
    'separator',
    { label: 'Удалить', action: () => removeSnippet(s) },
  ];

  const moreMenu = (): CtxItem[] => [
    { label: 'Импорт…', action: () => setTransfer('import') },
    snippets.length > 0 && { label: 'Экспорт…', action: () => setTransfer('export') },
    'separator',
    {
      label: 'Показать только избранные',
      checked: onlyFavorites,
      action: () => useSnippetsPane.getState().setOnlyFavorites(!onlyFavorites),
    },
  ];

  function onTreeKey(e: KeyboardEvent<HTMLDivElement>) {
    // The row the key went to (focus may have moved before React saw it).
    const target = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-row]') : null;
    const key = target?.dataset.row ?? current;
    const i = rows.findIndex((r) => r.key === key);
    const row = rows[i];
    if (!row) return;
    const go = (j: number) => {
      const next = rows[Math.min(rows.length - 1, Math.max(0, j))];
      if (next) focusRow(next.key);
    };
    const toggle = (g: Group) => useSnippetsPane.getState().toggleCategory(g.key);
    let handled = true;
    switch (e.key) {
      case 'ArrowDown':
        go(i + 1);
        break;
      case 'ArrowUp':
        if (i === 0) searchRef.current?.focus();
        else go(i - 1);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(rows.length - 1);
        break;
      case 'ArrowRight':
        if (row.kind === 'group') {
          if (!row.expanded) toggle(row.group);
          else go(i + 1);
        }
        break;
      case 'ArrowLeft':
        if (row.kind === 'group') {
          if (row.expanded && !searching) toggle(row.group);
        } else if (row.parent) focusRow(row.parent);
        break;
      case 'Enter':
        if (row.kind === 'group') toggle(row.group);
        else insertSnippet(row.snippet, isRunChord(e));
        break;
      case ' ':
        if (row.kind === 'group') toggle(row.group);
        else handled = false;
        break;
      case 'Delete':
        if (row.kind === 'snippet') void removeSnippet(row.snippet);
        else handled = false;
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onSearchKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' && current) {
      e.preventDefault();
      focusRow(current);
    } else if (e.key === 'Enter') {
      // The first match, as in the quick picker.
      const first = rows.find((r) => r.kind === 'snippet');
      e.preventDefault();
      if (first?.kind === 'snippet') insertSnippet(first.snippet, isRunChord(e));
    } else if (e.key === 'Escape' && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
    }
  }

  // Esc leaves the pane for the terminal; over the terminal it also hides it.
  function onPaneKey(e: KeyboardEvent<HTMLElement>) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.preventDefault();
    if (narrow) hideSnippetsPane();
    else focusActiveTerminal();
  }

  const toggleChord = chordLabel('toggleSnippetsPane');
  const runChord = formatChord(isMac ? 'Meta+Enter' : 'Ctrl+Enter');

  return (
    <>
      <aside
        data-snippets-pane=""
        data-overlay={narrow ? '' : undefined}
        aria-label="Панель сниппетов"
        style={{ width }}
        onKeyDown={onPaneKey}
        className={cn(
          // A card with insets beside the terminal (ADR-0035 §8); the gutter on its
          // left is the resize edge. Over a narrow window it floats on the terminal.
          'relative flex min-h-0 max-w-full shrink-0 flex-col py-(--panel-inset) pr-(--panel-inset) pl-(--panel-gap)',
          narrow ? 'absolute inset-y-0 right-0 z-20' : 'bg-background',
        )}
      >
        <ResizeHandle width={width} />
        <Panel
          className={cn('flex-1', narrow && 'shadow-float')}
          title="Сниппеты"
          actions={
            <>
              <Button
                variant="primary"
                icon={<Plus size={16} />}
                aria-label={t('ui3.terminal.snippets.newHint')}
                onClick={newSnippet}
              >
                {t('ui3.terminal.snippets.new')}
              </Button>
              <span className="flex items-center gap-1">
                <IconButton
                  label="Меню сниппетов"
                  aria-haspopup="menu"
                  icon={<MoreHorizontal size={16} />}
                  onClick={(e) =>
                    void showContextMenu(moreMenu(), belowElement(e.currentTarget), e.currentTarget)
                  }
                />
                <IconButton
                  label={toggleChord ? `Скрыть панель (${toggleChord})` : 'Скрыть панель'}
                  icon={<X size={16} />}
                  onClick={hideSnippetsPane}
                />
              </span>
            </>
          }
          toolbar={
            <div className="flex h-(--h-toolbar) items-center px-(--pad-x)">
              <SearchInput
                className="min-w-0 flex-1"
                inputRef={searchRef}
                aria-label="Поиск сниппетов"
                placeholder="Имя, команда, #тег…"
                value={query}
                onValueChange={setQuery}
                onKeyDown={onSearchKey}
              />
            </div>
          }
          footer={
            <span className="truncate">
              {formatChord('Enter')} — вставить · {runChord} — выполнить
            </span>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-auto pb-2">
            {rows.length === 0 ? (
              snippets.length > 0 && (searching || onlyFavorites) ? (
                <EmptyState
                  icon={<SearchX size={20} />}
                  title="Ничего не найдено"
                  description={
                    onlyFavorites && !searching
                      ? 'В избранном пока пусто.'
                      : 'Попробуйте другое слово или #тег.'
                  }
                  action={
                    <Button
                      onClick={() => {
                        setQuery('');
                        useSnippetsPane.getState().setOnlyFavorites(false);
                      }}
                    >
                      {t('ui4.admin.resetFilter')}
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={<TextCursorInput size={20} />}
                  title="Сниппетов пока нет"
                  description="Сохраняйте частые команды с переменными {{имя}} и вставляйте их в терминал."
                  action={
                    <Button icon={<Plus size={16} />} onClick={newSnippet}>
                      Создать сниппет
                    </Button>
                  }
                />
              )
            ) : (
              <div
                ref={treeRef}
                role="tree"
                aria-label="Сниппеты"
                onKeyDown={onTreeKey}
                className="flex flex-col"
              >
                {rows.map((row) =>
                  row.kind === 'group' ? (
                    <div
                      key={row.key}
                      data-row={row.key}
                      role="treeitem"
                      aria-label={row.group.label}
                      aria-expanded={row.expanded}
                      aria-level={1}
                      aria-posinset={row.pos}
                      aria-setsize={row.size}
                      tabIndex={row.key === current ? 0 : -1}
                      onFocus={() => setActive(row.key)}
                      onClick={() => useSnippetsPane.getState().toggleCategory(row.group.key)}
                      className="flex h-(--table-row-height) shrink-0 items-center gap-1 px-(--pad-x) text-body font-medium text-muted-foreground select-none -outline-offset-2 hover:bg-accent hover:text-foreground focus:bg-selection"
                    >
                      <ChevronRight
                        size={16}
                        aria-hidden
                        className={cn(
                          'shrink-0 transition-transform duration-(--motion-micro)',
                          row.expanded && 'rotate-90',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate">{row.group.label}</span>
                      <span className="text-caption tabular-nums">{row.group.items.length}</span>
                    </div>
                  ) : (
                    <SnippetRow
                      key={row.key}
                      row={row}
                      current={row.key === current}
                      onFocus={() => setActive(row.key)}
                      menu={() => rowMenu(row.snippet)}
                    />
                  ),
                )}
              </div>
            )}
          </div>
        </Panel>
      </aside>

      <Dialog
        open={formTarget !== null}
        title={formTarget === 'new' ? 'Новый сниппет' : `Сниппет «${formTarget?.name ?? ''}»`}
        onClose={closeForm}
        width={600}
      >
        {formTarget !== null && (
          <SnippetForm
            key={formTarget === 'new' ? 'new' : formTarget.id}
            initial={formTarget === 'new' ? null : formTarget}
            categories={categories}
            onDone={closeForm}
          />
        )}
      </Dialog>
      <Dialog
        open={transfer !== null}
        title={transfer === 'import' ? 'Импорт сниппетов' : 'Экспорт сниппетов'}
        onClose={() => setTransfer(null)}
      >
        {transfer && <TransferForm mode={transfer} onDone={() => setTransfer(null)} />}
      </Dialog>
    </>
  );
}

function SnippetRow({
  row,
  current,
  onFocus,
  menu,
}: {
  row: Extract<Row, { kind: 'snippet' }>;
  current: boolean;
  onFocus: () => void;
  menu: () => CtxItem[];
}) {
  const s = row.snippet;
  const preview = s.command.split('\n')[0] ?? '';
  const previewId = `snippet-preview-${s.id}`;
  return (
    <div
      data-row={row.key}
      role="treeitem"
      aria-label={s.name}
      aria-describedby={previewId}
      aria-level={row.parent ? 2 : 1}
      aria-posinset={row.pos}
      aria-setsize={row.size}
      tabIndex={current ? 0 : -1}
      title={s.description ? `${s.description}\n\n${s.command}` : s.command}
      onFocus={onFocus}
      onDoubleClick={() => insertSnippet(s, false)}
      {...contextMenuHandlers(menu)}
      className={cn(
        'flex shrink-0 flex-col justify-center py-1.5 pr-(--pad-x) select-none -outline-offset-2 hover:bg-accent focus:bg-selection',
        // Full-width rows like a table's; level 2 lines up with the group's name
        // (chevron 16 px + gap 4 px), level 1 with the search field.
        row.parent ? 'pl-[calc(var(--pad-x)+1.25rem)]' : 'pl-(--pad-x)',
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-body font-medium">{s.name}</span>
        {s.favorite && (
          <Star size={12} aria-label="В избранном" className="shrink-0 fill-warning text-warning" />
        )}
      </span>
      <code id={previewId} className="truncate font-mono text-caption text-muted-foreground">
        {preview}
      </code>
    </div>
  );
}

const WIDTH_STEP = 16;

/**
 * The pane's left edge: drag, or ←/→ when focused (window splitter pattern),
 * Enter or a double click — the default width. An edge of the window, not a
 * divider between two panes, so it stays this handle rather than `SplitPane`.
 */
function ResizeHandle({ width }: { width: number }) {
  const setWidth = useSnippetsPane((s) => s.setWidth);
  const drag = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Ширина панели сниппетов"
      aria-valuemin={PANE_WIDTH_MIN}
      aria-valuemax={PANE_WIDTH_MAX}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        // The handle is on the left edge: moving left widens the pane.
        if (d) setWidth(d.width + d.x - e.clientX);
      }}
      onPointerUp={(e) => {
        drag.current = null;
        e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onDoubleClick={() => setWidth(PANE_WIDTH_DEFAULT)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          setWidth(PANE_WIDTH_DEFAULT);
          return;
        }
        const step = e.shiftKey ? WIDTH_STEP * 4 : WIDTH_STEP;
        const next =
          e.key === 'ArrowLeft'
            ? width + step
            : e.key === 'ArrowRight'
              ? width - step
              : e.key === 'Home'
                ? PANE_WIDTH_MIN
                : e.key === 'End'
                  ? PANE_WIDTH_MAX
                  : null;
        if (next === null) return;
        e.preventDefault();
        setWidth(next);
      }}
      // The `SplitPane gap` look: the gutter left of the card, a thin grip in its
      // middle lit on hover and focus.
      className="group/edge absolute inset-y-0 left-0 z-10 w-(--panel-gap) cursor-col-resize touch-none outline-none"
    >
      <span
        aria-hidden
        className="absolute inset-y-2 left-1/2 w-0.5 -translate-x-1/2 rounded-full transition-colors group-hover/edge:bg-primary/60 group-focus-visible/edge:bg-primary"
      />
    </div>
  );
}
