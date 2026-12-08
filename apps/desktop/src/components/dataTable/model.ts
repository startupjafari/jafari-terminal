/**
 * Pure parts of DataTable: sorting, the selection model, the rendered window
 * and the per-table view state kept in localStorage. No React here, so each
 * rule is testable on its own.
 */

export type SortDirection = 'asc' | 'desc';

export interface DataTableSort {
  column: string;
  direction: SortDirection;
}

export type SortValue = string | number | null | undefined;

/** Natural order for names: «file2» before «file10», case and accents ignored. */
const collator = new Intl.Collator(['ru', 'en'], { numeric: true, sensitivity: 'base' });

/** Compares two sort values; missing values go last in both directions. */
export function compareValues(a: SortValue, b: SortValue, direction: SortDirection): number {
  const aMissing = a === null || a === undefined;
  const bMissing = b === null || b === undefined;
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
  const c =
    typeof a === 'number' && typeof b === 'number' ? a - b : collator.compare(String(a), String(b));
  return direction === 'asc' ? c : -c;
}

/**
 * Rows ordered by `value` (stable: ties keep the incoming order). `group`
 * comes first and always ascends — folders above files whatever the column.
 */
export function sortRows<T>(
  rows: readonly T[],
  value: ((row: T) => SortValue) | undefined,
  direction: SortDirection,
  group?: (row: T) => number,
): readonly T[] {
  if (!value && !group) return rows;
  const keyed = rows.map((row, i) => ({
    row,
    i,
    g: group ? group(row) : 0,
    v: value ? value(row) : null,
  }));
  keyed.sort((a, b) => a.g - b.g || compareValues(a.v, b.v, direction) || a.i - b.i);
  return keyed.map((k) => k.row);
}

/** The next sort after a click on a column header: a new column starts at its first direction, the same one flips. */
export function nextSort(
  current: DataTableSort | null,
  column: string,
  descFirst = false,
): DataTableSort {
  if (current?.column === column)
    return { column, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  return { column, direction: descFirst ? 'desc' : 'asc' };
}

/** `ids` that are in `keep`, in display order. */
export function inOrder(ids: readonly string[], keep: ReadonlySet<string>): string[] {
  if (keep.size === 0) return [];
  return ids.filter((id) => keep.has(id));
}

/** The selection with `id` added or removed (Ctrl/⌘+click, Ctrl+Space). */
export function toggled(
  ids: readonly string[],
  selected: ReadonlySet<string>,
  id: string,
): string[] {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return inOrder(ids, next);
}

/** Rows `from`…`to` (either order); with `base`, added to it (Ctrl+Shift+click). */
export function ranged(
  ids: readonly string[],
  from: number,
  to: number,
  base?: ReadonlySet<string>,
): string[] {
  const [a, b] = from <= to ? [from, to] : [to, from];
  const span = ids.slice(Math.max(0, a), b + 1);
  if (!base || base.size === 0) return span;
  const next = new Set(base);
  span.forEach((id) => next.add(id));
  return inOrder(ids, next);
}

/** Row indexes worth rendering: the visible ones plus `overscan` on each side. */
export function visibleWindow(
  count: number,
  rowHeight: number,
  scrollTop: number,
  viewport: number,
  overscan: number,
): { start: number; end: number } {
  if (count === 0) return { start: 0, end: 0 };
  const first = Math.min(Math.max(0, Math.floor(scrollTop / rowHeight)), count - 1);
  const visible = Math.ceil(viewport / rowHeight) + 1;
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(count, first + visible + overscan),
  };
}

/**
 * Quick filter: rows where every word of `text` (case and accents ignored) is found in
 * at least one of `values(row)`. Empty text — `rows` as they are (same array).
 */
export function filterRows<T>(
  rows: readonly T[],
  text: string | undefined,
  values: (row: T) => readonly SortValue[],
): readonly T[] {
  const words = (text ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return rows;
  const fold = (v: string) => v.toLocaleLowerCase();
  return rows.filter((row) => {
    const hay = values(row)
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => fold(String(v)));
    return words.every((w) => hay.some((h) => h.includes(w)));
  });
}

