import { describe, expect, it } from 'vitest';

import { defaultSettings } from '../../test/fakeCore';
import { chartSpec, chipView } from './chips';
import { level } from './format';
import type { Sample } from './parse';
import { DEFAULT_THRESHOLDS, thresholdsOf, validThreshold, withThreshold } from './thresholds';

const sample = (over: Partial<Sample> = {}): Sample => ({
  at: 0,
  cpu: 55,
  mem: 55,
  memUsed: 1,
  memTotal: 2,
  disk: 55,
  diskUsed: 1,
  diskSize: 2,
  load1: 2.2,
  load5: 1,
  load15: 1,
  rx: 0,
  tx: 0,
  uptime: 60,
  ...over,
});

describe('load thresholds', () => {
  it('a level is judged on the shown value against the given thresholds', () => {
    expect(level(69.6)).toBe('warn');
    expect(level(49.4, { warn: 50, crit: 60 })).toBe('ok');
    expect(level(49.5, { warn: 50, crit: 60 })).toBe('warn');
    expect(level(60, { warn: 50, crit: 60 })).toBe('warn');
    expect(level(60.5, { warn: 50, crit: 60 })).toBe('crit');
  });

  it('only sane pairs count; the rest fall back to 70 / 90', () => {
    expect(validThreshold({ warn: 1, crit: 100 })).toBe(true);
    for (const bad of [
      { warn: 0, crit: 50 },
      { warn: 50, crit: 50 },
      { warn: 50, crit: 101 },
      { warn: 1.5, crit: 50 },
      null,
      'x',
    ])
      expect(validThreshold(bad)).toBe(false);
    expect(
      thresholdsOf({
        cpu: { warn: 10, crit: 20 },
        ram: { warn: 90, crit: 10 },
        junk: { warn: 1, crit: 2 },
      }),
    ).toEqual({ ...DEFAULT_THRESHOLDS, cpu: { warn: 10, crit: 20 } });
    expect(thresholdsOf(undefined)).toEqual(DEFAULT_THRESHOLDS);
  });

  it('stores only changes and keeps the intervals', () => {
    const s = {
      ...defaultSettings(),
      monitoring: { intervals: { overview: 30 }, thresholds: { ram: { warn: 60, crit: 80 } } },
    };
    expect(withThreshold(s, 'cpu', { warn: 50, crit: 95 })).toEqual({
      intervals: { overview: 30 },
      thresholds: { ram: { warn: 60, crit: 80 }, cpu: { warn: 50, crit: 95 } },
    });
    expect(withThreshold(s, 'ram', { warn: 70, crit: 90 })).toEqual({
      intervals: { overview: 30 },
      thresholds: {},
    });
    expect(withThreshold(s, 'ram', null).thresholds).toEqual({});
  });

  it('colour the chips and draw the chart lines', () => {
    const th = { ...DEFAULT_THRESHOLDS, cpu: { warn: 40, crit: 50 }, load: { warn: 30, crit: 50 } };
    expect(chipView('cpu', sample(), null).tone).toBe('ok');
    expect(chipView('cpu', sample(), null, '/', th).tone).toBe('crit');
    expect(chipView('ram', sample(), null, '/', th).tone).toBe('ok');
    // Load 2.2 on 4 CPUs is 55 %: past 50.
    const info = { os: null, kernel: null, cpus: 4, shell: null, updates: null, hostname: null };
    expect(chipView('load', sample(), info, '/', th).tone).toBe('crit');
    expect(chartSpec('cpu', [sample()], null, th)?.thresholds).toEqual([40, 50]);
    expect(chartSpec('load', [sample()], info, th)?.thresholds).toEqual([1.2, 2]);
  });
});
