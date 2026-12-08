import { describe, expect, it } from 'vitest';

import {
  areaPath,
  gapLimit,
  linePath,
  MIN_GAP_MS,
  nearestIndex,
  niceAxis,
  niceStep,
  segments,
  spanLabel,
} from './chart';
import { rate } from './format';

describe('chart gaps (ТЗ §11: no values invented over missing samples)', () => {
  it('a hole is three median steps, at least MIN_GAP_MS', () => {
    expect(gapLimit([])).toBe(MIN_GAP_MS);
    expect(gapLimit([0, 4000, 8000, 12_000])).toBe(12_000);
    expect(gapLimit([0, 1000, 2000])).toBe(MIN_GAP_MS);
    expect(gapLimit([0, 60_000, 120_000])).toBe(180_000);
  });

  it('a missing value or a hole in time breaks the line; a lone sample stays (a dot)', () => {
    const times = [0, 5000, 10_000, 15_000, 80_000, 85_000, 90_000];
    const values = [1, 2, null, 4, 5, 6, null];
    expect(segments(values, times)).toEqual([[0, 1], [3], [4, 5]]);
  });

  it('never joins across a pause even when both ends are known', () => {
    const times = [0, 5000, 10_000, 600_000, 605_000];
    expect(segments([1, 1, 1, 1, 1], times)).toEqual([
      [0, 1, 2],
      [3, 4],
    ]);
  });

  it('paths: one subpath per run of two or more, singles left to the dots', () => {
    const runs: [number, number][][] = [
      [
        [0, 10],
        [5, 20],
      ],
      [[9, 9]],
      [
        [10, 1],
        [12, 2],
      ],
    ];
    expect(linePath(runs)).toBe('M0.0 10.0L5.0 20.0M10.0 1.0L12.0 2.0');
    expect(areaPath(runs, 30)).toBe(
      'M0.0 10.0L5.0 20.0L5.0 30.0L0.0 30.0ZM10.0 1.0L12.0 2.0L12.0 30.0L10.0 30.0Z',
    );
  });
});

describe('chart axis', () => {
  it('rounds steps to 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10ⁿ', () => {
    expect(niceStep(0.3)).toBeCloseTo(0.3);
    expect(niceStep(0.31)).toBeCloseTo(0.4);
    expect(niceStep(1.7)).toBe(2);
    expect(niceStep(2.2)).toBe(2.5);
    expect(niceStep(7)).toBe(8);
    expect(niceStep(9)).toBe(10);
    expect(niceStep(0)).toBe(1);
  });

  it('percent keeps 0…100', () => {
    expect(niceAxis(100, 4, 'fixed')).toEqual({ max: 100, ticks: [0, 25, 50, 75, 100] });
  });

  it('bytes per second: a round top in binary units, readable labels', () => {
    const a = niceAxis(37.4 * 1024, 2, 'bytes');
    expect(a.max).toBe(40 * 1024);
    expect(a.ticks.map(rate)).toEqual(['0 Б/с', '20 КБ/с', '40 КБ/с']);
    const b = niceAxis(3.3 * 1024 ** 2, 4, 'bytes');
    expect(b.ticks.map(rate)).toEqual(['0 Б/с', '1.0 МБ/с', '2.0 МБ/с', '3.0 МБ/с', '4.0 МБ/с']);
  });

  it('load: a round decimal top', () => {
    expect(niceAxis(4, 2, 'number').max).toBe(4);
    expect(niceAxis(2.3, 2, 'number').max).toBe(3);
    expect(niceAxis(0, 2, 'number').max).toBe(1);
  });
});

describe('chart helpers', () => {
  it('finds the nearest sample by time', () => {
    const times = [0, 10, 20, 30];
    expect(nearestIndex([], 5)).toBe(-1);
    expect(nearestIndex(times, -5)).toBe(0);
    expect(nearestIndex(times, 14)).toBe(1);
    expect(nearestIndex(times, 16)).toBe(2);
    expect(nearestIndex(times, 99)).toBe(3);
  });

  it('names the span', () => {
    expect(spanLabel(15 * 60_000)).toBe('15 мин');
    expect(spanLabel(60 * 60_000)).toBe('1 ч');
    expect(spanLabel(90 * 60_000)).toBe('1 ч 30 мин');
  });
});
