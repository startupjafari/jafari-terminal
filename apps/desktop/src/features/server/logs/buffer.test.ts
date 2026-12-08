import { describe, expect, it } from 'vitest';
import type { LogLine } from '@jafari-terminal/shared-types';

import {
  compileFilter,
  EMPTY_FILTER,
  filterLines,
  LEVELS,
  LogBuffer,
  splitMatches,
  type LevelKey,
} from './buffer';
import { exportLine, findJson, isStackLine, stackAfter, tokenizeJson } from './format';

let seq = 0;
const line = (text: string, over: Partial<LogLine> = {}): LogLine => ({
  seq: seq++,
  ts: null,
  level: null,
  source: null,
  text,
  err: false,
  truncated: false,
  ...over,
});

describe('LogBuffer', () => {
  it('appends a single source in arrival order', () => {
    const b = new LogBuffer(false);
    b.push(0, [line('b', { ts: 2000 }), line('a', { ts: 1000 })], 5000);
    expect(b.lines.map((l) => l.text)).toEqual(['b', 'a']);
    expect(b.lines[0]!.key).toMatch(/^0:/);
  });

  it('merges a second source by time, stably', () => {
    const b = new LogBuffer(true);
    b.push(0, [line('a1', { ts: 1000 }), line('a3', { ts: 3000 }), line('a5', { ts: 5000 })], 9000);
    b.push(1, [line('b2', { ts: 2000 }), line('b4', { ts: 4000 }), line('b3', { ts: 3000 })], 9000);
    expect(b.lines.map((l) => l.text)).toEqual(['a1', 'b2', 'a3', 'b3', 'b4', 'a5']);
    // A line without a time stays after its source's previous line.
    b.push(1, [line('frame')], 9500);
    expect(b.lines.map((l) => l.text)).toEqual(['a1', 'b2', 'a3', 'b3', 'frame', 'b4', 'a5']);
  });

  it('keeps memory bounded and counts what it let go', () => {
    const b = new LogBuffer(false, 100, 1_000_000);
    for (let i = 0; i < 25; i++)
      b.push(
        0,
        Array.from({ length: 10 }, (_, k) => line(`${i}-${k}`)),
        0,
      );
    expect(b.lines.length).toBeLessThanOrEqual(100);
    expect(b.evicted + b.lines.length).toBe(250);
    expect(b.lines[b.lines.length - 1]!.text).toBe('24-9');

    const c = new LogBuffer(false, 1000, 50);
    c.push(
      0,
      Array.from({ length: 20 }, () => line('0123456789')),
      0,
    );
    expect(c.chars).toBeLessThanOrEqual(50);
    expect(c.chars).toBe(c.lines.reduce((n, l) => n + l.text.length, 0));
  });

  it('adds its own notes and clears', () => {
    const b = new LogBuffer(false);
    b.push(0, [line('x')], 1);
    b.note(0, '— gap —', 'warn', 2);
    expect(b.lines[1]).toMatchObject({ note: true, text: '— gap —', level: 'warn' });
    b.clear();
    expect(b.lines).toEqual([]);
    expect(b.chars).toBe(0);
  });
});

describe('log filters', () => {
  const b = new LogBuffer(true);
  b.push(
    0,
    [
      line('GET /health 200', { ts: 1000, level: 'info', source: 'nginx' }),
      line('db timeout after 30s', { ts: 2000, level: 'error' }),
      line('no level here', { ts: null }),
      line('Retrying in 5s', { ts: 3000, level: 'warn' }),
    ],
    500,
  );
  b.push(1, [line('worker started', { ts: 1500, level: 'debug' })], 500);
  const run = (over: Partial<typeof EMPTY_FILTER>) =>
    filterLines(b.lines, compileFilter({ ...EMPTY_FILTER, ...over })).map((l) => l.text);

  it('searches text case-insensitively by default, and by regular expression', () => {
    expect(run({ text: 'TIMEOUT' })).toEqual(['db timeout after 30s']);
    expect(run({ text: 'TIMEOUT', caseSensitive: true })).toEqual([]);
    expect(run({ text: '\\d+s\\b', regex: true })).toEqual([
      'db timeout after 30s',
      'Retrying in 5s',
    ]);
    // The source name matches too.
    expect(run({ text: 'nginx' })).toEqual(['GET /health 200']);
    // A dot is literal unless regex is on.
    expect(run({ text: '.' })).toEqual([]);
  });

  it('reports a broken expression instead of throwing', () => {
    const f = compileFilter({ ...EMPTY_FILTER, text: '([', regex: true });
    expect(f.error).toBeTruthy();
    expect(f.matcher).toBeNull();
    expect(filterLines(b.lines, f)).toHaveLength(5);
  });

  it('filters by level, source and time', () => {
    const only = (ls: LevelKey[]) => new Set(ls);
    expect(run({ levels: only(['error', 'warn']) })).toEqual([
      'db timeout after 30s',
      'Retrying in 5s',
    ]);
    expect(run({ levels: only(['none']) })).toEqual(['no level here']);
    expect(run({ hiddenSources: new Set([0]) })).toEqual(['worker started']);
    expect(run({ from: 1500, to: 2500 })).toEqual(['worker started', 'db timeout after 30s']);
    expect(LEVELS).toContain('fatal');
  });

  it('marks matches for highlighting', () => {
    const f = compileFilter({ ...EMPTY_FILTER, text: 'o' });
    expect(splitMatches('foo bar', f.matcher)).toEqual([
      { text: 'f', hit: false },
      { text: 'o', hit: true },
      { text: 'o', hit: true },
      { text: ' bar', hit: false },
    ]);
    expect(splitMatches('abc', null)).toEqual([{ text: 'abc', hit: false }]);
    // An expression that matches empty strings does not loop.
    const empty = compileFilter({ ...EMPTY_FILTER, text: 'x*', regex: true });
    expect(
      splitMatches('abc', empty.matcher)
        .map((p) => p.text)
        .join(''),
    ).toBe('abc');
  });
});

