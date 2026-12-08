import type { TransferInfo } from '@jafari-terminal/shared-types';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetTransferWatchForTesting } from '../app/notices';
import { notifyBatched } from '../app/notify';
import { activeTransfers, useFiles, viewOf } from './files';

vi.mock('../app/notify', () => ({ notify: vi.fn(), notifyBatched: vi.fn() }));

const transfer = (
  state: TransferInfo['state'],
  more: Partial<TransferInfo> = {},
): TransferInfo => ({
  id: 'x1',
  browserId: 'b1',
  direction: 'download',
  localPath: '/home/me/dump.sql',
  remotePath: '/srv/dump.sql',
  size: 10,
  transferred: 0,
  state,
  policy: 'ask',
  error: null,
  errorCode: null,
  bytesPerSec: 0,
  attempts: 1,
  resumedFrom: 0,
  ...more,
});

describe('transfer updates', () => {
  const batched = vi.mocked(notifyBatched);
  beforeEach(() => {
    vi.useFakeTimers();
    resetTransferWatchForTesting();
    batched.mockReset();
    useFiles.setState({ transfers: {} });
  });
  afterEach(() => vi.useRealTimers());

  it('a long transfer that finished is announced once', () => {
    const { applyTransfer } = useFiles.getState();
    applyTransfer(transfer('queued'));
    applyTransfer(transfer('running'));
    vi.advanceTimersByTime(12_000);
    applyTransfer(transfer('done'));
    applyTransfer(transfer('done'));
    expect(useFiles.getState().transfers.x1?.state).toBe('done');
    expect(batched).toHaveBeenCalledTimes(1);
    expect(batched.mock.calls[0]?.slice(0, 3)).toEqual([
      'transfers:done',
      'x1',
      { name: 'dump.sql', direction: 'download', error: null },
    ]);
  });

  it('a failure is announced even when it was quick', () => {
    const { applyTransfer } = useFiles.getState();
    applyTransfer(transfer('queued'));
    applyTransfer(transfer('failed', { errorCode: 'sftp.permission_denied', error: 'denied' }));
    expect(batched.mock.calls[0]?.[0]).toBe('transfers:failed');
  });
});

describe('one browser per SFTP tab', () => {
  let calls: { cmd: string; args: Record<string, unknown> }[] = [];
  let browsers = 0;
  /** Resolves pending `sftp_open` calls when set (to close a tab meanwhile). */
  let hold: Promise<void> | null = null;

  beforeEach(() => {
    calls = [];
    browsers = 0;
    hold = null;
    useFiles.setState({ views: {}, transfers: {} });
    mockIPC(async (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: a });
      if (cmd === 'sftp_open') {
        if (hold) await hold;
        browsers += 1;
        return { id: `b${browsers}`, sessionId: a.sessionId, home: '/srv' };
      }
      if (cmd === 'sftp_list') return [];
      if (cmd === 'local_home') return '/home/me';
      if (cmd === 'local_list') return [];
      return null;
    });
  });
  const opens = () => calls.filter((c) => c.cmd === 'sftp_open').length;
  const closed = () => calls.filter((c) => c.cmd === 'sftp_close').map((c) => c.args.browserId);

  it('keeps each tab apart and opens a channel once per session', async () => {
    const files = useFiles.getState();
    await files.open('t1', 's1');
    await files.open('t1', 's1');
    await files.open('t2', 's1');
    expect(opens()).toBe(2);
    expect(viewOf(useFiles.getState(), 't1').browser?.id).toBe('b1');
    expect(viewOf(useFiles.getState(), 't2').browser?.id).toBe('b2');
    expect(viewOf(useFiles.getState(), 't1').remote.path).toBe('/srv');

    // Pointed at another session: the old channel closes first.
    await files.open('t1', 's2');
    expect(closed()).toEqual(['b1']);
    expect(viewOf(useFiles.getState(), 't1')).toMatchObject({
      sessionId: 's2',
      browser: { id: 'b3' },
    });
    // Local panels are per tab too.
    await files.navigate('t2', 'local', '/tmp');
    expect(viewOf(useFiles.getState(), 't1').local.path).toBe('');
  });

  it('closes a channel that finished opening after its tab was closed', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const opening = useFiles.getState().open('t1', 's1');
    expect(viewOf(useFiles.getState(), 't1').opening).toBe(true);
    await useFiles.getState().close('t1', { forget: true });
    release();
    await opening;
    expect(useFiles.getState().views.t1).toBeUndefined();
    expect(closed()).toEqual(['b1']);
  });

  it('a failed open is kept for the tab to show (no retry loop)', async () => {
    mockIPC((cmd) => {
      if (cmd === 'sftp_open') throw { code: 'sftp.unavailable', message: 'subsystem refused' };
      return null;
    });
    await useFiles.getState().open('t1', 's1');
    const v = viewOf(useFiles.getState(), 't1');
    expect(v.opening).toBe(false);
    expect(v.browser).toBeNull();
    expect(v.error).toBeTruthy();
  });

  it('a transfer that finished before the upload reply is not set back to queued', async () => {
    mockIPC(async (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === 'sftp_open') return { id: 'b1', sessionId: a.sessionId, home: '/srv' };
      if (cmd === 'transfer_upload') {
        // The core's events outrun the command reply for a small file.
        useFiles.getState().applyTransfer(transfer('done', { id: 'up1', direction: 'upload' }));
        return [transfer('queued', { id: 'up1', direction: 'upload', attempts: 0 })];
      }
      if (cmd === 'sftp_list' || cmd === 'local_list') return [];
      return null;
    });
    await useFiles.getState().open('t1', 's1');
    await useFiles.getState().copy('t1', 'local', ['/home/me/a.txt']);
    expect(useFiles.getState().transfers.up1?.state).toBe('done');
  });

  it('routes transfer updates to the tab that owns the browser', async () => {
    const files = useFiles.getState();
    await files.open('t1', 's1');
    await files.open('t2', 's2');
    files.applyTransfer(transfer('running', { id: 'u1', browserId: 'b2' }));
    expect(activeTransfers(useFiles.getState().transfers, 'b2')).toHaveLength(1);
    expect(activeTransfers(useFiles.getState().transfers, 'b1')).toHaveLength(0);
    files.applyTransfer(
      transfer('failed', { id: 'u1', browserId: 'b2', errorCode: 'sftp.disconnected' }),
    );
    expect(viewOf(useFiles.getState(), 't2').disconnected).toBe(true);
    expect(viewOf(useFiles.getState(), 't1').disconnected).toBe(false);
  });
});
