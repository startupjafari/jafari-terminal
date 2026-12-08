import { describe, expect, it } from 'vitest';

import { defaultSudoMode, toChoice } from './sudo';

describe('sudo choice', () => {
  it('starts without root unless sudo needs no password', () => {
    expect(defaultSudoMode('passwordless')).toBe('nonInteractive');
    expect(defaultSudoMode('password')).toBe('none');
    expect(defaultSudoMode('root')).toBe('none');
    expect(defaultSudoMode(undefined)).toBe('none');
  });

  it('never sends an empty password', () => {
    expect(toChoice('password', '')).toEqual({ mode: 'none' });
    expect(toChoice('password', 'pw')).toEqual({ mode: 'password', password: 'pw' });
    expect(toChoice('nonInteractive', 'ignored')).toEqual({ mode: 'nonInteractive' });
  });
});
