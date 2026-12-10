/**
 * asciicast v2 (https://docs.asciinema.org/manual/asciicast/v2/), as the
 * gateway records it (API.md §7.3): one JSON header line, then one
 * `[seconds, code, data]` JSON array per line.
 *
 * | code | what |
 * |------|------|
 * | `o`  | everything the server sent (stdout and stderr of all channels) |
 * | `i`  | keystrokes, only with `recordInput` |
 * | `r`  | new terminal size, `"<cols>x<rows>"` |
 * | `m`  | marker: `exec: <command>`, `sftp started`, `sftp ended: <N> bytes …` |
 *
 * The parser is fed text as it streams in and keeps memory bounded: past
 * `maxBytes` of input it stops and says so instead of growing without limit.
 */

export interface CastHeader {
  version: 2;
  width: number;
  height: number;
  /** Unix seconds of the start, when the recorder wrote it. */
  timestamp?: number;
  title?: string;
  env?: Record<string, string>;
  idleTimeLimit?: number;
}

export type CastCode = 'o' | 'i' | 'r' | 'm';

export interface CastEvent {
  /** Seconds since the start, as recorded (never decreasing after parsing). */
  time: number;
  code: CastCode;
  data: string;
}

export type CastProblem =
  /** The first line is not an asciicast v2 header. */
  | { kind: 'header'; message: string }
  /** The input went past `maxBytes`; what came before is kept. */
  | { kind: 'too_large'; maxBytes: number };

export interface ParsedCast {
  header: CastHeader | null;
  events: CastEvent[];
  /** Event lines that were not valid JSON or not `[number, code, string]` (1-based). */
  malformedLines: number[];
  /** How many malformed lines there were in all (`malformedLines` keeps the first 20). */
  malformedCount: number;
  /** Event codes the player does not know (kept out of `events`). */
  unknownCodes: number;
  /** A fatal problem: no header, or the size cap was reached. */
  problem: CastProblem | null;
  /** Bytes of input consumed (UTF-8). */
  bytes: number;
  /** Whether `i` events are present (keystrokes were recorded). */
  hasInput: boolean;
}

/** Memory cap of the player: beyond this the rest of a cast is not loaded. */
export const DEFAULT_MAX_CAST_BYTES = 50 * 1024 * 1024;
const MAX_MALFORMED_KEPT = 20;
const KNOWN_CODES = new Set<string>(['o', 'i', 'r', 'm']);

function parseHeader(line: string): CastHeader | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return 'the first line is not JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'the first line is not a JSON object';
  }
  const h = value as Record<string, unknown>;
  if (h.version !== 2) return `unsupported version ${String(h.version)}`;
  const width = h.width;
  const height = h.height;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    return 'width and height must be positive integers';
  }
  const header: CastHeader = { version: 2, width, height };
  if (typeof h.timestamp === 'number') header.timestamp = h.timestamp;
  if (typeof h.title === 'string') header.title = h.title;
  if (typeof h.idle_time_limit === 'number') header.idleTimeLimit = h.idle_time_limit;
  if (typeof h.env === 'object' && h.env !== null && !Array.isArray(h.env)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(h.env)) if (typeof v === 'string') env[k] = v;
    header.env = env;
  }
  return header;
}

/** `"<cols>x<rows>"` of an `r` event, or undefined. */
export function parseSize(data: string): { cols: number; rows: number } | undefined {
  const m = /^(\d{1,4})x(\d{1,4})$/.exec(data.trim());
  if (!m) return undefined;
  const cols = Number(m[1]);
  const rows = Number(m[2]);
  return cols > 0 && rows > 0 ? { cols, rows } : undefined;
}

