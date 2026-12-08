/**
 * Row layout of the log list (UI v3 §21): with wrapping, each line takes as many rows
 * as its text needs at `cols` characters per row (the list is monospace, so this is
 * counted, not measured); without, one row each. Offsets are prefix sums in rows, so
 * the window in view is a binary search, not a walk over 50 000 lines.
 */

/** East Asian wide and fullwidth characters take two columns in a monospace font. */
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/g;
/** A tab advances to the next multiple of 8 columns; counted as 8 (an upper bound). */
const TAB = 8;

/** Rows `text` takes when wrapped at `cols` characters (break anywhere), at least 1. */
export function visualRows(text: string, cols: number): number {
  if (cols <= 0) return 1;
  let rows = 0;
  for (const part of text.split('\n')) {
    let width = part.length;
    if (width > 0) {
      width += part.match(WIDE)?.length ?? 0;
      for (let i = part.indexOf('\t'); i >= 0; i = part.indexOf('\t', i + 1)) width += TAB - 1;
    }
    rows += Math.max(1, Math.ceil(width / cols));
  }
  return Math.max(1, rows);
}

/**
 * Prefix sums of rows: `offsets[i]` is the row line `i` starts at, `offsets[n]` the
 * total. `rowsOf` null — one row per line.
 */
export function lineOffsets<T>(
  lines: readonly T[],
  rowsOf: ((line: T) => number) | null,
): number[] {
  const out = new Array<number>(lines.length + 1);
  out[0] = 0;
  for (let i = 0; i < lines.length; i++) out[i + 1] = out[i]! + (rowsOf ? rowsOf(lines[i]!) : 1);
  return out;
}

/** The first line whose rows reach past `row` (binary search over `offsets`). */
export function lineAt(offsets: readonly number[], count: number, row: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1]! <= row) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Lines to render for a viewport from row `top`, `rows` tall, with `overscan` lines each side. */
export function windowOf(
  offsets: readonly number[],
  count: number,
  top: number,
  rows: number,
  overscan: number,
): { first: number; last: number } {
  const first = Math.max(0, lineAt(offsets, count, Math.max(0, top)) - overscan);
  const last = Math.min(count, lineAt(offsets, count, top + rows) + 1 + overscan);
  return { first, last };
}
