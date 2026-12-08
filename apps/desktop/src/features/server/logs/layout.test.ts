import { describe, expect, it } from 'vitest';

import { lineAt, lineOffsets, visualRows, windowOf } from './layout';

describe('log row layout', () => {
  it('counts wrapped rows of monospace text', () => {
    expect(visualRows('', 80)).toBe(1);
    expect(visualRows('a'.repeat(80), 80)).toBe(1);
    expect(visualRows('a'.repeat(81), 80)).toBe(2);
    expect(visualRows('ab\ncd', 80)).toBe(2);
    // Wide characters take two columns, a tab up to eight.
    expect(visualRows('漢'.repeat(41), 80)).toBe(2);
    expect(visualRows('\t'.repeat(11), 80)).toBe(2);
    expect(visualRows('anything', 0)).toBe(1);
  });

  it('finds the lines in view by binary search', () => {
    const rows = [1, 3, 1, 2];
    const offsets = lineOffsets(rows, (r) => r);
    expect(offsets).toEqual([0, 1, 4, 5, 7]);
    expect(lineAt(offsets, rows.length, 0)).toBe(0);
    expect(lineAt(offsets, rows.length, 1)).toBe(1);
    expect(lineAt(offsets, rows.length, 3.5)).toBe(1);
    expect(lineAt(offsets, rows.length, 4)).toBe(2);
    expect(lineAt(offsets, rows.length, 99)).toBe(4);
    expect(windowOf(offsets, rows.length, 4, 1, 0)).toEqual({ first: 2, last: 4 });
    expect(windowOf(offsets, rows.length, 0, 100, 5)).toEqual({ first: 0, last: 4 });
    // Without wrapping every line is one row.
    expect(lineOffsets(['a', 'b'], null)).toEqual([0, 1, 2]);
  });
});
