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