describe('log formatting', () => {
  it('finds JSON in a line, whole or after a prefix', () => {
    expect(findJson('{"level":"info","msg":"ok"}')?.value).toEqual({ level: 'info', msg: 'ok' });
    expect(findJson('2026-12-07T10:00:00Z {"a":1}')).toEqual({
      prefix: '2026-12-07T10:00:00Z ',
      value: { a: 1 },
    });
    expect(findJson('array [1, 2]')?.value).toEqual([1, 2]);
    expect(findJson('not {json')).toBeNull();
    expect(findJson('user {name} logged in')).toBeNull();
    expect(findJson('plain text')).toBeNull();
  });

  it('tokenizes JSON for colouring', () => {
    const kinds = tokenizeJson('{"a": 1, "b": [true, null, "x"]}')
      .filter((t) => t.kind !== 'space' && t.kind !== 'punct')
      .map((t) => `${t.kind}:${t.text}`);
    expect(kinds).toEqual([
      'key:"a"',
      'number:1',
      'key:"b"',
      'literal:true',
      'literal:null',
      'string:"x"',
    ]);
    expect(
      tokenizeJson('{"s": "a \\"q\\" b"}')
        .filter((t) => t.kind === 'string')
        .map((t) => t.text),
    ).toEqual(['"a \\"q\\" b"']);
  });

  it('recognizes stack frames of common runtimes', () => {
    for (const s of [
      '    at com.example.Service.run(Service.java:42)',
      'Caused by: java.io.IOException: boom',
      '\t... 12 more',
      '    at handler (/app/server.js:10:5)',
      'Traceback (most recent call last):',
      '  File "/app/main.py", line 3, in <module>',
      'goroutine 1 [running]:',
      '\t/app/main.go:12 +0x1d',
      'panic: runtime error: index out of range',
    ])
      expect(isStackLine(s), s).toBe(true);
    for (const s of ['ERROR boom', 'listening at port 80', 'at last'])
      expect(isStackLine(s), s).toBe(false);
  });

  it('collects the stack trace after a line from the same source', () => {
    const b = new LogBuffer(false);
    b.push(
      0,
      [
        line('ERROR java.lang.IllegalStateException: x'),
        line('    at a.B.c(B.java:1)'),
        line('    at a.D.e(D.java:2)'),
        line('INFO next'),
      ],
      0,
    );
    expect(stackAfter(b.lines, 0).map((l) => l.text.trim())).toEqual([
      'at a.B.c(B.java:1)',
      'at a.D.e(D.java:2)',
    ]);
    expect(stackAfter(b.lines, 3)).toEqual([]);
  });

  it('exports time, level, source and text', () => {
    const b = new LogBuffer(false);
    b.push(
      0,
      [line('hello', { ts: Date.UTC(2026, 11, 7, 10, 0, 0), level: 'warn', source: 'app[1]' })],
      0,
    );
    expect(exportLine(b.lines[0]!, 'syslog')).toBe(
      '2026-12-07T10:00:00.000Z WARN [syslog app[1]] hello',
    );
    b.push(0, [line('bare')], 0);
    expect(exportLine(b.lines[1]!, null)).toBe('bare');
  });
});
