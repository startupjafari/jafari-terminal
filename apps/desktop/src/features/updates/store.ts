import { create } from 'zustand';
import type { AvailableUpdate, UpdateProgress } from '@jafari-terminal/shared-types';

import { api } from '../../ipc/api';
import { toIpcError } from '../../ipc/errors';
import { onUpdateProgress } from '../../ipc/events';
import { useSettings } from '../../stores/settings';

/**
 * Application updates (ADR-0036), one store per window. The main window
 * checks by itself (`startAutoUpdateCheck`); the Settings window checks when
 * asked. Nothing downloads or installs until the user presses «Установить».
 */
export type UpdatePhase =
  'idle' | 'checking' | 'upToDate' | 'available' | 'downloading' | 'installing' | 'error';

interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string | null;
  update: AvailableUpdate | null;
  progress: UpdateProgress | null;
  /** Why the last check or install failed, in words for the user. */
  error: string | null;
  /** When the last check finished (ms), for «Проверено …». */
  checkedAt: number | null;
  /** The details dialog. */
  dialogOpen: boolean;
}

const initial: UpdateState = {
  phase: 'idle',
  currentVersion: null,
  update: null,
  progress: null,
  error: null,
  checkedAt: null,
  dialogOpen: false,
};

export const useUpdates = create<UpdateState>(() => ({ ...initial }));

/** The user-facing reason of an update failure. */
export function updateErrorText(e: unknown): string {
  const err = toIpcError(e);
  switch (err.code) {
    case 'update.network':
      return 'Не удалось связаться с сервером обновлений. Проверьте подключение к интернету.';
    case 'update.not_published':
      return 'Сведения об обновлениях пока не опубликованы.';
    case 'update.bad_signature':
      return 'Подпись обновления не прошла проверку — оно не установлено.';
    case 'update.unavailable':
      return 'Обновления недоступны в этой сборке.';
    default:
      return err.message || 'Не удалось проверить обновления.';
  }
}

let checking: Promise<AvailableUpdate | null> | null = null;

/**
 * Asks the release feed. `quiet`: an automatic check — a failure only goes
 * to the log, the status stays as it was.
 */
export function checkForUpdates({ quiet = false } = {}): Promise<AvailableUpdate | null> {
  const { phase } = useUpdates.getState();
  if (phase === 'downloading' || phase === 'installing') {
    return Promise.resolve(useUpdates.getState().update);
  }
  if (checking) return checking;
  if (!quiet) useUpdates.setState({ phase: 'checking', error: null });
  checking = api
    .updateCheck()
    .then((r) => {
      useUpdates.setState({
        phase: r.available ? 'available' : 'upToDate',
        currentVersion: r.currentVersion,
        update: r.available,
        error: null,
        checkedAt: Date.now(),
      });
      return r.available;
    })
    .catch((e: unknown) => {
      if (!quiet) useUpdates.setState({ phase: 'error', error: updateErrorText(e) });
      return null;
    })
    .finally(() => {
      checking = null;
    });
  return checking;
}

/** Downloads, verifies and installs the found update; the app then restarts. */
export async function installUpdate(): Promise<void> {
  const stop = await onUpdateProgress((progress) => useUpdates.setState({ progress })).catch(
    () => null,
  );
  useUpdates.setState({ phase: 'downloading', progress: null, error: null });
  try {
    await api.updateInstall();
    // The core restarts the app; until it does, say what is happening.
    useUpdates.setState({ phase: 'installing' });
  } catch (e) {
    useUpdates.setState({ phase: 'error', error: updateErrorText(e) });
  } finally {
    stop?.();
  }
}

export function openUpdateDialog() {
  useUpdates.setState({ dialogOpen: true });
}

export function closeUpdateDialog() {
  const { phase } = useUpdates.getState();
  if (phase === 'downloading' || phase === 'installing') return;
  useUpdates.setState({ dialogOpen: false });
}

/** «Пропустить эту версию»: the automatic check stops offering it. */
export async function skipVersion(version: string): Promise<void> {
  await useSettings.getState().save({ updates: { skippedVersion: version } });
  useUpdates.setState({ dialogOpen: false });
}

/** First automatic check this long after start: the window comes up first. */
export const FIRST_CHECK_DELAY_MS = 15_000;
/** Then once a day while the app runs. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The main window's automatic check: after start and once a day, if the
 * setting is on. A version found that the user has not skipped opens the
 * dialog once per run. Returns the stop function.
 */
export function startAutoUpdateCheck(isMine: () => boolean = () => true): () => void {
  let offered: string | null = null;
  const tick = async () => {
    // Several main windows: only the primary one asks.
    if (!isMine()) return;
    const s = useSettings.getState().settings;
    if (!s || s.updates?.checkAutomatically === false) return;
    const found = await checkForUpdates({ quiet: true });
    if (!found) return;
    const skipped = useSettings.getState().settings?.updates?.skippedVersion;
    if (found.version === skipped || found.version === offered) return;
    offered = found.version;
    openUpdateDialog();
  };
  const first = setTimeout(() => void tick(), FIRST_CHECK_DELAY_MS);
  const daily = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}

/** For tests. */
export function resetUpdates() {
  checking = null;
  useUpdates.setState({ ...initial });
}
