import { describe, expect, it } from 'vitest';

import { parentPath } from '../../stores/files';
import { formatEta, formatMode, formatSize, parseMode } from './format';

describe('file formatting', () => {
  it('formats sizes and modes', () => {
    expect(formatSize(512)).toBe('512 Б');
    expect(formatSize(1536)).toBe('1.5 КиБ');
    expect(formatSize(64 * 1024 * 1024)).toBe('64 МиБ');
    expect(formatMode(0o755)).toBe('rwxr-xr-x');
    expect(formatMode(0o600)).toBe('rw-------');
  });

  it('parses octal and symbolic modes, rejects garbage', () => {
    expect(parseMode('755')).toBe(0o755);
    expect(parseMode('0644')).toBe(0o644);
    expect(parseMode('rwxr-x---')).toBe(0o750);
    expect(parseMode('999')).toBeNull();
    expect(parseMode('rwx')).toBeNull();
  });

  it('computes parents on both sides', () => {
    expect(parentPath('remote', '/home/u/x')).toBe('/home/u');
    expect(parentPath('remote', '/x')).toBe('/');
    expect(parentPath('local', '/home/u/')).toBe('/home');
    expect(parentPath('local', 'C:\\Users\\u')).toBe('C:\\Users');
    expect(parentPath('local', 'C:\\Users')).toBe('C:\\');
  });
});

describe('formatEta', () => {
  it('says how long is left at the current speed', () => {
    expect(formatEta(5_000, 1_000)).toBe('5 с');
    expect(formatEta(180_000, 1_000)).toBe('3 мин');
    expect(formatEta(3_900_000, 1_000)).toBe('1 ч 05 мин');
    expect(formatEta(5_000, 0)).toBe('');
    expect(formatEta(0, 1_000)).toBe('');
  });
});