/** A row group (Compose project, image repository): `null` from `groupBy` — no group. */
export interface RowGroup<L = unknown> {
  id: string;
  label: L;
  /** Order of the groups (natural, ascending); the id when left out. */
  sortKey?: string;
}

/** One line of the rendered list: a group header or a data row (index into `rows`). */
export type DisplayItem<L = unknown> =
  | { kind: 'group'; id: string; label: L; count: number; collapsed: boolean }
  | { kind: 'row'; row: number };

/**
 * Lays sorted rows out in groups: ungrouped rows first (as sorted), then each group —
 * ordered by `sortKey ?? id` — as a header followed by its rows in the sorted order,
 * unless the group is collapsed. `rows` — the visible data rows in display order (what
 * selection and the keyboard work on); `items` — every line, headers included.
 */
export function groupRows<T, L>(
  sorted: readonly T[],
  groupOf: (row: T) => RowGroup<L> | null,
  collapsed: ReadonlySet<string>,
): { rows: T[]; items: DisplayItem<L>[] } {
  const loose: T[] = [];
  const groups = new Map<string, { group: RowGroup<L>; rows: T[] }>();
  for (const row of sorted) {
    const g = groupOf(row);
    if (!g) {
      loose.push(row);
      continue;
    }
    const known = groups.get(g.id);
    if (known) known.rows.push(row);
    else groups.set(g.id, { group: g, rows: [row] });
  }
  const rows: T[] = [];
  const items: DisplayItem<L>[] = [];
  for (const row of loose) items.push({ kind: 'row', row: rows.push(row) - 1 });
  const ordered = [...groups.values()].sort((a, b) =>
    collator.compare(a.group.sortKey ?? a.group.id, b.group.sortKey ?? b.group.id),
  );
  for (const { group, rows: inGroup } of ordered) {
    const isCollapsed = collapsed.has(group.id);
    items.push({
      kind: 'group',
      id: group.id,
      label: group.label,
      count: inGroup.length,
      collapsed: isCollapsed,
    });
    if (isCollapsed) continue;
    for (const row of inGroup) items.push({ kind: 'row', row: rows.push(row) - 1 });
  }
  return { rows, items };
}

/** Grow weight of a column: `true` — 1, a number — itself, otherwise 0. */
export function growWeight(grow: boolean | number | undefined): number {
  if (grow === true) return 1;
  return typeof grow === 'number' && grow > 0 ? grow : 0;
}

/**
 * The cap of a growing column without its own `maxWidth`: three times its width, at
 * least 480 px — so one «name» column cannot take 60–80 % of a wide table. The rest of
 * the free width stays empty at the right.
 */
export function defaultGrowMax(width: number): number {
  return Math.max(width * 3, 480);
}

/** Column widths, hidden optional columns and the sort, remembered per table. */
export interface TableView {
  widths: Record<string, number>;
  hidden: string[];
  sort: DataTableSort | null;
  /** Collapsed row groups (`groupBy`). */
  collapsed?: string[];
}

const storageKey = (tableId: string) => `jafari-terminal.table.${tableId}`;

function isSort(v: unknown): v is DataTableSort {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return typeof s.column === 'string' && (s.direction === 'asc' || s.direction === 'desc');
}

/** What was saved for `tableId`; anything unreadable is dropped field by field. */
export function loadTableView(tableId: string | undefined): Partial<TableView> {
  if (!tableId) return {};
  try {
    const raw = localStorage.getItem(storageKey(tableId));
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<TableView> = {};
    if (data.widths && typeof data.widths === 'object') {
      out.widths = Object.fromEntries(
        Object.entries(data.widths as Record<string, unknown>).filter(
          (e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]),
        ),
      );
    }
    if (Array.isArray(data.hidden))
      out.hidden = data.hidden.filter((x): x is string => typeof x === 'string');
    if (data.sort === null || isSort(data.sort)) out.sort = data.sort;
    if (Array.isArray(data.collapsed))
      out.collapsed = data.collapsed.filter((x): x is string => typeof x === 'string');
    return out;
  } catch {
    return {};
  }
}

export function saveTableView(tableId: string, view: TableView) {
  try {
    localStorage.setItem(storageKey(tableId), JSON.stringify(view));
  } catch {
    // Storage unavailable: the layout lasts for this session only.
  }
}
