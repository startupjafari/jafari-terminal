import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it } from 'vitest';

import { call } from '../../../ipc/api';
import { useCapabilities } from '../capabilities';
import { fakeCapabilities } from '../../../test/fakeCore';
import { forgetSudoPassword, getSudoChoice, sudoModes, toChoice, useSudoStore } from './sudo';

const entry = (mode: 'none' | 'nonInteractive' | 'password', password = '') => ({
  mode,
  password,
});

describe('the one sudo choice (ADR-0034)', () => {
  beforeEach(() => {
    useSudoStore.setState({ bySession: {} });
    useCapabilities.setState({ bySession: {} });
    clearMocks();
  });

  it('is never root unless asked, and never sends an empty password', () => {
    expect(toChoice('password', undefined)).toEqual({ mode: 'none' });
    expect(toChoice('password', entry('password'))).toEqual({ mode: 'none' });
    expect(toChoice('password', entry('password', 'pw'))).toEqual({
      mode: 'password',
      password: 'pw',
    });
    expect(toChoice('passwordless', entry('nonInteractive'))).toEqual({
      mode: 'nonInteractive',
    });
    // root needs no sudo; a server without sudo cannot use it
    expect(toChoice('root', entry('password', 'pw'))).toEqual({ mode: 'none' });
    expect(toChoice('unavailable', entry('nonInteractive'))).toEqual({ mode: 'none' });
    // Not probed yet: the choice goes as picked.
    expect(toChoice(undefined, entry('nonInteractive'))).toEqual({ mode: 'nonInteractive' });
  });

  it('offers only what the server supports', () => {
    expect(sudoModes('passwordless')).toEqual(['none', 'nonInteractive']);
    expect(sudoModes('password')).toEqual(['none', 'password']);
    expect(sudoModes(undefined)).toEqual(['none', 'nonInteractive', 'password']);
  });

  it('is one per connection, shared by every section, gone with the session', () => {
    useCapabilities.setState({
      bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'password' }) } },
    });
    const store = useSudoStore.getState();
    store.set('s1', { mode: 'password', password: 'pw' });
    expect(getSudoChoice('s1')).toEqual({ mode: 'password', password: 'pw' });
    expect(getSudoChoice('s2')).toEqual({ mode: 'none' });
    // Leaving password mode forgets the password.
    store.set('s1', { mode: 'none' });
    store.set('s1', { mode: 'password' });
    expect(useSudoStore.getState().bySession.s1?.password).toBe('');
    // A refused password is forgotten, the mode stays.
    store.set('s1', { password: 'wrong' });
    forgetSudoPassword('s1');
    expect(useSudoStore.getState().bySession.s1).toMatchObject({ mode: 'password', password: '' });
    store.drop('s1');
    expect(useSudoStore.getState().bySession.s1).toBeUndefined();
  });

  it('bumps the revision on every change so loaders re-run', () => {
    const store = useSudoStore.getState();
    store.set('s1', { mode: 'password', password: 'a' });
    const r1 = useSudoStore.getState().bySession.s1!.rev;
    store.set('s1', { password: 'b' });
    expect(useSudoStore.getState().bySession.s1!.rev).toBeGreaterThan(r1);
  });

  it('forgets a password sudo refused, so it is not sent again', async () => {
    useSudoStore.getState().set('s1', { mode: 'password', password: 'wrong' });
    mockIPC(() => {
      throw { code: 'remote.sudo_denied', message: 'sudo refused' };
    });
    await expect(
      call('docker_info', { sessionId: 's1', sudo: getSudoChoice('s1') }),
    ).rejects.toMatchObject({
      code: 'remote.sudo_denied',
    });
    expect(useSudoStore.getState().bySession.s1).toMatchObject({ mode: 'password', password: '' });
  });
});
