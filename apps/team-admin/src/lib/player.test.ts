import { describe, expect, it } from 'vitest';

import type { CastEvent } from './asciicast';
import {
  advance,
  buildSearchIndex,
  buildTimeline,
  clampTime,
  createStripper,
  describeInput,
  eventsUpTo,
  formatClock,
  mapPosition,
  opsBetween,
  searchOutput,
  seekPlan,
  sideEvents,
  stripAnsi,
} from './player';
import { sha256Hex } from './sha256';

const o = (time: number, data: string): CastEvent => ({ time, code: 'o', data });

describe('timeline', () => {
  const events = [o(0.5, 'a'), o(1, 'b'), o(31, 'c'), o(32.5, 'd'), o(100, 'e')];

  it('keeps recorded times without idle skipping', () => {
    expect(buildTimeline(events, false)).toEqual({ times: [0.5, 1, 31, 32.5, 100], duration: 100 });
  });

  it('shortens every gap over 2 s to 2 s when skipping idle', () => {
    const { times, duration } = buildTimeline(events, true);
    expect(times).toEqual([0.5, 1, 3, 4.5, 6.5]);
    expect(duration).toBe(6.5);
  });

  it('is empty for no events', () => {
    expect(buildTimeline([], true)).toEqual({ times: [], duration: 0 });
  });

  it('finds how many events are due at a time (binary search)', () => {
    const times = [0.5, 1, 1, 3];
    expect(eventsUpTo(times, 0)).toBe(0);
    expect(eventsUpTo(times, 0.5)).toBe(1);
    expect(eventsUpTo(times, 1)).toBe(3);
    expect(eventsUpTo(times, 2.9)).toBe(3);
    expect(eventsUpTo(times, 99)).toBe(4);
  });

  it('maps a position between the plain and the idle-skipping timeline', () => {
    const plain = buildTimeline(events, false).times;
    const skip = buildTimeline(events, true).times;
    // 10 s into the 30 s pause after «b» → as far into the 2 s pause as it allows.
    expect(mapPosition(plain, skip, 11)).toBe(3);
    expect(mapPosition(plain, skip, 1.5)).toBe(1.5);
    // Back: right after «c».
    expect(mapPosition(skip, plain, 3.2)).toBeCloseTo(31.2);
    expect(mapPosition(plain, skip, 0.2)).toBe(0.2);
  });
});

describe('playback clock and seeking', () => {
  it('advances by wall time times speed and stops at the end', () => {
    expect(advance(10, 500, 1, 60)).toEqual({ position: 10.5, ended: false });
    expect(advance(10, 500, 4, 60)).toEqual({ position: 12, ended: false });
    expect(advance(10, 1000, 0.5, 60)).toEqual({ position: 10.5, ended: false });
    expect(advance(59.9, 1000, 2, 60)).toEqual({ position: 60, ended: true });
    expect(advance(5, -20, 1, 60).position).toBe(5);
  });

  it('clamps seek targets', () => {
    expect(clampTime(-3, 10)).toBe(0);
    expect(clampTime(12, 10)).toBe(10);
    expect(clampTime(Number.NaN, 10)).toBe(0);
    expect(clampTime(4.2, 10)).toBe(4.2);
  });

  it('plays forward incrementally and redraws from the start to go back', () => {
    expect(seekPlan(3, 7)).toEqual({ reset: false, from: 3, to: 7 });
    expect(seekPlan(7, 7)).toEqual({ reset: false, from: 7, to: 7 });
    expect(seekPlan(7, 2)).toEqual({ reset: true, from: 0, to: 2 });
  });

  it('merges output and keeps resizes in order; input and markers are not drawn', () => {
    const events: CastEvent[] = [
      o(0, 'a'),
      { time: 0.1, code: 'i', data: 'x' },
      o(0.2, 'b'),
      { time: 0.3, code: 'r', data: '120x40' },
      { time: 0.35, code: 'r', data: 'bogus' },
      { time: 0.4, code: 'm', data: 'exec: ls' },
      o(0.5, 'c'),
    ];
    expect(opsBetween(events, 0, events.length)).toEqual([
      { kind: 'write', data: 'ab' },
      { kind: 'resize', cols: 120, rows: 40 },
      { kind: 'write', data: 'c' },
    ]);
    expect(opsBetween(events, 2, 3)).toEqual([{ kind: 'write', data: 'b' }]);
    expect(opsBetween(events, 5, 99)).toEqual([{ kind: 'write', data: 'c' }]);
  });

  it('formats the clock', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(65.9)).toBe('1:05');
    expect(formatClock(3725)).toBe('1:02:05');
  });
});

describe('search in the output', () => {
  it('strips colours, cursor moves and titles, even split between events', () => {
    expect(stripAnsi('\u001b[1;31mERROR\u001b[0m done\r\n')).toBe('ERROR done\n');
    expect(stripAnsi('\u001b]0;title\u0007x\u001b(By')).toBe('xy');
    const strip = createStripper();
    expect(strip('ok \u001b[1')).toBe('ok ');
    expect(strip(';32mgreen')).toBe('green');
  });

  it('finds every case-insensitive hit with the event that completes it', () => {
    const events: CastEvent[] = [
      o(0, '$ '),
      o(1, 'jour'),
      o(1.1, 'nalctl\r\n'),
      { time: 2, code: 'i', data: 'journal' },
      o(3, '\u001b[31mJournal\u001b[0m rotated\r\n'),
    ];
    const index = buildSearchIndex(events);
    const hits = searchOutput(index, 'journal');
    expect(hits.map((h) => h.eventIndex)).toEqual([2, 4]);
    expect(hits[0]).toMatchObject({ before: '$ ', match: 'journal' });
    expect(hits[1]!.match).toBe('Journal');
    expect(hits[1]!.after).toBe(' rotated');
    expect(searchOutput(index, '   ')).toEqual([]);
    expect(searchOutput(index, 'nothing')).toEqual([]);
  });

  it('caps the number of hits', () => {
    const index = buildSearchIndex([o(0, 'a '.repeat(500))]);
    expect(searchOutput(index, 'a', 50)).toHaveLength(50);
  });

  it('lists markers and keystrokes, keystrokes in readable form', () => {
    const events: CastEvent[] = [
      { time: 0, code: 'm', data: 'sftp started' },
      { time: 1, code: 'i', data: 'ls\r' },
      { time: 2, code: 'i', data: '\u0003\u007f\u001b[A' },
    ];
    expect(sideEvents(events, 'm')).toEqual([{ index: 0, data: 'sftp started' }]);
    expect(sideEvents(events, 'i').map((e) => describeInput(e.data))).toEqual(['ls⏎', '^C⌫⎋[A']);
  });
});

describe('sha256', () => {
  it('matches known digests, whole and incremental', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const long = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq';
    expect(sha256Hex(long)).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });
});
