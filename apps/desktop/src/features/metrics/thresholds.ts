import type { MetricThreshold, Settings } from '@jafari-terminal/shared-types';

import { CRIT_PCT, WARN_PCT } from './format';

/**
 * Load thresholds of the status bar's metrics (Настройки → Мониторинг):
 * where CPU, RAM, Disk and Load turn amber (`warn`, at or above) and red
 * (`crit`, above). Settings keep only what the user changed
 * (`monitoring.thresholds`); a metric without an entry uses 70 / 90, the
 * levels of the rest of the app. Pure: the hook is `useThresholds.ts`.
 */
export type ThresholdId = 'cpu' | 'ram' | 'disk' | 'load';

export const THRESHOLD_IDS: readonly ThresholdId[] = ['cpu', 'ram', 'disk', 'load'];

export type Thresholds = Record<ThresholdId, MetricThreshold>;

export const DEFAULT_THRESHOLD: MetricThreshold = { warn: WARN_PCT, crit: CRIT_PCT };

export const DEFAULT_THRESHOLDS: Thresholds = {
  cpu: DEFAULT_THRESHOLD,
  ram: DEFAULT_THRESHOLD,
  disk: DEFAULT_THRESHOLD,
  load: DEFAULT_THRESHOLD,
};

/** 1 ≤ warn < crit ≤ 100, whole numbers: the bounds the core checks too. */
export function validThreshold(v: unknown): v is MetricThreshold {
  if (typeof v !== 'object' || v === null) return false;
  const { warn, crit } = v as Record<string, unknown>;
  return (
    Number.isInteger(warn) &&
    Number.isInteger(crit) &&
    (warn as number) >= 1 &&
    (warn as number) < (crit as number) &&
    (crit as number) <= 100
  );
}

/** Every metric's thresholds: the stored ones that are valid, else the defaults. */
export function thresholdsOf(
  stored: Record<string, MetricThreshold> | null | undefined,
): Thresholds {
  const out = { ...DEFAULT_THRESHOLDS };
  for (const id of THRESHOLD_IDS) {
    const v = stored?.[id];
    if (validThreshold(v)) out[id] = { warn: v.warn, crit: v.crit };
  }
  return out;
}

/** The settings change that sets metric `id` (null or the defaults remove the entry). */
export function withThreshold(
  settings: Settings,
  id: ThresholdId,
  value: MetricThreshold | null,
): Settings['monitoring'] {
  const thresholds = { ...(settings.monitoring?.thresholds ?? {}) };
  const same =
    value !== null &&
    value.warn === DEFAULT_THRESHOLD.warn &&
    value.crit === DEFAULT_THRESHOLD.crit;
  if (value === null || same) delete thresholds[id];
  else if (validThreshold(value)) thresholds[id] = { warn: value.warn, crit: value.crit };
  return { intervals: settings.monitoring?.intervals ?? {}, thresholds };
}
