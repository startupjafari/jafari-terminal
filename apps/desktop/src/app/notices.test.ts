import type { SessionInfo, TransferInfo, TunnelStatus } from '@jafari-terminal/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LONG_TRANSFER_MS,
  noticeError,
  onTransferChanged,
  resetTransferWatchForTesting,
  sessionNotice,
  transfersDoneNotice,
  transfersFailedNotice,
  tunnelNotice,
} from './notices';
import { notifyBatched } from './notify';

vi.mock('./notify', () => ({ notify: vi.fn(), notifyBatched: vi.fn() }));

const ssh = (state: SessionInfo['state'], more: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 's1',
  kind: {
    type: 'ssh',
    profileId: 'p1',
    profileName: 'web1',
    host: 'web1.internal.example',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  logging: null,
  title: 'web1',
  state,
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  ...more,
});

describe('session notices', () => {
  it('a dropped connection without auto-reconnect', () => {
    expect(
      sessionNotice(
        ssh('connected'),
        ssh('error', { error: { code: 'ssh.disconnected', message: 'connection lost' } }),
      ),
    ).toEqual({
      subject: 'session:s1',
      title: 'Соединение потеряно: web1',
      body: 'Переподключиться можно в панели сессии.',
    });
  });

  it('automatic reconnect gave up: the reason, in the UI words', () => {
    expect(
      sessionNotice(
        ssh('reconnecting'),
        ssh('error', { error: { code: 'ssh.timeout', message: 'timed out' } }),
      ),
    ).toEqual(
      expect.objectContaining({
        title: 'Соединение потеряно: web1',
        body: 'Истекло время ожидания ответа сервера.',
      }),
    );
  });

  it('never puts the raw core message (hosts, users) into a notice', () => {
    for (const error of [
      // A code without a text of its own.
      { code: 'ssh.something_new', message: 'deploy@web1.internal.example: kex failed' },
      // Texts that quote the core detail («…: <detail>»).
      { code: 'ssh.channel_failed', message: 'SSH channel refused: deploy@web1.internal.example' },
      { code: 'ssh.agent_unavailable', message: 'deploy@web1.internal.example: no socket' },
      { code: 'sftp.failure', message: 'deploy@web1.internal.example quota' },
    ]) {
      const n = sessionNotice(ssh('connected'), ssh('error', { error }));
      expect(n?.body, error.code).toBe('Переподключиться можно в панели сессии.');
      expect(JSON.stringify(n)).not.toContain('internal.example');
      expect(JSON.stringify(n)).not.toContain('deploy');
    }
  });

  it('uses the UI text when it does not quote the core', () => {
    const n = sessionNotice(
      ssh('connected'),
      ssh('error', {
        error: { code: 'ssh.protocol', message: 'deploy@web1.internal.example: kex failed' },
      }),
    );
    expect(n?.body).toBe('Ошибка протокола SSH. Подробности — в журнале приложения.');
    expect(JSON.stringify(n)).not.toContain('internal.example');
  });

  it('a shell on the server killed or failed', () => {
    expect(
      sessionNotice(ssh('connected'), ssh('disconnected', { exit: { code: 143, signal: 'TERM' } })),
    ).toEqual({
      subject: 'session:s1',
      title: 'Сессия завершена: web1',
      body: 'Оболочку на сервере остановил сигнал TERM.',
    });
    expect(
      sessionNotice(ssh('connected'), ssh('disconnected', { exit: { code: 2, signal: null } }))
        ?.body,
    ).toBe('Оболочка на сервере завершилась с кодом 2.');
  });

  it('stays quiet for what the user did or still waits for', () => {
    const quiet: [SessionInfo, SessionInfo][] = [
      // A clean `exit`.
      [ssh('connected'), ssh('disconnected', { exit: { code: 0, signal: null } })],
      // Auto-reconnect is on: it is recovering.
      [ssh('connected'), ssh('reconnecting')],
      // A first connection that failed or asks for a password: the user is at it.
      [ssh('connecting'), ssh('error', { error: { code: 'ssh.auth_failed', message: 'x' } })],
      // Already reported.
      [ssh('error'), ssh('error', { revision: 2 })],
      [ssh('connected'), ssh('closing')],
    ];
    for (const [prev, next] of quiet) expect(sessionNotice(prev, next)).toBeNull();
    const local: SessionInfo = {
      ...ssh('disconnected', { exit: { code: 1, signal: null } }),
      kind: { type: 'local', shellId: 'sh', shellName: 'sh' },
    };
    expect(sessionNotice({ ...local, state: 'connected' }, local)).toBeNull();
  });
});

describe('tunnel notices', () => {
  const status = (state: TunnelStatus['state'], code?: string): TunnelStatus => ({
    id: 't1',
    state,
    listening: null,
    runningSince: null,
    reconnects: 0,
    error: code ? { code, message: 'x' } : null,
    stats: { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 },
    revision: 1,
  });

  it('a tunnel that gave up or failed', () => {
    expect(
      tunnelNotice(status('reconnecting'), status('error', 'tunnel.reconnect_failed'), 'db'),
    ).toEqual({
      subject: 'tunnel:t1',
      title: 'Туннель остановлен: db',
      body: 'Туннель не смог переподключиться к серверу.',
    });
    expect(tunnelNotice(status('running'), status('error'), undefined)).toEqual({
      subject: 'tunnel:t1',
      title: 'Туннель остановлен',
      body: 'Подробности — в разделе «Туннели».',
    });
  });

  it('not while it recovers, stops on request or was already reported', () => {
    expect(tunnelNotice(status('running'), status('reconnecting'), 'db')).toBeNull();
    expect(tunnelNotice(status('running'), status('stopped'), 'db')).toBeNull();
    expect(tunnelNotice(status('error'), status('error', 'x'), 'db')).toBeNull();
  });
});

