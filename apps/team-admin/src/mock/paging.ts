import type { Paged, SortDir } from '@jafari-terminal/shared-types/team';

import type { PageQuery } from '../api/types';
import { fail } from './util';

/*
 * The mock of the server's paging (crates/jafari-team-server/src/http/listing.rs),
 * with the same rules: the list's own filters and the free-text search (every word,
 * case-insensitive, in one of the row's values) come first, then the sort (a stable
 * one; empty values last in both directions), then the page cut. A page past the end
 * answers with the last page. Counts are taken over the whole list.
 */

export const PAGE_DEFAULT = 25;
export const PAGE_MAX = 200;

/** A sort value: `null` (no value) sorts after the values in both directions. */
export type SortKey = string | number | boolean | null | undefined;

export interface ListSpec<T> {
  /** The list's own filters. */
  filter?: (row: T) => boolean;
  /** Values the free-text search looks in. */
  search?: (row: T) => readonly (string | null | undefined)[];
  /** Sortable columns. */
  sorts?: Record<string, (row: T) => SortKey>;
  /** Tags of one row, counted over the whole list. */
  tags?: (row: T, add: (tag: string, when?: boolean) => void) => void;
  /** Counts that do not come from this list's rows. */
  counts?: Record<string, number>;
}

function compare(a: SortKey, b: SortKey, dir: SortDir): number {
  const emptyA = a === null || a === undefined;
  const emptyB = b === null || b === undefined;
  if (emptyA || emptyB) return emptyA === emptyB ? 0 : emptyA ? 1 : -1;
  const x = typeof a === 'string' ? a.toLowerCase() : Number(a);
  const y = typeof b === 'string' ? b.toLowerCase() : Number(b);
  const ordered = x < y ? -1 : x > y ? 1 : 0;
  return dir === 'desc' ? -ordered : ordered;
}

export function paginate<T>(rows: readonly T[], query: PageQuery, spec: ListSpec<T>): Paged<T> {
  const counts: Record<string, number> = {};
  const add = (tag: string, when = true) => {
    if (when) counts[tag] = (counts[tag] ?? 0) + 1;
  };
  if (spec.tags) for (const row of rows) spec.tags(row, add);
  Object.assign(counts, spec.counts);

  const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  let kept = rows.filter((row) => {
    if (spec.filter && !spec.filter(row)) return false;
    if (!words.length || !spec.search) return true;
    const hay = spec.search(row).map((v) => (v ?? '').toLowerCase());
    return words.every((w) => hay.some((h) => h.includes(w)));
  });

  if (query.sort) {
    const key = spec.sorts?.[query.sort];
    if (!key) fail(400, 'invalid', `this list cannot be sorted by ${query.sort}`);
    const dir = query.dir ?? 'asc';
    kept = kept
      .map((row, i) => ({ row, i, k: key(row) }))
      .sort((a, b) => compare(a.k, b.k, dir) || a.i - b.i)
      .map((x) => x.row);
  }

  const limit = Math.min(Math.max(query.limit ?? PAGE_DEFAULT, 1), PAGE_MAX);
  const total = kept.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(query.page, 1), pages);
  return {
    items: kept.slice((page - 1) * limit, page * limit),
    total,
    page,
    limit,
    unfiltered: rows.length,
    counts,
  };
}
