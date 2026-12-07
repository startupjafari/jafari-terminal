import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type { Settings, TransferInfo } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSettings } from '../stores/settings';
import { LONG_TRANSFER_MS, onTransferChanged, resetTransferWatchForTesting } from './notices';
import {
  BATCH_MAX_MS,
  BATCH_QUIET_MS,
  RATE_LIMIT,
  SUBJECT_COOLDOWN_MS,
  notify,
  notifyBatched,
  resetNotificationsForTesting,
  setNotificationGate,
  startNotifications,
} from './notify';

const plugin = vi.hoisted(() => ({
  isPermissionGranted: vi.fn<() => Promise<boolean>>(),
  requestPermission: vi.fn<() => Promise<string>>(),
  sendNotification: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-notification', () => plugin);

function setting(systemNotifications: boolean | null) {
  useSettings.setState({
    settings: systemNotifications === null ? null : ({ systemNotifications } as Settings),
  });
}

/** The OS says whether the WebView document has focus (before any Tauri event). */
function documentFocus(has: boolean) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(has);
}

/** Lets the permission promise settle and batch timers run. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const sent = () => plugin.sendNotification.mock.calls.map((c) => c[0] as object);

describe('system notifications', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetNotificationsForTesting();
    resetTransferWatchForTesting();
    plugin.isPermissionGranted.mockReset().mockResolvedValue(true);
    plugin.requestPermission.mockReset().mockResolvedValue('granted');
    plugin.sendNotification.mockReset();
    setting(true);
    documentFocus(false);
  });
  afterEach(() => {
    setNotificationGate(() => true);
    resetNotificationsForTesting();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows a notice while the window is in the background', async () => {
    notify({ subject: 'session:s1', title: 'Соединение потеряно: web1', body: 'Текст' });
    await pass();
    expect(sent()).toEqual([{ title: 'Соединение потеряно: web1', body: 'Текст' }]);
  });

  it('stays quiet while the user is at the window', async () => {
    documentFocus(true);
    notify({ subject: 'session:s1', title: 'x' });
    await pass();
    expect(sent()).toEqual([]);
    expect(plugin.isPermissionGranted).not.toHaveBeenCalled();
  });

  it('lets only the window the gate approves send (one sender with several windows)', async () => {
    setNotificationGate(() => false);
    notify({ subject: 'session:s1', title: 'x' });
    await pass();
    expect(sent()).toEqual([]);
    expect(plugin.isPermissionGranted).not.toHaveBeenCalled();
  });

  it('respects the setting, and sends nothing before settings are loaded', async () => {
    setting(false);
    notify({ subject: 'a', title: 'x' });
    setting(null);
    notify({ subject: 'b', title: 'x' });
    await pass();
    expect(sent()).toEqual([]);
    expect(plugin.isPermissionGranted).not.toHaveBeenCalled();
  });

  it('asks for permission once, at the first notice, never before', async () => {
    expect(plugin.isPermissionGranted).not.toHaveBeenCalled();
    plugin.isPermissionGranted.mockResolvedValue(false);
    notify({ subject: 'a', title: 'one' });
    notify({ subject: 'b', title: 'two' });
    await pass();
    expect(plugin.isPermissionGranted).toHaveBeenCalledTimes(1);
    expect(plugin.requestPermission).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([{ title: 'one' }, { title: 'two' }]);
  });

  it('takes no for an answer: no notices and no more questions', async () => {
    plugin.isPermissionGranted.mockResolvedValue(false);
    plugin.requestPermission.mockResolvedValue('denied');
    notify({ subject: 'a', title: 'x' });
    await pass();
    notify({ subject: 'b', title: 'y' });
    await pass();
    expect(sent()).toEqual([]);
    expect(plugin.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('does not send if the user came back while permission was being checked', async () => {
    let grant: (v: boolean) => void = () => {};
    plugin.isPermissionGranted.mockReturnValue(new Promise((r) => (grant = r)));
    notify({ subject: 'a', title: 'x' });
    documentFocus(true);
    grant(true);
    await pass();
    expect(sent()).toEqual([]);
  });

  it('announces a subject once per cooldown', async () => {
    notify({ subject: 'tunnel:t1', title: 'Туннель остановлен: db' });
    notify({ subject: 'tunnel:t1', title: 'Туннель остановлен: db' });
    await pass(SUBJECT_COOLDOWN_MS - 1);
    notify({ subject: 'tunnel:t1', title: 'Туннель остановлен: db' });
    await pass(1);
    notify({ subject: 'tunnel:t1', title: 'Туннель остановлен: db' });
    await pass();
    expect(sent()).toHaveLength(2);
  });

  it('caps the number of notices a minute, whatever they are about', async () => {
    for (let i = 0; i < RATE_LIMIT + 3; i++) notify({ subject: `s${i}`, title: `n${i}` });
    await pass();
    expect(sent()).toHaveLength(RATE_LIMIT);
    await pass(60_000);
    notify({ subject: 'later', title: 'later' });
    await pass();
    expect(sent()).toHaveLength(RATE_LIMIT + 1);
  });

  it('a missing notification service is harmless', async () => {
    plugin.sendNotification.mockImplementation(() => {
      throw new Error('no D-Bus');
    });
    expect(() => notify({ subject: 'a', title: 'x' })).not.toThrow();
    await pass();
    expect(plugin.sendNotification).toHaveBeenCalledTimes(1);
  });

  describe('batches', () => {
    const render = (items: string[]) => ({
      subject: 'k',
      title: `n=${items.length}`,
      body: items.join(','),
    });

    it('collects items close together into one notice, each id once', async () => {
      notifyBatched('k', '1', 'a', render);
      await pass(BATCH_QUIET_MS - 1);
      notifyBatched('k', '2', 'b', render);
      notifyBatched('k', '2', 'b', render);
      await pass(BATCH_QUIET_MS - 1);
      expect(sent()).toEqual([]);
      notifyBatched('k', '3', 'c', render);
      await pass(BATCH_QUIET_MS);
      expect(sent()).toEqual([{ title: 'n=3', body: 'a,b,c' }]);
    });

    it('a steady stream is still reported at the cap', async () => {
      for (let t = 0; t < BATCH_MAX_MS + 5_000; t += 1_000) {
        notifyBatched('k', String(t), 'x', render);
        await pass(1_000);
      }
      expect(sent()[0]).toEqual(expect.objectContaining({ title: `n=${BATCH_MAX_MS / 1_000}` }));
    });

    it('is dropped if the user is back before it is sent', async () => {
      notifyBatched('k', '1', 'a', render);
      documentFocus(true);
      await pass(BATCH_QUIET_MS);
      expect(sent()).toEqual([]);
    });

    it('long transfers finishing together become one notice', async () => {
      const t = (id: string, state: TransferInfo['state']): TransferInfo => ({
        id,
        browserId: 'b1',
        direction: 'download',
        localPath: `/home/me/${id}.iso`,
        remotePath: `/srv/${id}.iso`,
        size: 10,
        transferred: 0,
        state,
        policy: 'ask',
        error: null,
        errorCode: null,
        bytesPerSec: 0,
        attempts: 1,
        resumedFrom: 0,
      });
      for (const id of ['a', 'b', 'c']) onTransferChanged(undefined, t(id, 'queued'));
      await pass(LONG_TRANSFER_MS);
      for (const id of ['a', 'b', 'c']) {
        onTransferChanged(t(id, 'running'), t(id, 'done'));
        await pass(500);
      }
      await pass(BATCH_QUIET_MS);
      expect(sent()).toEqual([{ title: 'Передачи завершены: 3', body: 'a.iso, b.iso, c.iso' }]);
    });
  });

  it('follows the window focus events from Tauri', async () => {
    mockWindows('main');
    mockIPC(() => null, { shouldMockEvents: true });
    // The document claims focus; the OS window's own events win.
    documentFocus(true);
    const stop = startNotifications();
    await pass();
    await emit('tauri://blur');
    notify({ subject: 'a', title: 'background' });
    await pass();
    await emit('tauri://focus');
    notify({ subject: 'b', title: 'foreground' });
    await pass();
    expect(sent()).toEqual([{ title: 'background' }]);
    stop();
  });
});
