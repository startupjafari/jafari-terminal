import { describe, expect, it } from 'vitest';

import { CastParser, parseCast, parseSize, readCastStream } from './asciicast';

const HEADER = JSON.stringify({
  version: 2,
  width: 100,
  height: 30,
  timestamp: 1_800_000_000,
  title: 'timur → deploy@billing-prod-1',
  env: { TERM: 'xterm-256color', SHELL: '/bin/bash' },
});
const cast = (...lines: string[]) => `${[HEADER, ...lines].join('\n')}\n`;

describe('asciicast v2 parser', () => {
  it('reads the header and every kind of event', () => {
    const parsed = parseCast(
      cast(
        '[0.5, "o", "\\u001b[1;32mdeploy@billing\\u001b[0m$ "]',
        '[1.25, "i", "l"]',
        '[1.3, "o", "l"]',
        '[2, "r", "120x32"]',
        '[3, "m", "exec: df -h"]',
      ),
    );
    expect(parsed.problem).toBeNull();
    expect(parsed.header).toEqual({
      version: 2,
      width: 100,
      height: 30,
      timestamp: 1_800_000_000,
      title: 'timur → deploy@billing-prod-1',
      env: { TERM: 'xterm-256color', SHELL: '/bin/bash' },
    });
    expect(parsed.events.map((e) => e.code)).toEqual(['o', 'i', 'o', 'r', 'm']);
    expect(parsed.events[0]!.data).toBe('\u001b[1;32mdeploy@billing\u001b[0m$ ');
    expect(parsed.hasInput).toBe(true);
    expect(parsed.malformedCount).toBe(0);
  });

  it('refuses a file that does not start with a v2 header', () => {
    expect(parseCast('not json\n[1, "o", "x"]\n').problem).toMatchObject({ kind: 'header' });
    expect(parseCast('{"version": 1, "width": 80, "height": 24}\n').problem).toEqual({
      kind: 'header',
      message: 'unsupported version 1',
    });
    expect(parseCast('{"version": 2, "width": 0, "height": 24}\n').problem).toMatchObject({
      kind: 'header',
    });
    expect(parseCast('').problem).toEqual({ kind: 'header', message: 'the recording is empty' });
  });

  it('skips malformed lines, counts them and keeps going', () => {
    const parsed = parseCast(
      cast(
        '[0.1, "o", "a"]',
        '[0.2, "o", ', // cut off
        '{"time": 1}',
        '["x", "o", "b"]',
        '[0.3, "z", "unknown code"]',
        '[0.4, "o", "c"]',
      ),
    );
    expect(parsed.events.map((e) => e.data)).toEqual(['a', 'c']);
    expect(parsed.malformedCount).toBe(3);
    // Line numbers are 1-based and count the header.
    expect(parsed.malformedLines).toEqual([3, 4, 5]);
    expect(parsed.unknownCodes).toBe(1);
    expect(parsed.problem).toBeNull();
  });

  it('never lets time go backwards', () => {
    const parsed = parseCast(cast('[2, "o", "a"]', '[1, "o", "b"]', '[3, "o", "c"]'));
    expect(parsed.events.map((e) => e.time)).toEqual([2, 2, 3]);
  });

  it('accepts chunks split anywhere, CRLF line ends and a missing final newline', () => {
    const text = `${HEADER}\r\n[0.1, "o", "é"]\r\n[0.2, "o", "z"]`;
    const parser = new CastParser();
    for (const ch of text) parser.push(ch);
    const parsed = parser.finish();
    expect(parsed.events.map((e) => e.data)).toEqual(['é', 'z']);
    expect(parsed.bytes).toBe(new TextEncoder().encode(text).length);
  });

  it('stops at the size cap and keeps only complete lines before it', () => {
    const line = '[0.1, "o", "0123456789"]';
    const text = cast(...Array.from({ length: 100 }, () => line));
    const max = HEADER.length + 1 + (line.length + 1) * 10 + 5;
    const parser = new CastParser({ maxBytes: max });
    parser.push(text);
    expect(parser.accepting).toBe(false);
    const parsed = parser.finish();
    expect(parsed.problem).toEqual({ kind: 'too_large', maxBytes: max });
    expect(parsed.events).toHaveLength(10);
    expect(parsed.bytes).toBe(max);
  });

  it('reads a byte stream, decodes UTF-8 across chunks and cancels past the cap', async () => {
    const bytes = new TextEncoder().encode(cast('[0.1, "o", "привет"]', '[0.2, "o", "мир"]'));
    let fed = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split inside a two-byte Cyrillic letter.
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    const parser = new CastParser();
    const { complete } = await readCastStream(stream, parser, (chunk) => {
      fed += chunk.length;
    });
    expect(complete).toBe(true);
    expect(fed).toBe(bytes.length);
    expect(parser.finish().events.map((e) => e.data)).toEqual(['привет', 'мир']);

    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${HEADER}\n`));
      },
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('[0.1, "o", "xxxxxxxxxxxxxxxxxxxx"]\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const capped = new CastParser({ maxBytes: 4096 });
    expect((await readCastStream(endless, capped)).complete).toBe(false);
    expect(cancelled).toBe(true);
    expect(capped.finish().problem).toMatchObject({ kind: 'too_large' });
  });

  it('parses terminal sizes of resize events', () => {
    expect(parseSize('120x32')).toEqual({ cols: 120, rows: 32 });
    expect(parseSize('0x10')).toBeUndefined();
    expect(parseSize('wide')).toBeUndefined();
  });
});
