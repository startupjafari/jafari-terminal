/**
 * Pure logic of the recording player: the timeline (with idle gaps
 * shortened), seeking, the playback clock, what to write to the terminal
 * between two points, and text search over the output. No DOM, no xterm:
 * the player screen drives xterm.js with what these functions return.
 */
import { parseSize, type CastEvent } from './asciicast';

/** Playback speeds offered (0.5× – 4×). */
export const SPEEDS = [0.5, 1, 1.5, 2, 3, 4] as const;
export type Speed = (typeof SPEEDS)[number];

/** «Skip idle»: a pause longer than this plays as this long. */
export const IDLE_LIMIT_SECS = 2;

export interface Timeline {
  /** Display time of each event (seconds from the start), not decreasing. */
  times: number[];
  /** Display time of the last event. */
  duration: number;
}

/**
 * Display times of the events. With `skipIdle`, every gap between two events
 * longer than `idleLimit` is shortened to `idleLimit`, like asciinema's
 * `idle_time_limit`. The first event's own delay counts as a gap too.
 */
export function buildTimeline(
  events: readonly Pick<CastEvent, 'time'>[],
  skipIdle: boolean,
  idleLimit: number = IDLE_LIMIT_SECS,
): Timeline {
  const times = new Array<number>(events.length);
  let prevRaw = 0;
  let at = 0;
  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i]!.time;
    const gap = Math.max(0, raw - prevRaw);
    at += skipIdle ? Math.min(gap, idleLimit) : gap;
    times[i] = at;
    prevRaw = raw;
  }
  return { times, duration: events.length ? times[events.length - 1]! : 0 };
}

