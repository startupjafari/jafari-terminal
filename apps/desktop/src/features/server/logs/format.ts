import type { LogLevel } from '@jafari-terminal/shared-types';

import type { UiLine } from './buffer';

/**
 * Level colours, restrained (UI v3 §21): TRACE/DEBUG muted, INFO in the normal text
 * colour (most lines are INFO: they stay plain); only WARN, ERROR and FATAL are tinted,
 * and the word is always there, so colour is never the only signal.
 */
export const LEVEL_CLASS: Record<LogLevel, string> = {
  trace: 'text-subtle-foreground',
  debug: 'text-muted-foreground',
  info: 'text-foreground',
  warn: 'text-warning',
  error: 'text-destructive',
  fatal: 'font-semibold text-destructive',
};

/** The row tint of the levels that need attention (the text keeps its colour). */
export const LEVEL_ROW: Partial<Record<LogLevel, string>> = {
  warn: 'bg-warning/5',
  error: 'bg-destructive/5',
  fatal: 'bg-destructive/10',
};

export const LEVEL_LABEL: Record<LogLevel, string> = {
  trace: 'TRACE',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  fatal: 'FATAL',
};

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `10:42:07.123` in the viewer's local time. */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** `2026-12-07T10:42:07.123Z`. */
export function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

// ---- stack traces ------------------------------------------------------------------

const STACK_PATTERNS = [
  /^\s+at\s+\S/, // Java, JavaScript, .NET
  /^\s*Caused by: /, // Java
  /^\s*\.\.\. \d+ (more|common frames omitted)/, // Java
  /^Traceback \(most recent call last\):/, // Python
  /^\s+File ".+", line \d+/, // Python
  /^goroutine \d+ \[/, // Go
  /^\s+\S+\.go:\d+/, // Go
  /^panic: /, // Go
  /^\s+\d+: 0x[0-9a-f]+ - /, // Rust backtrace
  /^\s+at \S+:\d+(:\d+)?$/, // Rust backtrace location
  /^\s+from \S+:\d+:in /, // Ruby
  /^#\d+ \S+\(\d+\): /, // PHP
];

/** A frame (or header) of a stack trace. */
export function isStackLine(text: string): boolean {
  return STACK_PATTERNS.some((re) => re.test(text));
}

/**
 * The stack trace that follows line `index` of `lines` (same source), for the
 * details panel: the frames printed as separate lines after the message.
 */
export function stackAfter(lines: readonly UiLine[], index: number, max = 200): UiLine[] {
  const start = lines[index];
  if (!start) return [];
  const out: UiLine[] = [];
  for (let i = index + 1; i < lines.length && out.length < max; i++) {
    const l = lines[i]!;
    if (l.src !== start.src) continue;
    if (!isStackLine(l.text)) break;
    out.push(l);
  }
  return out;
}

// ---- JSON --------------------------------------------------------------------------

/** A JSON object or array in the line (whole, or after a prefix such as a time). */
export function findJson(text: string): { prefix: string; value: unknown } | null {
  const i = text.search(/[[{]/);
  if (i < 0 || text.length - i < 2) return null;
  const body = text.slice(i).trimEnd();
  const end = body[body.length - 1];
  if ((body[0] === '{' && end !== '}') || (body[0] === '[' && end !== ']')) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value !== 'object' || value === null) return null;
    return { prefix: text.slice(0, i), value };
  } catch {
    return null;
  }
}

export type JsonTokenKind = 'key' | 'string' | 'number' | 'literal' | 'punct' | 'space';

export interface JsonToken {
  kind: JsonTokenKind;
  text: string;
}

const TOKEN =
  /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|([{}[\],:])|(\s+)|(.)/g;

/** Tokens of JSON text for colouring (keys, strings, numbers, literals). */
export function tokenizeJson(text: string): JsonToken[] {
  const out: JsonToken[] = [];
  TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN.exec(text))) {
    if (m[1] !== undefined) {
      out.push({ kind: m[2] ? 'key' : 'string', text: m[1] });
      if (m[2]) out.push({ kind: 'punct', text: m[2] });
    } else if (m[3] !== undefined) out.push({ kind: 'number', text: m[3] });
    else if (m[4] !== undefined) out.push({ kind: 'literal', text: m[4] });
    else if (m[5] !== undefined) out.push({ kind: 'punct', text: m[5] });
    else if (m[6] !== undefined) out.push({ kind: 'space', text: m[6] });
    else out.push({ kind: 'punct', text: m[7] ?? '' });
  }
  return out;
}

export const JSON_CLASS: Record<JsonTokenKind, string> = {
  key: 'text-chart-1',
  string: 'text-success dark:text-chart-3',
  number: 'text-chart-5',
  literal: 'text-chart-2',
  punct: 'text-muted-foreground',
  space: '',
};

// ---- export ------------------------------------------------------------------------

/** One line as exported: `time LEVEL [source] text` (time in UTC, ISO). */
export function exportLine(l: UiLine, sourceTitle: string | null): string {
  const parts: string[] = [];
  if (l.ts !== null) parts.push(isoTime(l.ts));
  if (l.level) parts.push(LEVEL_LABEL[l.level]);
  const src = [sourceTitle, l.source].filter(Boolean).join(' ');
  if (src) parts.push(`[${src}]`);
  parts.push(l.text);
  return parts.join(' ');
}