function utf8Length(text: string): number {
  // Fast path for ASCII; exact count otherwise (no allocation).
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Incremental parser: `push` text chunks as they arrive (any split, even in
 * the middle of a line), then `finish`. After a fatal problem every further
 * `push` is ignored.
 */
export class CastParser {
  private readonly maxBytes: number;
  private rest = '';
  private lineNo = 0;
  private lastTime = 0;
  private stopped = false;
  readonly result: ParsedCast = {
    header: null,
    events: [],
    malformedLines: [],
    malformedCount: 0,
    unknownCodes: 0,
    problem: null,
    bytes: 0,
    hasInput: false,
  };

  constructor(options: { maxBytes?: number } = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CAST_BYTES;
  }

  /** False once parsing stopped (no header, size cap): the caller may cancel the download. */
  get accepting(): boolean {
    return !this.stopped;
  }

  push(text: string): void {
    if (this.stopped || text === '') return;
    const size = utf8Length(text);
    if (this.result.bytes + size > this.maxBytes) {
      // Keep the complete lines that still fit, then stop.
      const room = this.maxBytes - this.result.bytes;
      let cut = 0;
      let used = 0;
      while (cut < text.length) {
        // Per UTF-16 unit; a surrogate pair is over-counted, which only errs on the safe side.
        const step = utf8Length(text.charAt(cut));
        if (used + step > room) break;
        used += step;
        cut += 1;
      }
      const head = text.slice(0, cut);
      const lastNl = head.lastIndexOf('\n');
      if (lastNl >= 0) this.consume(head.slice(0, lastNl + 1));
      this.result.bytes = this.maxBytes;
      this.result.problem = { kind: 'too_large', maxBytes: this.maxBytes };
      this.rest = '';
      this.stopped = true;
      return;
    }
    this.result.bytes += size;
    this.consume(text);
  }

  finish(): ParsedCast {
    if (!this.stopped && this.rest.trim() !== '') this.line(this.rest);
    this.rest = '';
    if (!this.stopped && !this.result.header && !this.result.problem) {
      this.result.problem = { kind: 'header', message: 'the recording is empty' };
    }
    this.stopped = true;
    return this.result;
  }

  private consume(text: string) {
    const all = this.rest + text;
    let start = 0;
    for (;;) {
      const nl = all.indexOf('\n', start);
      if (nl < 0) break;
      this.line(all.slice(start, nl));
      if (this.stopped) return;
      start = nl + 1;
    }
    this.rest = all.slice(start);
  }

  private line(raw: string) {
    this.lineNo += 1;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') return;
    if (!this.result.header) {
      const header = parseHeader(line);
      if (typeof header === 'string') {
        this.result.problem = { kind: 'header', message: header };
        this.stopped = true;
        return;
      }
      this.result.header = header;
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.malformed();
      return;
    }
    if (
      !Array.isArray(value) ||
      value.length < 3 ||
      typeof value[0] !== 'number' ||
      !Number.isFinite(value[0]) ||
      value[0] < 0 ||
      typeof value[1] !== 'string' ||
      typeof value[2] !== 'string'
    ) {
      this.malformed();
      return;
    }
    const code = value[1];
    if (!KNOWN_CODES.has(code)) {
      this.result.unknownCodes += 1;
      return;
    }
    // A recorder never goes back in time; if a line does, keep the order.
    const time = Math.max(this.lastTime, value[0]);
    this.lastTime = time;
    if (code === 'i') this.result.hasInput = true;
    this.result.events.push({ time, code: code as CastCode, data: value[2] });
  }

  private malformed() {
    this.result.malformedCount += 1;
    if (this.result.malformedLines.length < MAX_MALFORMED_KEPT) {
      this.result.malformedLines.push(this.lineNo);
    }
  }
}

/** Parses a whole cast held in memory (tests, small files). */
export function parseCast(text: string, options: { maxBytes?: number } = {}): ParsedCast {
  const parser = new CastParser(options);
  parser.push(text);
  return parser.finish();
}

/**
 * Reads a byte stream into the parser: decodes UTF-8 across chunk borders,
 * feeds `onBytes` (hashing, progress) and stops reading once the parser stops
 * accepting (the rest of the download is cancelled, nothing more is held).
 */
export async function readCastStream(
  stream: ReadableStream<Uint8Array>,
  parser: CastParser,
  onBytes?: (chunk: Uint8Array) => void,
): Promise<{ complete: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onBytes?.(value);
      parser.push(decoder.decode(value, { stream: true }));
      if (!parser.accepting) {
        await reader.cancel().catch(() => undefined);
        return { complete: false };
      }
    }
    parser.push(decoder.decode());
    return { complete: true };
  } finally {
    reader.releaseLock();
  }
}