/** How many events are due at display time `t` (`times[i] <= t`): binary search. */
export function eventsUpTo(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function clampTime(t: number, duration: number): number {
  if (!Number.isFinite(t) || t < 0) return 0;
  return Math.min(t, duration);
}

/** One step of the playback clock: `elapsedMs` of wall time at `speed`. */
export function advance(
  position: number,
  elapsedMs: number,
  speed: number,
  duration: number,
): { position: number; ended: boolean } {
  const next = position + (Math.max(0, elapsedMs) / 1000) * speed;
  return next >= duration ? { position: duration, ended: true } : { position: next, ended: false };
}

/**
 * The same moment on another timeline (when «skip idle» is switched): stays
 * after the same event, and keeps the offset into the following gap as far as
 * the new gap allows.
 */
export function mapPosition(from: readonly number[], to: readonly number[], position: number) {
  const i = eventsUpTo(from, position);
  if (i === 0) return Math.min(position, to[0] ?? 0);
  const base = to[i - 1]!;
  const extra = position - from[i - 1]!;
  const gap = i < to.length ? to[i]! - base : 0;
  return base + Math.min(Math.max(0, extra), gap);
}

/** What the terminal must do to go from one point to another. */
export type TerminalOp =
  { kind: 'write'; data: string } | { kind: 'resize'; cols: number; rows: number };

/**
 * Output and resizes of events `[from, to)`, consecutive output merged into
 * one write. Input (`i`) and markers (`m`) are not drawn in the terminal.
 */
export function opsBetween(events: readonly CastEvent[], from: number, to: number): TerminalOp[] {
  const ops: TerminalOp[] = [];
  let buffer = '';
  for (let i = Math.max(0, from); i < Math.min(to, events.length); i += 1) {
    const e = events[i]!;
    if (e.code === 'o') buffer += e.data;
    else if (e.code === 'r') {
      const size = parseSize(e.data);
      if (!size) continue;
      if (buffer) ops.push({ kind: 'write', data: buffer });
      buffer = '';
      ops.push({ kind: 'resize', ...size });
    }
  }
  if (buffer) ops.push({ kind: 'write', data: buffer });
  return ops;
}

/**
 * Where to go to show the state at `target` given what is drawn now
 * (`rendered` events applied): forward is incremental; backward redraws from
 * the start (a terminal cannot un-write).
 */
export function seekPlan(
  rendered: number,
  target: number,
): { reset: boolean; from: number; to: number } {
  return target >= rendered
    ? { reset: false, from: rendered, to: target }
    : { reset: true, from: 0, to: target };
}

/** `m:ss`, or `h:mm:ss` from an hour on. */
export function formatClock(secs: number): string {
  const total = Math.max(0, Math.floor(secs));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ───────────────────────── text search ─────────────────────────

/** States of the control-sequence stripper. */
const Strip = { Normal: 0, Esc: 1, Csi: 2, Osc: 3, OscEsc: 4, Charset: 5 } as const;
type StripState = (typeof Strip)[keyof typeof Strip];

/**
 * Removes terminal control sequences from output, carrying an unfinished
 * sequence over to the next chunk (output arrives in packets and an escape
 * sequence may be split between two events). Keeps `\n`, turns tabs into a
 * space, drops other control characters.
 */
export function createStripper() {
  let state: StripState = Strip.Normal;
  return (chunk: string): string => {
    let out = '';
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      const code = chunk.charCodeAt(i);
      switch (state) {
        case Strip.Normal:
          if (code === 0x1b) state = Strip.Esc;
          else if (ch === '\n') out += '\n';
          else if (ch === '\t') out += ' ';
          else if (code >= 0x20 && code !== 0x7f) out += ch;
          break;
        case Strip.Esc:
          if (ch === '[') state = Strip.Csi;
          else if (ch === ']') state = Strip.Osc;
          else if ('()*+'.includes(ch)) state = Strip.Charset;
          else state = Strip.Normal;
          break;
        case Strip.Csi:
          if (code >= 0x40 && code <= 0x7e) state = Strip.Normal;
          break;
        case Strip.Osc:
          if (code === 0x07) state = Strip.Normal;
          else if (code === 0x1b) state = Strip.OscEsc;
          break;
        case Strip.OscEsc:
        case Strip.Charset:
          state = Strip.Normal;
          break;
      }
    }
    return out;
  };
}

/** Plain text of one output string (tests, snippets). */
export function stripAnsi(text: string): string {
  return createStripper()(text);
}

export interface SearchIndex {
  /** Lower-cased plain text of all output. */
  lower: string;
  /** The same text with its case kept (snippets). */
  text: string;
  /** Offset in `text` where each output event starts. */
  starts: number[];
  /** Index in the cast's events of each entry of `starts`. */
  eventOf: number[];
}

export function buildSearchIndex(events: readonly CastEvent[]): SearchIndex {
  const strip = createStripper();
  const parts: string[] = [];
  const starts: number[] = [];
  const eventOf: number[] = [];
  let offset = 0;
  events.forEach((e, i) => {
    if (e.code !== 'o') return;
    const plain = strip(e.data);
    if (!plain) return;
    starts.push(offset);
    eventOf.push(i);
    parts.push(plain);
    offset += plain.length;
  });
  const text = parts.join('');
  return { text, lower: text.toLowerCase(), starts, eventOf };
}

export interface SearchHit {
  /** Event after which the whole match is on screen. */
  eventIndex: number;
  offset: number;
  before: string;
  match: string;
  after: string;
}

export const MAX_SEARCH_HITS = 200;
const SNIPPET = 32;

const oneLine = (s: string) => s.replace(/\s+/g, ' ');

/** Case-insensitive search in the output; at most `limit` hits, in order. */
export function searchOutput(
  index: SearchIndex,
  query: string,
  limit: number = MAX_SEARCH_HITS,
): SearchHit[] {
  const needle = query.toLowerCase();
  if (!needle.trim()) return [];
  const hits: SearchHit[] = [];
  let from = 0;
  while (hits.length < limit) {
    const at = index.lower.indexOf(needle, from);
    if (at < 0) break;
    const end = at + needle.length - 1;
    const slot = eventsUpTo(index.starts, end) - 1;
    hits.push({
      eventIndex: index.eventOf[Math.max(0, slot)] ?? 0,
      offset: at,
      before: oneLine(index.text.slice(Math.max(0, at - SNIPPET), at)).trimStart(),
      match: index.text.slice(at, at + needle.length),
      after: oneLine(index.text.slice(at + needle.length, at + needle.length + SNIPPET)).trimEnd(),
    });
    from = at + Math.max(1, needle.length);
  }
  return hits;
}

/** Markers (`m`) and keystrokes (`i`) of a cast, with their event index. */
export function sideEvents(events: readonly CastEvent[], code: 'm' | 'i') {
  const out: { index: number; data: string }[] = [];
  events.forEach((e, index) => {
    if (e.code === code) out.push({ index, data: e.data });
  });
  return out;
}

/**
 * Keystrokes made readable: control characters by name (`⏎`, `⌫`, `^C`),
 * escape sequences of arrow keys and the like as `⎋…`.
 */
export function describeInput(data: string): string {
  let out = '';
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i);
    if (code === 0x0d || code === 0x0a) out += '⏎';
    else if (code === 0x7f || code === 0x08) out += '⌫';
    else if (code === 0x09) out += '⇥';
    else if (code === 0x1b) out += '⎋';
    else if (code < 0x20) out += `^${String.fromCharCode(code + 64)}`;
    else out += data[i];
  }
  return out;
}
