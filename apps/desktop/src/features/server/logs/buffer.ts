import type { LogLevel, LogLine } from '@jafari-terminal/shared-types';

/** A line as the viewer keeps it: which source it came from and where it sorts. */
export interface UiLine extends LogLine {
  /** Index of its source in the tab. */
  src: number;
  /** Stable React key. */
  key: string;
  /** Sort time: the line's own time, else its source's previous line's (ms). */
  at: number;
  /** A note from the viewer itself (gap, dropped lines, end of stream). */
  note?: boolean;
}

/** Lines kept in memory per tab (ТЗ §12 «ограничение объёма данных в памяти»). */
export const MAX_LINES = 50_000;
export const MAX_CHARS = 16 * 1024 * 1024;

/**
 * The lines of one Log Viewer tab: bounded by count and characters (the
 * oldest go first, counted), and — when the tab merges several sources —
 * kept in time order, so a second source's history slots in among the
 * first one's lines instead of landing after them.
 */
export class LogBuffer {
  lines: UiLine[] = [];
  chars = 0;
  /** Lines let go from memory (the tab's limit), since the last clear. */
  evicted = 0;
  private notes = 0;
  /** The sort time of each source's latest line. */
  private lastAt = new Map<number, number>();

  constructor(
    readonly merge: boolean,
    readonly maxLines = MAX_LINES,
    readonly maxChars = MAX_CHARS,
  ) {}

  push(src: number, batch: readonly LogLine[], now: number) {
    if (!batch.length) return;
    // A line without a time sorts with the line before it from the same
    // source (a stack frame stays under its message); the first such line
    // of a source sorts by arrival.
    let prev = this.lastAt.get(src) ?? now;
    const add: UiLine[] = batch.map((l) => {
      const at = l.ts ?? prev;
      prev = at;
      return { ...l, src, key: `${src}:${l.seq}`, at };
    });
    this.lastAt.set(src, prev);
    for (const l of add) this.chars += l.text.length;
    const last = this.lines[this.lines.length - 1];
    const ordered = add.every((l, i) => i === 0 || l.at >= add[i - 1]!.at);
    if (!this.merge || (ordered && (!last || add[0]!.at >= last.at))) {
      for (const l of add) this.lines.push(l);
    } else {
      this.mergeIn(add);
    }
    this.trim();
  }

  /** A line from the viewer itself (not from the server). */
  note(src: number, text: string, level: LogLevel | null, now: number) {
    this.notes += 1;
    this.lines.push({
      seq: -this.notes,
      ts: null,
      level,
      source: null,
      text,
      err: false,
      truncated: false,
      src,
      key: `note:${this.notes}`,
      at: Math.max(now, this.lines[this.lines.length - 1]?.at ?? now),
      note: true,
    });
    this.chars += text.length;
    this.trim();
  }

  clear() {
    this.lastAt.clear();
    this.lines = [];
    this.chars = 0;
    this.evicted = 0;
  }

  /** Inserts time-sorted: a stable merge of the batch with the tail it overlaps. */
  private mergeIn(add: UiLine[]) {
    add.sort((a, b) => a.at - b.at);
    const first = add[0]!.at;
    // The first kept line later than the batch's start (binary search).
    let lo = 0;
    let hi = this.lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.lines[mid]!.at <= first) lo = mid + 1;
      else hi = mid;
    }
    const tail = this.lines.slice(lo);
    this.lines.length = lo;
    let i = 0;
    let j = 0;
    while (i < tail.length || j < add.length) {
      if (j >= add.length || (i < tail.length && tail[i]!.at <= add[j]!.at)) {
        this.lines.push(tail[i++]!);
      } else {
        this.lines.push(add[j++]!);
      }
    }
  }

  private trim() {
    if (this.lines.length <= this.maxLines && this.chars <= this.maxChars) return;
    // Trim to 90% so this does not run on every push.
    let drop = Math.max(0, this.lines.length - Math.floor(this.maxLines * 0.9));
    let chars = this.chars;
    for (let k = 0; k < drop; k++) chars -= this.lines[k]!.text.length;
    while (chars > this.maxChars * 0.9 && drop < this.lines.length) {
      chars -= this.lines[drop]!.text.length;
      drop += 1;
    }
    this.lines.splice(0, drop);
    this.chars = chars;
    this.evicted += drop;
  }
}

// ---- filters (ТЗ §12: поиск, регулярные выражения, время, источник, уровни) --------

export type LevelKey = LogLevel | 'none';

export const LEVELS: readonly LevelKey[] = [
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
  'none',
];

export interface LogFilter {
  text: string;
  regex: boolean;
  caseSensitive: boolean;
  /** Levels shown; all when every level is in. */
  levels: ReadonlySet<LevelKey>;
  /** Sources hidden (by index). */
  hiddenSources: ReadonlySet<number>;
  /** Time range (ms); a line without a time is hidden while one is set. */
  from: number | null;
  to: number | null;
}

export const EMPTY_FILTER: LogFilter = {
  text: '',
  regex: false,
  caseSensitive: false,
  levels: new Set(LEVELS),
  hiddenSources: new Set(),
  from: null,
  to: null,
};

export interface CompiledFilter {
  /** Null when the expression does not compile (then nothing is filtered by text). */
  matcher: RegExp | null;
  error: string | null;
  test: (l: UiLine) => boolean;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileFilter(f: LogFilter): CompiledFilter {
  let matcher: RegExp | null = null;
  let error: string | null = null;
  const text = f.text;
  if (text) {
    try {
      matcher = new RegExp(f.regex ? text : escapeRe(text), f.caseSensitive ? 'g' : 'gi');
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  const allLevels = LEVELS.every((l) => f.levels.has(l));
  const timed = f.from !== null || f.to !== null;
  const test = (l: UiLine) => {
    if (l.note) return true;
    if (f.hiddenSources.size && f.hiddenSources.has(l.src)) return false;
    if (!allLevels && !f.levels.has(l.level ?? 'none')) return false;
    if (timed) {
      if (l.ts === null) return false;
      if (f.from !== null && l.ts < f.from) return false;
      if (f.to !== null && l.ts > f.to) return false;
    }
    if (matcher) {
      matcher.lastIndex = 0;
      if (matcher.test(l.text)) return true;
      matcher.lastIndex = 0;
      return !!l.source && matcher.test(l.source);
    }
    return true;
  };
  return { matcher, error, test };
}

/** Lines that pass `f` (indexes kept out: the buffer changes under them). */
export function filterLines(lines: readonly UiLine[], f: CompiledFilter): UiLine[] {
  return lines.filter(f.test);
}

/** Splits `text` into plain and matching parts (for highlighting). */
export function splitMatches(
  text: string,
  matcher: RegExp | null,
): { text: string; hit: boolean }[] {
  if (!matcher) return [{ text, hit: false }];
  const out: { text: string; hit: boolean }[] = [];
  let last = 0;
  matcher.lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = matcher.exec(text)) && guard++ < 1000) {
    if (m[0] === '') {
      matcher.lastIndex += 1;
      continue;
    }
    if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false });
    out.push({ text: m[0], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out.length ? out : [{ text, hit: false }];
}
