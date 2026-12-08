import { create } from 'zustand';

import { describeError, toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { useSettings, type SettingsPatch } from '../../stores/settings';
import { toast } from '../../stores/toasts';

/**
 * The Settings window's one way of saving (every pane goes through it): the
 * change applies at once — settings have no «Apply» — and the header says
 * how it went: «Сохранение…», then «Сохранено» for a moment, or «Настройка
 * не сохранена».
 *
 * A failure — of a save or of an action in a pane (deleting a log, loading
 * the trusted keys) — is said briefly in a toast and stays in the header as
 * the window's `problem`: one click shows the technical text («Подробности»,
 * to copy into a bug report) and, for a save, «Повторить».
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface SettingsProblem {
  /** What failed, in plain words (one line). */
  message: string;
  /** The technical text: the core's explanation and the error code. */
  detail: string;
  /** Tries the failed operation again; absent — nothing to repeat. */
  retry?: () => Promise<unknown>;
  /** A failed save is cleared by the next successful one. */
  fromSave: boolean;
}

/** How long «Сохранено» stays, ms. */
export const SAVED_SHOWN_MS = 2500;

export const useSaveStatus = create<{ state: SaveState; problem: SettingsProblem | null }>(() => ({
  state: 'idle',
  problem: null,
}));

let pending = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** The technical text of `e`: the human explanation, then the stable code (ADR-0007). */
export function problemDetail(e: unknown): string {
  const err = toIpcError(e);
  const text = describeError(err);
  return `${text}\n${t('settings.problem.code', { code: err.code })}`;
}

/**
 * A failed action of a pane: a short toast, the details in the header. Use
 * as `.catch(reportProblem(t('…loadFailed'), retry))`.
 */
export function reportProblem(message: string, retry?: () => Promise<unknown>) {
  return (e: unknown) => {
    toast.error(message);
    useSaveStatus.setState({
      problem: { message, detail: problemDetail(e), retry, fromSave: false },
    });
  };
}

export function dismissProblem() {
  useSaveStatus.setState((s) => ({
    problem: null,
    state: s.state === 'error' ? 'idle' : s.state,
  }));
}

/** Saves `patch`; resolves true when it was stored. Never rejects. */
export async function saveSettings(patch: SettingsPatch): Promise<boolean> {
  clearTimeout(timer);
  pending += 1;
  useSaveStatus.setState({ state: 'saving' });
  try {
    await useSettings.getState().save(patch);
    pending -= 1;
    if (pending === 0) {
      useSaveStatus.setState((s) => ({
        state: 'saved',
        problem: s.problem?.fromSave ? null : s.problem,
      }));
      timer = setTimeout(() => useSaveStatus.setState({ state: 'idle' }), SAVED_SHOWN_MS);
    }
    return true;
  } catch (e) {
    pending -= 1;
    const message = t('settings.save.failed');
    toast.error(message);
    useSaveStatus.setState({
      state: 'error',
      problem: {
        message,
        detail: problemDetail(e),
        retry: () => saveSettings(patch),
        fromSave: true,
      },
    });
    return false;
  }
}

/** Tests only. */
export function resetSaveStatusForTesting() {
  clearTimeout(timer);
  pending = 0;
  useSaveStatus.setState({ state: 'idle', problem: null });
}
