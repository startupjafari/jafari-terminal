import { create } from 'zustand';
import type {
  SessionLogSettings,
  Settings,
  // ── s7b ──
  SmartVizSettings,
  // ── end s7b ──
  TerminalSettings,
  UpdateSettings,
} from '@jafari-terminal/shared-types';

import { api } from '../ipc/api';
import { onCoreEvent } from '../ipc/events';

/**
 * A change to the settings. The nested groups take only the fields that
 * change (`{ terminal: { fontSize: 14 } }`): they are merged into the saved
 * group when the save runs, so two quick changes (a toggle, then ⌘+) never
 * write each other's old values back.
 */
export type SettingsPatch = Omit<
  Partial<Settings>,
  'terminal' | 'sessionLogging' | 'smartViz' | 'updates'
> & {
  terminal?: Partial<TerminalSettings>;
  sessionLogging?: Partial<SessionLogSettings>;
  // ── s7b ──
  smartViz?: Partial<SmartVizSettings>;
  // ── end s7b ──
  updates?: Partial<UpdateSettings>;
};

// ── s7b ──
export const SMART_VIZ_DEFAULTS: SmartVizSettings = { enabled: true, muted: [] };
// ── end s7b ──
export const UPDATE_DEFAULTS: UpdateSettings = { checkAutomatically: true, skippedVersion: '' };

export function mergeSettings(base: Settings, patch: SettingsPatch): Settings {
  return {
    ...base,
    ...patch,
    terminal: { ...base.terminal, ...patch.terminal },
    sessionLogging: { ...base.sessionLogging, ...patch.sessionLogging },
    // ── s7b ── (a build without the group may hand settings without it)
    smartViz: { ...SMART_VIZ_DEFAULTS, ...base.smartViz, ...patch.smartViz },
    // ── end s7b ──
    updates: { ...UPDATE_DEFAULTS, ...base.updates, ...patch.updates },
  };
}

interface SettingsState {
  settings: Settings | null;
  load: () => Promise<void>;
  /** Saves through the core, one save after another; rejects with the core's refusal. */
  save: (patch: SettingsPatch) => Promise<void>;
}

/** Saves not finished yet: a reload meanwhile may predate them. */
let pending = 0;
/** Bumped by every finished save: a reload that started before is stale. */
let epoch = 0;
/** Saves run one after another, each on top of the one before. */
let queue: Promise<void> = Promise.resolve();

export const useSettings = create<SettingsState>((set, get) => ({
  settings: null,
  load: async () => {
    const at = epoch;
    const settings = await api.settingsGet();
    // A save in flight (or one that ended meanwhile) brings its own answer.
    if (pending === 0 && at === epoch) set({ settings });
  },
  save: async (patch) => {
    pending += 1;
    const run = queue.then(async () => {
      const base = get().settings ?? (await api.settingsGet());
      const saved = await api.settingsSave(mergeSettings(base, patch));
      epoch += 1;
      set({ settings: saved });
    });
    queue = run.catch(() => {});
    try {
      await run;
    } finally {
      pending -= 1;
    }
  },
}));

/**
 * Keeps this window's copy of the settings current. Every save goes through
 * the core, which announces `settingsChanged` to every window (the core-event
 * relay emits to all WebViews), so a change made in the Settings window
 * reaches the main window — and the other way round (⌘+ zooms the terminal
 * font while Settings is open) — at once. The main window does this in
 * `App`'s core-event switch; the auxiliary windows call this. Returns the
 * stop function.
 */
export function startSettingsSync(onError: (e: unknown) => void = () => {}): () => void {
  const stop = onCoreEvent((event) => {
    if (event.type === 'settingsChanged') useSettings.getState().load().catch(onError);
  });
  return () => {
    stop.then((f) => f()).catch(() => {});
  };
}
