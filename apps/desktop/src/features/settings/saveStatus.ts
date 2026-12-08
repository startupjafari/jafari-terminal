import { create } from 'zustand';

import { describeError } from '../../ipc/errors';
import { useSettings, type SettingsPatch } from '../../stores/settings';
import { toast } from '../../stores/toasts';

/**
 * The Settings window's one way of saving (every pane goes through it): the
 * change applies at once — settings have no «Apply» — and the header says
 * how it went: «Сохранение…», then «Сохранено» for a moment, or «Не
 * сохранено» with the reason in a toast.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/** How long «Сохранено» stays, ms. */
export const SAVED_SHOWN_MS = 2500;

export const useSaveStatus = create<{ state: SaveState }>(() => ({ state: 'idle' }));

let pending = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Saves `patch`; resolves true when it was stored. Never rejects. */
export async function saveSettings(patch: SettingsPatch): Promise<boolean> {
  clearTimeout(timer);
  pending += 1;
  useSaveStatus.setState({ state: 'saving' });
  try {
    await useSettings.getState().save(patch);
    pending -= 1;
    if (pending === 0) {
      useSaveStatus.setState({ state: 'saved' });
      timer = setTimeout(() => useSaveStatus.setState({ state: 'idle' }), SAVED_SHOWN_MS);
    }
    return true;
  } catch (e) {
    pending -= 1;
    useSaveStatus.setState({ state: 'error' });
    toast.error(describeError(e));
    return false;
  }
}

/** Tests only. */
export function resetSaveStatusForTesting() {
  clearTimeout(timer);
  pending = 0;
  useSaveStatus.setState({ state: 'idle' });
}