describe('transfer notices', () => {
  const up = { name: 'backup.tar', direction: 'upload' as const, error: null };
  const down = { name: 'dump.sql', direction: 'download' as const, error: null };

  it('one or several finished', () => {
    expect(transfersDoneNotice([up])).toEqual({
      subject: 'transfers:done',
      title: 'Передача завершена: backup.tar',
      body: 'Файл загружен на сервер.',
    });
    expect(transfersDoneNotice([down]).body).toBe('Файл скачан на компьютер.');
    const five = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ ...up, name }));
    expect(transfersDoneNotice(five)).toEqual({
      subject: 'transfers:done',
      title: 'Передачи завершены: 5',
      body: 'a, b, c и ещё 2',
    });
  });

  it('failed: the cause when there is one, names otherwise', () => {
    const lost = { code: 'sftp.disconnected', message: 'x' };
    expect(transfersFailedNotice([{ ...up, error: lost }])).toEqual({
      subject: 'transfers:failed',
      title: 'Передача не удалась: backup.tar',
      body: 'SFTP-соединение потеряно.',
    });
    expect(
      transfersFailedNotice([
        { ...up, error: lost },
        { ...down, error: lost },
      ]),
    ).toEqual(
      expect.objectContaining({
        title: 'Передачи не удались: 2',
        body: 'SFTP-соединение потеряно.',
      }),
    );
    expect(
      transfersFailedNotice([
        { ...up, error: lost },
        { ...down, error: { code: 'sftp.not_found', message: 'x' } },
      ]).body,
    ).toBe('backup.tar, dump.sql');
  });

  it('unmapped errors fall back to the hint', () => {
    expect(noticeError({ code: 'sftp.other', message: '/srv/secret path' }, 'hint')).toBe('hint');
    expect(noticeError(null, 'hint')).toBe('hint');
  });
});

describe('transfer watch', () => {
  const t = (state: TransferInfo['state'], more: Partial<TransferInfo> = {}): TransferInfo => ({
    id: 'x1',
    browserId: 'b1',
    direction: 'upload',
    localPath: 'C:\\Users\\me\\big.iso',
    remotePath: '/srv/big.iso',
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
  const batched = vi.mocked(notifyBatched);

  beforeEach(() => {
    resetTransferWatchForTesting();
    batched.mockReset();
  });

  it('a long one that finished, counted from when it was queued', () => {
    onTransferChanged(undefined, t('queued'), 0);
    onTransferChanged(t('queued'), t('running'), 4_000);
    onTransferChanged(t('running'), t('done'), LONG_TRANSFER_MS);
    expect(batched).toHaveBeenCalledWith(
      'transfers:done',
      'x1',
      { name: 'big.iso', direction: 'upload', error: null },
      transfersDoneNotice,
    );
  });

  it('a short one is not worth a notice; a failed one always is', () => {
    onTransferChanged(undefined, t('queued'), 0);
    onTransferChanged(t('running'), t('done'), LONG_TRANSFER_MS - 1);
    expect(batched).not.toHaveBeenCalled();
    onTransferChanged(undefined, t('queued', { id: 'x2' }), 0);
    onTransferChanged(
      t('running', { id: 'x2' }),
      t('failed', { id: 'x2', errorCode: 'sftp.disconnected', error: 'lost' }),
      100,
    );
    expect(batched).toHaveBeenCalledWith(
      'transfers:failed',
      'x2',
      {
        name: 'big.iso',
        direction: 'upload',
        error: { code: 'sftp.disconnected', message: 'lost' },
      },
      transfersFailedNotice,
    );
  });

  it('cancelled, skipped, repeated and never-watched ends stay quiet', () => {
    onTransferChanged(undefined, t('queued'), 0);
    onTransferChanged(t('running'), t('cancelled'), 60_000);
    onTransferChanged(undefined, t('queued', { id: 'x2' }), 0);
    onTransferChanged(t('running', { id: 'x2' }), t('skipped', { id: 'x2' }), 60_000);
    // Seen for the first time already finished (e.g. after a reload).
    onTransferChanged(undefined, t('done', { id: 'x3' }), 60_000);
    // The same end delivered twice.
    onTransferChanged(undefined, t('queued', { id: 'x4' }), 0);
    onTransferChanged(t('running', { id: 'x4' }), t('done', { id: 'x4' }), 60_000);
    onTransferChanged(t('done', { id: 'x4' }), t('done', { id: 'x4' }), 61_000);
    expect(batched).toHaveBeenCalledTimes(1);
  });

  it('a retry starts the clock again', () => {
    onTransferChanged(undefined, t('queued'), 0);
    onTransferChanged(t('running'), t('failed', { errorCode: 'sftp.disconnected' }), 1_000);
    batched.mockReset();
    onTransferChanged(t('failed'), t('queued'), 100_000);
    onTransferChanged(t('running'), t('done'), 105_000);
    expect(batched).not.toHaveBeenCalled();
  });
});
