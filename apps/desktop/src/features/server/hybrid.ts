import { create } from 'zustand';

/** The hybrid layout's side column (ТЗ §28): width kept between runs. */
export const HYBRID_MIN = 300;
export const HYBRID_MAX = 960;
export const HYBRID_DEFAULT_WIDTH = 420;
const KEY = 'jafari-terminal.server.hybridWidth';

export function clampHybrid(px: number): number {
  if (!Number.isFinite(px)) return HYBRID_DEFAULT_WIDTH;
  return Math.min(HYBRID_MAX, Math.max(HYBRID_MIN, Math.round(px)));
}

function read(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    return v ? clampHybrid(v) : HYBRID_DEFAULT_WIDTH;
  } catch {
    return HYBRID_DEFAULT_WIDTH;
  }
}

export const useHybridWidth = create<{ width: number; setWidth: (px: number) => void }>((set) => ({
  width: read(),
  setWidth: (px) => {
    const width = clampHybrid(px);
    set({ width });
    try {
      localStorage.setItem(KEY, String(width));
    } catch {
      // Storage unavailable: the width lasts for this run.
    }
  },
}));

const FOLDED_KEY = 'jafari-terminal.server.hybridFolded';

function readFolded(): Record<string, true> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, f]) => f === true)
        .map(([id]) => [id, true as const]),
    );
  } catch {
    return {};
  }
}

/**
 * Which tabs have the hybrid column folded to its strip (ТЗ §10), kept
 * between runs. Only folded tabs are stored; a closed tab's entry is harmless.
 */
export const useHybridFolded = create<{
  folded: Record<string, true>;
  setFolded: (tabId: string, folded: boolean) => void;
}>((set, get) => ({
  folded: readFolded(),
  setFolded: (tabId, folded) => {
    const next = { ...get().folded };
    if (folded) next[tabId] = true;
    else delete next[tabId];
    set({ folded: next });
    try {
      localStorage.setItem(FOLDED_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable: the column stays as it is for this run.
    }
  },
}));
