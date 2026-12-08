import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings, UpdateCheck } from '@jafari-terminal/shared-types';

/**
 * ADR-0036: the automatic check (after start, daily, only if allowed, never
 * for a skipped version, the dialog once per version), the manual check's
 * statuses, and install with download progress.
 */

const ipc = vi.hoisted(() => ({
  updateCheck: vi.fn<() => Promise<UpdateCheck>>(),
  updateInstall: vi.fn<() => Promise<null>>(),
  progress: null as null | ((p: { downloaded: number; total: number | null }) => void),
}));

vi.mock('../../ipc/api', () => ({
  api: { updateCheck: ipc.updateCheck, updateInstall: ipc.updateInstall },
}));
vi.mock('../../ipc/events', () => ({
  onUpdateProgress: (h: (p: { downloaded: number; total: number | null }) => void) => {
    ipc.progress = h;
    return Promise.resolve(() => {
      ipc.progress = null;
    });
  },
}));

import { defaultSettings } from '../../test/fakeCore';
import { useSettings } from '../../stores/settings';
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  checkForUpdates,
  installUpdate,
  resetUpdates,
  startAutoUpdateCheck,
  updateErrorText,
  useUpdates,
} from './store';

const newer = (version = '1.0.1'): UpdateCheck => ({
  currentVersion: '1.0.0',
  available: { version, notes: 'Исправления', date: null, install: 'automatic' },
});

function withSettings(updates: Partial<Settings['updates']>) {
  const s = defaultSettings();
  useSettings.setState({ settings: { ...s, updates: { ...s.updates, ...updates } } });
}

beforeEach(() => {
  resetUpdates();
  ipc.updateCheck.mockReset();
  ipc.updateInstall.mockReset();
  withSettings({});
});

afterEach(() => {
  vi.useRealTimers();
});

describe('automatic check', () => {
  it('waits after start, then offers a found version once, then checks daily', async () => {
    vi.useFakeTimers();
    ipc.updateCheck.mockResolvedValue(newer());
    const stop = startAutoUpdateCheck();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS - 1);
    expect(ipc.updateCheck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ipc.updateCheck).toHaveBeenCalledTimes(1);
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', dialogOpen: true });

    useUpdates.setState({ dialogOpen: false });
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(ipc.updateCheck).toHaveBeenCalledTimes(2);
    // The same version is not pushed at the user twice in one run.
    expect(useUpdates.getState().dialogOpen).toBe(false);
    stop();
  });

  it('does nothing when the setting is off or the window is not the primary one', async () => {
    vi.useFakeTimers();
    withSettings({ checkAutomatically: false });
    const stop = startAutoUpdateCheck();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(ipc.updateCheck).not.toHaveBeenCalled();
    stop();

    withSettings({});
    const stop2 = startAutoUpdateCheck(() => false);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(ipc.updateCheck).not.toHaveBeenCalled();
    stop2();
  });

  it('does not open the dialog for a skipped version, but keeps it known', async () => {
    vi.useFakeTimers();
    withSettings({ skippedVersion: '1.0.1' });
    ipc.updateCheck.mockResolvedValue(newer('1.0.1'));
    const stop = startAutoUpdateCheck();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(useUpdates.getState()).toMatchObject({ phase: 'available', dialogOpen: false });
    stop();
  });

  it('stays quiet when the feed cannot be reached', async () => {
    vi.useFakeTimers();
    ipc.updateCheck.mockRejectedValue({ code: 'update.network', message: 'offline' });
    const stop = startAutoUpdateCheck();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(useUpdates.getState()).toMatchObject({ phase: 'idle', error: null });
    stop();
  });
});

describe('manual check and install', () => {
  it('reports up to date, and a failure in words', async () => {
    ipc.updateCheck.mockResolvedValueOnce({ currentVersion: '1.0.0', available: null });
    await checkForUpdates();
    expect(useUpdates.getState()).toMatchObject({ phase: 'upToDate', currentVersion: '1.0.0' });
    expect(useUpdates.getState().checkedAt).not.toBeNull();

    ipc.updateCheck.mockRejectedValueOnce({ code: 'update.bad_signature', message: 'x' });
    await checkForUpdates();
    expect(useUpdates.getState()).toMatchObject({
      phase: 'error',
      error: 'Подпись обновления не прошла проверку — оно не установлено.',
    });
  });

  it('shares one request between two quick checks', async () => {
    ipc.updateCheck.mockResolvedValue(newer());
    await Promise.all([checkForUpdates(), checkForUpdates()]);
    expect(ipc.updateCheck).toHaveBeenCalledTimes(1);
  });

  it('downloads with progress, then waits for the restart; a failure can be retried', async () => {
    ipc.updateCheck.mockResolvedValue(newer());
    await checkForUpdates();
    let finish!: () => void;
    ipc.updateInstall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(null);
        }),
    );
    const run = installUpdate();
    await vi.waitFor(() => expect(useUpdates.getState().phase).toBe('downloading'));
    ipc.progress?.({ downloaded: 512, total: 1024 });
    expect(useUpdates.getState().progress).toEqual({ downloaded: 512, total: 1024 });
    // A check meanwhile does not disturb the download.
    await checkForUpdates();
    expect(ipc.updateCheck).toHaveBeenCalledTimes(1);
    finish();
    await run;
    expect(useUpdates.getState().phase).toBe('installing');
    expect(ipc.progress).toBeNull();

    resetUpdates();
    await checkForUpdates();
    ipc.updateInstall.mockRejectedValueOnce({ code: 'update.network', message: 'x' });
    await installUpdate();
    expect(useUpdates.getState().phase).toBe('error');
  });

  it('names every update failure', () => {
    for (const code of ['update.network', 'update.not_published', 'update.unavailable']) {
      expect(updateErrorText({ code, message: 'raw' })).not.toBe('raw');
    }
    expect(updateErrorText({ code: 'update.failed', message: 'disk full' })).toBe('disk full');
  });
});
