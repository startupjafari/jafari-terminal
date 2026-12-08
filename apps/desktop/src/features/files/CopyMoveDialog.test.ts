import { describe, expect, it } from 'vitest';
import type { FileEntry } from '@jafari-terminal/shared-types';

import { badName, freeName, intoItself, placeError, samePath, summarize } from './CopyMoveDialog';

const dir = (path: string): FileEntry => ({
  name: path.split(/[\\/]/).pop()!,
  path,
  kind: 'dir',
  size: 0,
  modified: null,
  permissions: null,
  linkTarget: null,
});

describe('copy and move helpers', () => {
  it('picks a free name the way the core keeps both', () => {
    const taken = new Set(['a.txt', 'a (1).txt', 'noext', '.bashrc']);
    const has = (n: string) => taken.has(n);
    expect(freeName('a.txt', has)).toBe('a (2).txt');
    expect(freeName('noext', has)).toBe('noext (1)');
    expect(freeName('.bashrc', has)).toBe('.bashrc (1)');
    expect(freeName('free.txt', has)).toBe('free.txt');
  });

  it('refuses names the core would refuse', () => {
    for (const bad of ['', '  ', '.', '..', 'a/b', 'a\\b']) expect(badName(bad)).toBe(true);
    expect(badName('отчёт 2026.pdf')).toBe(false);
  });

  it('sees a folder going into itself, by path component', () => {
    const srcs = [dir('/srv/app')];
    expect(intoItself(srcs, '/srv/app')).toBe(true);
    expect(intoItself(srcs, '/srv/app/')).toBe(true);
    expect(intoItself(srcs, '/srv/app/data')).toBe(true);
    expect(intoItself(srcs, '/srv/application')).toBe(false);
    expect(intoItself(srcs, '/srv')).toBe(false);
    expect(intoItself([dir('C:\\Users\\me')], 'C:\\Users\\me\\docs')).toBe(true);
    // A file is never «into itself».
    expect(intoItself([{ ...dir('/srv/app'), kind: 'file' }], '/srv/app/x')).toBe(false);
    expect(samePath('/srv/app/', '/srv/app')).toBe(true);
  });

  it('sums up a result and words the core errors', () => {
    expect(
      summarize('move', {
        placed: ['/a'],
        files: 2,
        dirs: 1,
        bytes: 2048,
        skipped: ['/b'],
        failed: [],
        failedCount: 0,
      }),
    ).toBe('Перемещено: файлов 2, папок 1 · 2.0 КиБ · пропущено: 1');
    expect(placeError({ code: 'sftp.exists', message: 'already exists: /srv/x' })).toBe(
      '«/srv/x» уже существует. Ничего не сделано: задайте другое имя или выберите, что делать с занятыми именами.',
    );
    expect(
      placeError({ code: 'sftp.limit', message: 'too much to copy at once: more than 50000' }),
    ).toContain('more than 50000');
  });
});
