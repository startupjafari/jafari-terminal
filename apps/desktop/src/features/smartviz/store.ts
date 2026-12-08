import { create } from 'zustand';

import { useCapabilities } from '../server/capabilities';
import { sectionById, sectionState } from '../server/sections';
import { SMART_VIZ_DEFAULTS, useSettings } from '../../stores/settings';
import { setCommandSink } from './attach';
import { matchCommandLine, type VizKind, type VizSuggestion } from './match';

/** A suggestion shown beside a session's terminal. */
export interface ShownSuggestion extends VizSuggestion {
  /** Changes with every suggestion (restarts the chip's timer). */
  id: number;
  sessionId: string;
  /** When it was made (ms): a chip shown later — the tab was in classic mode — is not stale. */
  at: number;
}

interface SmartVizState {
  bySession: Record<string, ShownSuggestion>;
}

export const useSmartViz = create<SmartVizState>(() => ({ bySession: {} }));

let nextId = 1;

export function smartVizSettings() {
  return useSettings.getState().settings?.smartViz ?? SMART_VIZ_DEFAULTS;
}

/**
 * A line submitted in `sessionId`'s terminal: the last suggestion goes (a
 * new command ran), a new one comes if the line matches, the kind is not
 * muted and its section can open on this server now.
 */
export function onCommand(sessionId: string, line: string, cwd: string | null) {
  dismissSuggestion(sessionId);
  const settings = smartVizSettings();
  if (!settings.enabled || !line) return;
  const s = matchCommandLine(line, { cwd });
  if (!s || settings.muted.includes(s.kind)) return;
  const def = sectionById(s.intent.section);
  if (def.id !== s.intent.section) return;
  const caps = useCapabilities.getState().bySession[sessionId];
  if (!sectionState(def, caps).ok) return;
  const shown: ShownSuggestion = { ...s, id: nextId++, sessionId, at: Date.now() };
  useSmartViz.setState((st) => ({ bySession: { ...st.bySession, [sessionId]: shown } }));
}

export function dismissSuggestion(sessionId: string) {
  useSmartViz.setState((st) => {
    if (!st.bySession[sessionId]) return st;
    const rest = { ...st.bySession };
    delete rest[sessionId];
    return { bySession: rest };
  });
}

/** «Не предлагать для этой команды»: saved in the settings; every shown chip of the kind goes. */
export async function muteKind(kind: VizKind) {
  const muted = smartVizSettings().muted;
  useSmartViz.setState((st) => ({
    bySession: Object.fromEntries(Object.entries(st.bySession).filter(([, v]) => v.kind !== kind)),
  }));
  if (muted.includes(kind)) return;
  await useSettings.getState().save({ smartViz: { muted: [...muted, kind] } });
}

setCommandSink(onCommand);
