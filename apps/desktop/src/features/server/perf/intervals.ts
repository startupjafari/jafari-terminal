import type { Settings } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';
import { useSettings } from '../../../stores/settings';

/**
 * Refresh intervals of every server monitor (ТЗ §29 «настраиваемые
 * интервалы мониторинга»): the one place that defines them. Settings store
 * only what the user changed (`monitoring.intervals`, seconds by id); a
 * monitor without an entry uses its default here, clamped to its bounds.
 */
export type MonitorId =
  | 'statusBar'
  | 'overview'
  | 'inventory'
  | 'processes'
  | 'services'
  | 'storage'
  | 'dockerStats'
  | 'netTraffic'
  | 'dbActivity';

export interface MonitorDef {
  id: MonitorId;
  label: MessageKey;
  hint: MessageKey;
  /** Seconds. */
  defaultSecs: number;
  minSecs: number;
  maxSecs: number;
  /** What the Settings pane offers (the default among them). */
  choices: readonly number[];
}

export const MONITORS: readonly MonitorDef[] = [
  {
    id: 'statusBar',
    label: 'perf.mon.statusBar',
    hint: 'perf.mon.statusBarHint',
    defaultSecs: 4,
    minSecs: 2,
    maxSecs: 60,
    choices: [2, 4, 10, 30, 60],
  },
  {
    id: 'overview',
    label: 'perf.mon.overview',
    hint: 'perf.mon.overviewHint',
    defaultSecs: 5,
    minSecs: 2,
    maxSecs: 300,
    choices: [2, 5, 10, 30, 60],
  },
  {
    id: 'inventory',
    label: 'perf.mon.inventory',
    hint: 'perf.mon.inventoryHint',
    defaultSecs: 30,
    minSecs: 15,
    maxSecs: 600,
    choices: [15, 30, 60, 300],
  },
  {
    id: 'processes',
    label: 'perf.mon.processes',
    hint: 'perf.mon.processesHint',
    defaultSecs: 2,
    minSecs: 1,
    maxSecs: 60,
    choices: [1, 2, 5, 10, 30],
  },
  {
    id: 'services',
    label: 'perf.mon.services',
    hint: 'perf.mon.servicesHint',
    defaultSecs: 10,
    minSecs: 5,
    maxSecs: 300,
    choices: [5, 10, 30, 60],
  },
  {
    id: 'storage',
    label: 'perf.mon.storage',
    hint: 'perf.mon.storageHint',
    defaultSecs: 5,
    minSecs: 2,
    maxSecs: 300,
    choices: [2, 5, 10, 30, 60],
  },
  {
    id: 'dockerStats',
    label: 'perf.mon.dockerStats',
    hint: 'perf.mon.dockerStatsHint',
    defaultSecs: 5,
    minSecs: 2,
    maxSecs: 120,
    choices: [2, 5, 10, 30, 60],
  },
  {
    id: 'netTraffic',
    label: 'perf.mon.netTraffic',
    hint: 'perf.mon.netTrafficHint',
    defaultSecs: 3,
    minSecs: 1,
    maxSecs: 60,
    choices: [1, 3, 5, 10, 30],
  },
  {
    id: 'dbActivity',
    label: 'perf.mon.dbActivity',
    hint: 'perf.mon.dbActivityHint',
    defaultSecs: 5,
    minSecs: 2,
    maxSecs: 120,
    choices: [2, 5, 10, 30, 60],
  },
];

const BY_ID = new Map(MONITORS.map((m) => [m.id, m]));

export function monitorDef(id: MonitorId): MonitorDef {
  return BY_ID.get(id)!;
}

/** The interval of `id` in seconds: the user's value clamped to its bounds, else the default. */
export function intervalSecs(id: MonitorId, settings: Settings | null | undefined): number {
  const def = monitorDef(id);
  const v = settings?.monitoring?.intervals?.[id];
  if (typeof v !== 'number' || !Number.isFinite(v)) return def.defaultSecs;
  return Math.min(def.maxSecs, Math.max(def.minSecs, Math.round(v)));
}

/** The interval of `id` now, ms (for loops outside React). */
export function monitorIntervalMs(id: MonitorId): number {
  return intervalSecs(id, useSettings.getState().settings) * 1000;
}

/** The interval of `id`, ms; re-renders when the setting changes. */
export function useMonitorInterval(id: MonitorId): number {
  return useSettings((s) => intervalSecs(id, s.settings)) * 1000;
}

/** The settings change that sets `id` to `secs` (the default removes the entry). */
export function withInterval(
  settings: Settings,
  id: MonitorId,
  secs: number | null,
): Settings['monitoring'] {
  const intervals = { ...(settings.monitoring?.intervals ?? {}) };
  const def = monitorDef(id);
  if (secs === null || secs === def.defaultSecs) delete intervals[id];
  else intervals[id] = Math.min(def.maxSecs, Math.max(def.minSecs, Math.round(secs)));
  // The load thresholds live in the same group: an interval change keeps them.
  return { intervals, thresholds: settings.monitoring?.thresholds ?? {} };
}

/** Saves the interval of `id` (null: back to the default). */
export function setMonitorInterval(id: MonitorId, secs: number | null): Promise<void> {
  const store = useSettings.getState();
  const base = store.settings;
  if (!base) return Promise.resolve();
  return store.save({ monitoring: withInterval(base, id, secs) });
}

/**
 * The Overview kept its interval in localStorage before it became a setting
 * (MODERNIZATION_PLAN §3.3: an old key is read once as the starting value,
 * then removed).
 */
export const LEGACY_OVERVIEW_KEY = 'jafari-terminal.server.overviewInterval';

export function legacyOverviewSecs(): number | null {
  try {
    const raw = localStorage.getItem(LEGACY_OVERVIEW_KEY);
    if (raw === null) return null;
    const ms = Number(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : null;
  } catch {
    return null;
  }
}

let migrated = false;

/** Moves the legacy Overview interval into settings once they are loaded. */
export function migrateLegacyInterval(settings: Settings | null): void {
  if (migrated || !settings) return;
  migrated = true;
  const secs = legacyOverviewSecs();
  if (secs === null) return;
  const done = () => {
    try {
      localStorage.removeItem(LEGACY_OVERVIEW_KEY);
    } catch {
      // Storage unavailable: nothing to clean.
    }
  };
  if (settings.monitoring?.intervals?.overview !== undefined) return done();
  void setMonitorInterval('overview', secs).then(done, () => {});
}

useSettings.subscribe((s) => migrateLegacyInterval(s.settings));

/** For tests. */
export function resetLegacyMigration() {
  migrated = false;
}
